import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle
} from "@/components/ui/field";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  BRIDGE_STATUS_REFRESH_FAST_MS,
  BRIDGE_STATUS_REFRESH_IDLE_MS,
  BRIDGE_STATUS_REFRESH_MS,
  SHADCN_BUTTON_TRAY_RADIUS,
  SHADCN_ITEM_RADIUS
} from "@/features/boomflow/constants";
import { navigateApp, SETTINGS_ROUTE_PATH } from "@/features/boomflow/router";
import { settingsRouteView } from "@/features/boomflow/views/route-views";
import { useAppStore } from "@/features/boomflow/store";
import type {
  AllegroBridgeSession,
  BridgeStatus,
  CaptureBridgeStatus,
  CaptureDesignSession
} from "@/features/boomflow/types";
import { resolveError } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

type FooterIndicatorTone = "online" | "error" | "idle";

function resolveRefreshIntervalMs(
  bridgeStatus: BridgeStatus | null,
  captureBridgeStatus: CaptureBridgeStatus | null
): number {
  if (!bridgeStatus || !captureBridgeStatus) {
    return BRIDGE_STATUS_REFRESH_FAST_MS;
  }

  const allegroRunning = Boolean(bridgeStatus.allegroRunning);
  const captureRunning = Boolean(captureBridgeStatus.captureRunning);
  const allegroBridgeReady = Boolean(bridgeStatus.bridgeReady);
  const captureBridgeReady = Boolean(captureBridgeStatus.bridgeReady);
  const captureBusy = Boolean(captureBridgeStatus.busy);

  if ((allegroRunning && !allegroBridgeReady) || (captureRunning && !captureBridgeReady && !captureBusy)) {
    return BRIDGE_STATUS_REFRESH_FAST_MS;
  }

  if (!allegroRunning && !captureRunning) {
    return BRIDGE_STATUS_REFRESH_IDLE_MS;
  }

  return BRIDGE_STATUS_REFRESH_MS;
}

function StatusDot({ tone, pulse = false }: { tone: FooterIndicatorTone; pulse?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-2 shrink-0 rounded-full",
        tone === "online" && "bg-emerald-500 ring-2 ring-emerald-500/20",
        tone === "error" && "bg-rose-500 ring-2 ring-rose-500/20",
        tone === "idle" && "bg-muted-foreground/45",
        pulse && "animate-pulse"
      )}
    />
  );
}

function getToneTextClass(tone: FooterIndicatorTone): string {
  if (tone === "online") {
    return "text-emerald-600 dark:text-emerald-400";
  }
  if (tone === "error") {
    return "text-rose-600 dark:text-rose-400";
  }
  return "text-muted-foreground";
}

interface FooterConnectionBadge {
  label: string;
  tone: FooterIndicatorTone;
  bridgeOffline: boolean;
  busy?: boolean;
}

function resolveCaptureConnectionBadge(
  bridgeAvailable: boolean,
  status: CaptureBridgeStatus | null,
  t: (key: string) => string
): FooterConnectionBadge {
  if (!bridgeAvailable) {
    return { label: t("webPreview"), tone: "idle", bridgeOffline: false };
  }

  if (!status) {
    return { label: t("checking"), tone: "idle", bridgeOffline: false };
  }

  if (status.bridgeReady) {
    if (status.busy) {
      return { label: t("busy"), tone: "online", bridgeOffline: false, busy: true };
    }
    if ((status.designs?.length ?? 0) > 1 && !status.selectedDesign) {
      return { label: t("selectDesign"), tone: "online", bridgeOffline: false };
    }

    return { label: t("connected"), tone: "online", bridgeOffline: false };
  }

  if (status.captureRunning) {
    return { label: t("bridgeOffline"), tone: "error", bridgeOffline: true };
  }

  return { label: t("notRunning"), tone: "idle", bridgeOffline: false };
}

function resolveAllegroConnectionBadge(
  bridgeAvailable: boolean,
  status: BridgeStatus | null,
  t: (key: string) => string
): FooterConnectionBadge {
  if (!bridgeAvailable) {
    return { label: t("webPreview"), tone: "idle", bridgeOffline: false };
  }

  if (!status) {
    return { label: t("checking"), tone: "idle", bridgeOffline: false };
  }

  if (status.bridgeReady) {
    if ((status.sessions?.length ?? 0) > 1 && !status.selectedPort) {
      return { label: t("selectSession"), tone: "online", bridgeOffline: false };
    }

    return { label: t("connected"), tone: "online", bridgeOffline: false };
  }

  if (status.allegroRunning) {
    return { label: t("bridgeOffline"), tone: "error", bridgeOffline: true };
  }

  return { label: t("notRunning"), tone: "idle", bridgeOffline: false };
}

