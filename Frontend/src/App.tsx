import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";

import i18n from "@/i18n";
import { ErrorBoundary } from "@/components/error-boundary";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { CloseConfirmDialog } from "@/features/boomflow/components/close-confirm-dialog";
import { OtaUpdateDialog } from "@/features/boomflow/components/ota-update-dialog";
import { StartupBridgeSetupDialog } from "@/features/boomflow/components/startup-bridge-setup-dialog";
import { AppFooter } from "@/features/boomflow/layout/app-footer";
import { AppHeader } from "@/features/boomflow/layout/app-header";
import { useLayerViewHotkeyHost } from "@/features/boomflow/hooks/use-layer-view-hotkey-host";
import {
  HOME_ROUTE_PATH,
  registerAppNavigate,
  resolveAppRouteState
} from "@/features/boomflow/router";
import { useAppStore } from "@/features/boomflow/store";
import { useResourceUpdateStore } from "@/features/boomflow/stores/resource-update-store";
import { resolveError } from "@/features/boomflow/utils";
import { AppContent } from "@/features/boomflow/views/app-content";
import { cn } from "@/lib/utils";

const MemoAppContent = memo(AppContent);

function WindowWidthTransitionOverlay() {
  const { t } = useTranslation("header-footer");
  const windowWidthPhase = useAppStore((s) => s.windowWidthPhase);
  const windowWidthDirection = useAppStore((s) => s.windowWidthDirection);

  if (windowWidthPhase === null) return null;

  return (
    <div
      aria-hidden="true"
      style={{ contain: "strict", willChange: "opacity" }}
      className={cn(
        "absolute inset-0 z-30 flex items-center justify-center bg-background transition-opacity duration-150 ease-out",
        windowWidthPhase === "revealing"
          ? "pointer-events-none opacity-0"
          : "opacity-100"
      )}
    >
      <div className="flex items-center gap-2 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs text-muted-foreground shadow-xs">
        <IconPlaceholder
          lucide={windowWidthDirection === "expanding" ? "PanelLeftOpen" : "PanelLeftClose"}
          hugeicons={windowWidthDirection === "expanding" ? "PanelLeftCloseIcon" : "PanelLeftOpenIcon"}
          remixicon={windowWidthDirection === "expanding" ? "RiSidebarUnfoldLine" : "RiSidebarFoldLine"}
          className="size-3.5 shrink-0"
        />
        <span>
          {windowWidthDirection === "expanding"
            ? t("expandingWindow")
            : t("collapsingWindow")}
        </span>
      </div>
    </div>
  );
}

function WindowWidthContentShell({ children }: { children: ReactNode }) {
  const isGliding = useAppStore((s) => s.windowWidthPhase === "gliding");
  return (
    <div
      style={isGliding ? { contentVisibility: "hidden", contain: "strict" } : undefined}
      className="h-full"
    >
      {children}
    </div>
  );
}