function resolveCaptureDesignName(design: CaptureDesignSession): string {
  const path = design.path || design.name;
  const separators = ["\\", "/"];
  let filename = path;
  for (const sep of separators) {
    const idx = filename.lastIndexOf(sep);
    if (idx >= 0) {
      filename = filename.slice(idx + 1);
    }
  }
  return filename || design.name || "unnamed.dsn";
}

function resolveCaptureDesignDescription(
  design: CaptureDesignSession
): string {
  const path = design.path;
  if (!path) return "";

  const separators = ["\\", "/"];
  let dir = path;
  for (const sep of separators) {
    const idx = dir.lastIndexOf(sep);
    if (idx >= 0) {
      dir = dir.slice(0, idx);
      break;
    }
  }

  if (!dir) return "";

  const maxLen = 36;
  if (dir.length > maxLen) {
    return "..." + dir.slice(-(maxLen - 3));
  }
  return dir;
}

function resolveAllegroSessionDescription(
  session: AllegroBridgeSession
): string {
  const details = [`Port :${session.port}`];

  if (session.nodePid) {
    details.push(`PID ${session.nodePid}`);
  }

  return details.join(" | ");
}

export const AppFooter = memo(function AppFooter() {
  const { t } = useTranslation("header-footer");
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const bridgeStatus = useAppStore((s) => s.bridgeStatus);
  const captureBridgeStatus = useAppStore((s) => s.captureBridgeStatus);
  const cadenceEnv = useAppStore((s) => s.cadenceEnv);
  const setAllegroBridgeTargetPort = useAppStore((s) => s.setAllegroBridgeTargetPort);
  const setCaptureActiveDesign = useAppStore((s) => s.setCaptureActiveDesign);
  const refreshBridgeStatus = useAppStore((s) => s.refreshBridgeStatus);
  const refreshIntervalMs = resolveRefreshIntervalMs(bridgeStatus, captureBridgeStatus);

  const [capturePopoverOpen, setCapturePopoverOpen] = useState(false);
  const [allegroPopoverOpen, setAllegroPopoverOpen] = useState(false);
  const [manualRefreshing, setManualRefreshing] = useState(false);

  useEffect(() => {
    if (!bridgeAvailable) {
      return;
    }

    let intervalId: number | null = null;
    let lastInteractiveRefreshAt = 0;
    const refresh = () => {
      void useAppStore.getState().refreshBridgeStatus({ silent: true });
    };
    const refreshInteractive = () => {
      const now = Date.now();
      if (now - lastInteractiveRefreshAt < 1000) {
        return;
      }
      lastInteractiveRefreshAt = now;
      refresh();
    };
    const handleFocus = () => refreshInteractive();
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshInteractive();
      }
    };

    const rafId = window.requestAnimationFrame(() => {
      refresh();
      intervalId = window.setInterval(() => {
        refresh();
      }, refreshIntervalMs);
    });
    window.addEventListener("focus", handleFocus);
    window.addEventListener("pointerdown", refreshInteractive, { capture: true });
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("pointerdown", refreshInteractive, { capture: true });
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
    };
  }, [bridgeAvailable, refreshIntervalMs]);

  const allegroSessions = Array.isArray(bridgeStatus?.sessions)
    ? bridgeStatus.sessions
    : [];
  const selectedAllegroPort = bridgeStatus?.selectedPort ?? null;
  const captureConnectionBadge = resolveCaptureConnectionBadge(
    bridgeAvailable,
    captureBridgeStatus,
    t
  );
  const allegroConnectionBadge = resolveAllegroConnectionBadge(
    bridgeAvailable,
    bridgeStatus,
    t
  );
  const showAllegroSessionPicker = allegroSessions.length > 1;

  const captureDesigns = Array.isArray(captureBridgeStatus?.designs)
    ? captureBridgeStatus.designs
    : [];
  const selectedCaptureDesign = captureBridgeStatus?.selectedDesign ?? null;
  const showCaptureDesignPicker = captureDesigns.length > 1;

  const activeCaptureDesign =
    (selectedCaptureDesign
      ? captureDesigns.find((design) => design.path === selectedCaptureDesign)
      : null) ??
    captureDesigns.find((design) => design.isActive) ??
    captureDesigns[0] ??
    null;
  const activeCaptureDesignName =
    captureBridgeStatus?.bridgeReady && activeCaptureDesign
      ? resolveCaptureDesignName(activeCaptureDesign)
      : null;

  const activeAllegroSession =
    (selectedAllegroPort
      ? allegroSessions.find((session) => session.port === selectedAllegroPort)
      : null) ??
    allegroSessions[0] ??
    null;
  const activeAllegroDesignName =
    bridgeStatus?.bridgeReady && activeAllegroSession?.designName?.trim()
      ? activeAllegroSession.designName.trim()
      : null;

  const activeDesignLabels = [activeCaptureDesignName, activeAllegroDesignName].filter(
    (name): name is string => Boolean(name)
  );
  const cadenceVersionLabel = cadenceEnv?.version?.trim() || null;

  const handleManualRefresh = async () => {
    if (!bridgeAvailable || manualRefreshing) return;
    setManualRefreshing(true);
    try {
      await refreshBridgeStatus({ silent: true });
    } finally {
      setManualRefreshing(false);
    }
  };

  const handleOpenBridgeSettings = () => {
    setCapturePopoverOpen(false);
    setAllegroPopoverOpen(false);
    navigateApp(`${SETTINGS_ROUTE_PATH}?section=runtime`);
  };

  const handleSelectCaptureDesign = async (path: string) => {
    try {
      await setCaptureActiveDesign(path);
    } catch (error) {
      const resolved = resolveError(error, "CAPTURE_BRIDGE_STATUS_ERROR");
      toast.error(t("failedSelectCaptureDesign"), {
        description: resolved.message || t("checkBridgeStateAndRetry")
      });
    }
  };

  const handleSelectAllegroSession = async (value: string) => {
    try {
      await setAllegroBridgeTargetPort(Number(value));
    } catch (error) {
      const resolved = resolveError(error, "BRIDGE_STATUS_ERROR");
      toast.error(t("failedSelectAllegroSession"), {
        description: resolved.message || t("checkBridgeStateAndRetry")
      });
    }
  };

  const renderPopoverActions = (bridgeOffline: boolean) => {
    if (!bridgeAvailable) return null;

    if (bridgeOffline) {
      return (
        <>
          <Separator />
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="flex-1"
              onClick={() => void handleManualRefresh()}
              disabled={manualRefreshing}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="Refresh01Icon"
                remixicon="RiRefreshLine"
                className={cn("size-3.5", manualRefreshing && "animate-spin")}
              />
              {t("refreshStatus")}
            </Button>
            <Button
              type="button"
              size="sm"
              className="flex-1"
              onMouseEnter={settingsRouteView.preload}
              onFocus={settingsRouteView.preload}
              onClick={handleOpenBridgeSettings}
            >
              <IconPlaceholder
                lucide="Wrench"
                hugeicons="Wrench01Icon"
                remixicon="RiToolsLine"
                className="size-3.5"
              />
              {t("repairBridge")}
            </Button>
          </div>
        </>
      );
    }

    return (
      <>
        <Separator />
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {cadenceVersionLabel || t("autoMonitoring")}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleManualRefresh()}
            disabled={manualRefreshing}
          >
            <IconPlaceholder
              lucide="RefreshCw"
              hugeicons="Refresh01Icon"
              remixicon="RiRefreshLine"
              className={cn("size-3.5", manualRefreshing && "animate-spin")}
            />
            {t("refreshStatus")}
          </Button>
        </div>
      </>
    );
  };

  return (
    <footer>
      <Separator />
      <div className="flex w-full items-center justify-between gap-2 px-3 py-1.5">
        <div
          className={cn(
            "flex w-full min-w-0 items-center border border-border bg-card p-0.5 sm:w-auto sm:shrink-0",
            SHADCN_BUTTON_TRAY_RADIUS
          )}
        >
          {/* Capture segment */}
          <Popover open={capturePopoverOpen} onOpenChange={setCapturePopoverOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-w-0 flex-1 justify-between gap-2 px-2.5 text-xs data-[state=open]:bg-accent data-[state=open]:text-accent-foreground sm:flex-none sm:gap-2.5"
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <StatusDot
                    tone={captureConnectionBadge.tone}
                    pulse={captureConnectionBadge.busy}
                  />
                  <span className="truncate font-medium">Capture</span>
                </span>
                <span
                  className={cn(
                    "inline-flex min-w-0 items-center gap-1 text-[11px] font-normal",
                    getToneTextClass(captureConnectionBadge.tone)
                  )}
                >
                  <span className="truncate">{captureConnectionBadge.label}</span>
                  {showCaptureDesignPicker ? (
                    <IconPlaceholder
                      lucide="ChevronDown"
                      hugeicons="ArrowDown01Icon"
                      remixicon="RiArrowDownSLine"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : null}
                </span>
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-72 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <StatusDot
                    tone={captureConnectionBadge.tone}
                    pulse={captureConnectionBadge.busy}
                  />
                  <span className="truncate text-xs font-semibold">{t("captureTitle")}</span>
                </div>
                <Badge variant="secondary" className="shrink-0 text-[10px] font-normal">
                  {captureConnectionBadge.label}
                </Badge>
              </div>

              {showCaptureDesignPicker ? (
                <div className="space-y-1.5">
                  <p className="text-[11px] text-muted-foreground">{t("selectDsnFile")}</p>
                  <ScrollArea viewportClassName="max-h-48 [&>div]:!block">
                    <div className="p-0.5">
                      <RadioGroup
                        className="flex w-full min-w-0 flex-col gap-2"
                        value={selectedCaptureDesign ?? undefined}
                        onValueChange={(value) => void handleSelectCaptureDesign(value)}
                      >
                        {captureDesigns.map((design: CaptureDesignSession) => {
                          const radioId = `capture-design-${design.path}`;
                          const designName = resolveCaptureDesignName(design);
                          const designDesc = resolveCaptureDesignDescription(design);

                          return (
                            <FieldLabel
                              key={design.path}
                              htmlFor={radioId}
                              className="w-full min-w-0 max-w-full cursor-pointer overflow-hidden"
                            >
                              <Field
                                orientation="horizontal"
                                className="w-full min-w-0 items-center gap-2"
                              >
                                <FieldContent className="min-w-0 flex-1 overflow-hidden">
                                  <FieldTitle
                                    title={designName}
                                    className="block w-full min-w-0 truncate text-xs font-medium"
                                  >
                                    {designName}
                                  </FieldTitle>
                                  <FieldDescription
                                    title={design.path || designDesc}
                                    className="block w-full min-w-0 truncate text-[10px] text-muted-foreground"
                                  >
                                    {designDesc}
                                  </FieldDescription>
                                </FieldContent>
                                <RadioGroupItem
                                  value={design.path}
                                  id={radioId}
                                  className="shrink-0"
                                />
                              </Field>
                            </FieldLabel>
                          );
                        })}
                      </RadioGroup>
                    </div>
                  </ScrollArea>
                </div>
              ) : activeCaptureDesign && captureBridgeStatus?.bridgeReady ? (
                <div className="space-y-1">
                  <p className="text-[11px] text-muted-foreground">{t("activeDesign")}</p>
                  <div
                    className={cn(
                      "space-y-0.5 border border-border bg-muted/35 px-2.5 py-1.5",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <p
                      title={activeCaptureDesignName || undefined}
                      className="truncate font-mono text-xs font-medium"
                    >
                      {activeCaptureDesignName}
                    </p>
                    {resolveCaptureDesignDescription(activeCaptureDesign) ? (
                      <p
                        title={activeCaptureDesign.path}
                        className="truncate font-mono text-[10px] text-muted-foreground"
                      >
                        {resolveCaptureDesignDescription(activeCaptureDesign)}
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {!bridgeAvailable
                    ? t("webPreviewDesc")
                    : captureConnectionBadge.bridgeOffline
                      ? t("captureBridgeOfflineDesc")
                      : t("captureNotRunningDesc")}
                </p>
              )}

              {renderPopoverActions(captureConnectionBadge.bridgeOffline)}
            </PopoverContent>
          </Popover>

          <Separator orientation="vertical" className="mx-0.5 data-vertical:h-4 data-vertical:self-center" />

          {/* Allegro segment */}
          <Popover open={allegroPopoverOpen} onOpenChange={setAllegroPopoverOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-w-0 flex-1 justify-between gap-2 px-2.5 text-xs data-[state=open]:bg-accent data-[state=open]:text-accent-foreground sm:flex-none sm:gap-2.5"
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <StatusDot tone={allegroConnectionBadge.tone} />
                  <span className="truncate font-medium">Allegro</span>
                </span>
                <span
                  className={cn(
                    "inline-flex min-w-0 items-center gap-1 text-[11px] font-normal",
                    getToneTextClass(allegroConnectionBadge.tone)
                  )}
                >
                  <span className="truncate">{allegroConnectionBadge.label}</span>
                  {showAllegroSessionPicker ? (
                    <IconPlaceholder
                      lucide="ChevronDown"
                      hugeicons="ArrowDown01Icon"
                      remixicon="RiArrowDownSLine"
                      className="size-3.5 shrink-0 text-muted-foreground"
                    />
                  ) : null}
                </span>
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="w-72 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <StatusDot tone={allegroConnectionBadge.tone} />
                  <span className="truncate text-xs font-semibold">{t("allegroTitle")}</span>
                </div>
                <Badge variant="secondary" className="shrink-0 text-[10px] font-normal">
                  {allegroConnectionBadge.label}
                </Badge>
              </div>

              {showAllegroSessionPicker ? (
                <div className="space-y-1.5">
                  <p className="text-[11px] text-muted-foreground">{t("selectAllegroSession")}</p>
                  <ScrollArea viewportClassName="max-h-48 [&>div]:!block">
                    <div className="p-0.5">
                      <RadioGroup
                        className="flex w-full min-w-0 flex-col gap-2"
                        value={selectedAllegroPort ? String(selectedAllegroPort) : undefined}
                        onValueChange={(value) => void handleSelectAllegroSession(value)}
                      >
                        {allegroSessions.map((session: AllegroBridgeSession) => {
                          const radioId = `allegro-session-${session.port}`;
                          const sessionTitle = session.designName || "unnamed.brd";
                          const sessionDesc = resolveAllegroSessionDescription(session);

                          return (
                            <FieldLabel
                              key={session.port}
                              htmlFor={radioId}
                              className="w-full min-w-0 max-w-full cursor-pointer overflow-hidden"
                            >
                              <Field
                                orientation="horizontal"
                                className="w-full min-w-0 items-center gap-2"
                              >
                                <FieldContent className="min-w-0 flex-1 overflow-hidden">
                                  <FieldTitle
                                    title={sessionTitle}
                                    className="block w-full min-w-0 truncate text-xs font-medium"
                                  >
                                    {sessionTitle}
                                  </FieldTitle>
                                  <FieldDescription
                                    title={sessionDesc}
                                    className="block w-full min-w-0 truncate text-[10px] text-muted-foreground"
                                  >
                                    {sessionDesc}
                                  </FieldDescription>
                                </FieldContent>
                                <RadioGroupItem
                                  value={String(session.port)}
                                  id={radioId}
                                  className="shrink-0"
                                />
                              </Field>
                            </FieldLabel>
                          );
                        })}
                      </RadioGroup>
                    </div>
                  </ScrollArea>
                </div>
              ) : activeAllegroSession && bridgeStatus?.bridgeReady ? (
                <div className="space-y-1">
                  <p className="text-[11px] text-muted-foreground">{t("activeSession")}</p>
                  <div
                    className={cn(
                      "space-y-0.5 border border-border bg-muted/35 px-2.5 py-1.5",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    <p
                      title={activeAllegroDesignName || "unnamed.brd"}
                      className="truncate font-mono text-xs font-medium"
                    >
                      {activeAllegroDesignName || "unnamed.brd"}
                    </p>
                    <p className="truncate font-mono text-[10px] text-muted-foreground">
                      {resolveAllegroSessionDescription(activeAllegroSession)}
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {!bridgeAvailable
                    ? t("webPreviewDesc")
                    : allegroConnectionBadge.bridgeOffline
                      ? t("allegroBridgeOfflineDesc")
                      : t("allegroNotRunningDesc")}
                </p>
              )}

              {renderPopoverActions(allegroConnectionBadge.bridgeOffline)}
            </PopoverContent>
          </Popover>
        </div>

        {activeDesignLabels.length > 0 || cadenceVersionLabel ? (
          <div className="hidden min-w-0 items-center gap-2 text-xs text-muted-foreground sm:flex">
            {activeDesignLabels.length > 0 ? (
              <span
                className="truncate font-mono text-[11px]"
                title={activeDesignLabels.join(" · ")}
              >
                {activeDesignLabels.join(" · ")}
              </span>
            ) : null}
            {activeDesignLabels.length > 0 && cadenceVersionLabel ? (
              <Separator orientation="vertical" className="data-vertical:h-3.5 data-vertical:self-center" />
            ) : null}
            {cadenceVersionLabel ? (
              <span className="shrink-0 font-mono text-[11px]">{cadenceVersionLabel}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </footer>
  );
});

AppFooter.displayName = "AppFooter";