export default function App() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);

  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(() => {
    registerAppNavigate((to, options) => {
      if (typeof to === "number") {
        void navigateRef.current(to);
      } else {
        void navigateRef.current(to, options);
      }
    });
    return () => registerAppNavigate(null);
  }, []);
  const [settingsReady, setSettingsReady] = useState(false);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const [startupBridgeModalActive, setStartupBridgeModalActive] = useState(bridgeAvailable);
  const resourceUpdateStatus = useResourceUpdateStore((s) => s.resourceUpdateStatus);
  const antivirusErrorSeq = useResourceUpdateStore((s) => s.antivirusErrorSeq);
  const downloadResourceUpdate = useResourceUpdateStore((s) => s.downloadResourceUpdate);
  const applyResourceUpdate = useResourceUpdateStore((s) => s.applyResourceUpdate);

  const {
    loadSettings,
    loadWindowState,
    appendLog
  } = useAppStore.getState();

  const routeState = useMemo(
    () => resolveAppRouteState(location.pathname),
    [location.pathname]
  );
  const { currentView, selectedToolId, isKnownRoute } = routeState;
  useLayerViewHotkeyHost(currentView === "tool" && selectedToolId === "layer-view");

  useEffect(() => {
    if (!isKnownRoute) {
      navigate(HOME_ROUTE_PATH, { replace: true });
    }
  }, [isKnownRoute, navigate]);

  useEffect(() => {
    let disposeLog: (() => void) | null = null;
    let disposeResourceUpdate: (() => void) | null = null;
    let disposeAllegroEvent: (() => void) | null = null;
    let disposeCaptureEvent: (() => void) | null = null;
    let disposeCloseConfirm: (() => void) | null = null;
    let bridgeRefreshTimer: number | null = null;

    const syncTrayLanguage = (lng: string) => {
      if (!bridgeAvailable) return;
      void boomflowApi.setTrayLanguage(lng).catch(() => {});
    };

    const scheduleBridgeStatusRefresh = () => {
      if (bridgeRefreshTimer !== null) {
        window.clearTimeout(bridgeRefreshTimer);
      }
      bridgeRefreshTimer = window.setTimeout(() => {
        bridgeRefreshTimer = null;
        void useAppStore.getState().refreshBridgeStatus({ silent: true });
      }, 200);
    };

    if (bridgeAvailable) {
      const api = boomflowApi;
      syncTrayLanguage(i18n.language);
      i18n.on("languageChanged", syncTrayLanguage);
      disposeLog = api.onLog((line: unknown) => {
        useAppStore.getState().appendLog(String(line));
      });
      disposeResourceUpdate = api.onResourceUpdateStatus((status: unknown) => {
        useResourceUpdateStore
          .getState()
          .setResourceUpdateStatus(
            status as import("@/features/boomflow/types").ResourceUpdateStatus
          );
      });
      disposeAllegroEvent = api.onAllegroBridgeEvent((evt) => {
        if (!evt?.event) return;
        if (evt.event === "design.changed") {
          scheduleBridgeStatusRefresh();
        } else if (evt.event === "pick.state" || evt.event === "skill.form.event") {
          useAppStore
            .getState()
            .appendLog(`[event][allegro:${evt.event}] ${JSON.stringify(evt.payload ?? {})}`);
        }
      });
      disposeCaptureEvent = api.onCaptureBridgeEvent((evt) => {
        if (!evt?.event) return;
        if (
          evt.event === "capture.design.changed" ||
          evt.event === "capture.bridge.connected" ||
          evt.event === "capture.bridge.disconnected"
        ) {
          scheduleBridgeStatusRefresh();
        }
      });
      disposeCloseConfirm = api.onCloseConfirmRequested(() => {
        useAppStore.getState().openCloseConfirmDialog();
      });
    }

    async function bootstrap(): Promise<void> {
      try {
        await loadSettings();
        setSettingsReady(true);
        if (!bridgeAvailable) {
          appendLog("[info] Running in browser preview mode without desktop bridge.");
          return;
        }
        void useResourceUpdateStore.getState().loadResourceUpdateStatus();
        await loadWindowState();
      } catch (error) {
        setSettingsReady(true);
        const resolved = resolveError(error, "BOOTSTRAP_ERROR");
        useAppStore
          .getState()
          .appendLog(`[error][${resolved.code}] ${resolved.message}`);
      }
    }

    void bootstrap();

    return () => {
      if (bridgeAvailable) i18n.off("languageChanged", syncTrayLanguage);
      if (bridgeRefreshTimer !== null) window.clearTimeout(bridgeRefreshTimer);
      if (disposeLog) disposeLog();
      if (disposeResourceUpdate) disposeResourceUpdate();
      if (disposeAllegroEvent) disposeAllegroEvent();
      if (disposeCaptureEvent) disposeCaptureEvent();
      if (disposeCloseConfirm) disposeCloseConfirm();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main className="relative flex h-screen flex-col overflow-hidden bg-background">
      {bridgeAvailable ? (
        <div
          aria-hidden="true"
          className="app-window-frame pointer-events-none absolute inset-0 z-50"
        />
      ) : null}

      <AppHeader />

      <div className="relative flex-1 overflow-hidden">
        <WindowWidthTransitionOverlay />

        <WindowWidthContentShell>
          <ErrorBoundary resetKey={location.pathname}>
            <MemoAppContent
              currentView={currentView}
              selectedToolId={selectedToolId}
            />
          </ErrorBoundary>
        </WindowWidthContentShell>
      </div>

      <AppFooter />

      <OtaUpdateDialog
        status={resourceUpdateStatus}
        antivirusErrorSeq={antivirusErrorSeq}
        onApplyUpdate={() => void applyResourceUpdate()}
        onRetryDownload={() => void downloadResourceUpdate()}
        deferred={startupBridgeModalActive}
      />
      <StartupBridgeSetupDialog
        ready={settingsReady}
        onActiveChange={setStartupBridgeModalActive}
      />
      <CloseConfirmDialog />
    </main>
  );
}
