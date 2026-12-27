import { useEffect, useLayoutEffect, useState, type CSSProperties } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder"
import { Button } from "@/components/ui/button";
import { COMPACT_WINDOW_WIDTH } from "@/features/boomflow/constants";
import { useAppStore } from "@/features/boomflow/store";
import { Separator } from "@/components/ui/separator"
import {
  HOME_ROUTE_PATH,
  PLUGIN_RUNNER_TOOL_ID,
  SETTINGS_ROUTE_PATH,
  resolveAppRouteState
} from "@/features/boomflow/router";
import { resolvePluginText } from "@/features/boomflow/components/declarative-form-renderer";
import { useInstalledPluginsStore } from "@/features/boomflow/stores/installed-plugins-store";
import { getToolById } from "@/features/boomflow/tools";
import { getLogicalWindowWidth } from "@/features/boomflow/utils";
import { settingsRouteView } from "@/features/boomflow/views/route-views";
import boomFlowLogo from "@/assets/boomflow.svg";

const DRAG_STYLE = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;
const WIDE_STATE_THRESHOLD_PX = COMPACT_WINDOW_WIDTH + 80;

export function AppHeader() {
  const { t, i18n } = useTranslation(["header-footer", "constants"]);
  const location = useLocation();
  const navigate = useNavigate();
  const installedPlugins = useInstalledPluginsStore((s) => s.plugins);

  const alwaysOnTop = useAppStore((s) => s.alwaysOnTop);
  const closeAction = useAppStore((s) => s.form.closeAction);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const busy = useAppStore((s) => s.busy);
  const windowWidthPhase = useAppStore((s) => s.windowWidthPhase);
  const windowWidthDirection = useAppStore((s) => s.windowWidthDirection);
  const { toggleAlwaysOnTop, toggleWindowWidth, minimizeWindow, closeWindow } =
    useAppStore.getState();

  const [isWideWindow, setIsWideWindow] = useState(
    () => typeof window !== "undefined" && getLogicalWindowWidth() > WIDE_STATE_THRESHOLD_PX
  );

  useEffect(() => {
    const syncWidth = () => {
      if (useAppStore.getState().windowWidthPhase === "gliding") return;
      setIsWideWindow(getLogicalWindowWidth() > WIDE_STATE_THRESHOLD_PX);
    };
    syncWidth();
    window.addEventListener("resize", syncWidth);
    return () => window.removeEventListener("resize", syncWidth);
  }, []);

  useLayoutEffect(() => {
    if (windowWidthPhase === "settling" || windowWidthPhase === null) {
      setIsWideWindow(getLogicalWindowWidth() > WIDE_STATE_THRESHOLD_PX);
    }
  }, [windowWidthPhase]);

  const showCollapseWindow =
    windowWidthDirection === "expanding"
      ? true
      : windowWidthDirection === "collapsing"
        ? false
        : isWideWindow;

  const { currentView, selectedToolId } = resolveAppRouteState(location.pathname);
  const showWindowControls = bridgeAvailable;
  const selectedTool = currentView === "tool" ? getToolById(selectedToolId) : null;
  const activePluginId =
    currentView === "tool" && selectedToolId === PLUGIN_RUNNER_TOOL_ID
      ? new URLSearchParams(location.search).get("id") || ""
      : "";
  const activePlugin = activePluginId
    ? installedPlugins.find((p) => p.pluginId === activePluginId) ?? null
    : null;
  const pageTitle =
    currentView === "settings"
      ? t("settings")
      : currentView === "tool"
        ? activePlugin
          ? resolvePluginText(activePlugin.manifest.displayName, i18n.language, activePlugin.pluginId)
          : selectedTool
            ? selectedTool.titleKey
              ? t(selectedTool.titleKey)
              : selectedTool.title
            : activePluginId || selectedToolId
        : null;

  function handleGoBack(): void {
    const historyIdx =
      typeof window !== "undefined" &&
      typeof (window.history.state as { idx?: unknown } | null)?.idx === "number"
        ? (window.history.state as { idx: number }).idx
        : 0;
    if (historyIdx > 0) {
      navigate(-1);
    } else {
      navigate(HOME_ROUTE_PATH, { replace: true });
    }
  }

  function toggleSettingsView(): void {
    if (currentView === "settings") {
      handleGoBack();
    } else {
      navigate(SETTINGS_ROUTE_PATH);
    }
  }

  const appTitle = showWindowControls ? t("boomflow") : t("boomflowWebPreview");
  const headerStyle = showWindowControls ? DRAG_STYLE : undefined;
  const controlsStyle = showWindowControls ? NO_DRAG_STYLE : undefined;

  return (
    <header
      style={headerStyle}
    >
      <div className="flex h-14 w-full items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <AnimatePresence mode="popLayout" initial={false}>
            {currentView === "home" ? (
              <motion.img
                key="logo"
                src={boomFlowLogo}
                alt="BoomFlow Logo"
                className="h-6 w-8 shrink-0 select-none dark:invert"
                draggable={false}
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.6, opacity: 0 }}
                transition={{ duration: 0.2, ease: [0.2, 0.75, 0.5, 1] }}
              />
            ) : (
              <motion.div
                key="back"
                style={controlsStyle}
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.6, opacity: 0 }}
                transition={{ duration: 0.2, ease: [0.2, 0.75, 0.5, 1] }}
              >
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="bg-muted"
                  onClick={handleGoBack}
                  disabled={busy}
                  title={t("backToPrevious")}
                >
                  <IconPlaceholder lucide="ChevronLeft" hugeicons="ArrowLeft01Icon" remixicon="RiArrowLeftSLine" />
                </Button>
              </motion.div>
            )}
          </AnimatePresence>
          <div className="flex min-w-0 items-center gap-1.5 select-none">
            <p className="truncate font-semibold sm:shrink-0">{appTitle}</p>
            {pageTitle ? (
              <span className="hidden min-w-0 items-center gap-1.5 text-sm text-muted-foreground sm:inline-flex">
                <span aria-hidden="true" className="shrink-0 opacity-45">/</span>
                <span className="truncate">{pageTitle}</span>
              </span>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2" style={controlsStyle}>
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={toggleSettingsView}
            onMouseEnter={settingsRouteView.preload}
            onFocus={settingsRouteView.preload}
            title={currentView === "settings" ? t("backToPrevious") : t("openSettings")}
            aria-pressed={currentView === "settings"}
          >
            <IconPlaceholder
              lucide="SettingsIcon"
              hugeicons="SettingsIcon"
              remixicon="RiSettingsLine"
            />
          </Button>

          {showWindowControls ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => void toggleAlwaysOnTop()}
                title={alwaysOnTop ? t("disableAlwaysOnTop") : t("enableAlwaysOnTop")}
                aria-pressed={alwaysOnTop}
              >
                {alwaysOnTop ? <IconPlaceholder lucide="PinOff" hugeicons="PinOffIcon" remixicon="RiUnpinLine" /> : <IconPlaceholder lucide="Pin" hugeicons="PinIcon" remixicon="RiPushpinLine" />}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => void toggleWindowWidth()}
                title={showCollapseWindow ? t("collapseCompactWindow") : t("expandWideWindow")}
                aria-pressed={showCollapseWindow}
              >
                <IconPlaceholder
                  lucide={showCollapseWindow ? "PanelLeftClose" : "PanelLeftOpen"}
                  hugeicons={showCollapseWindow ? "PanelLeftOpenIcon" : "PanelLeftCloseIcon"}
                  remixicon={showCollapseWindow ? "RiSidebarFoldLine" : "RiSidebarUnfoldLine"}
                />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => void minimizeWindow()}
                title={t("minimize")}
              >
                <IconPlaceholder lucide="Minus" hugeicons="MinusSignIcon" remixicon="RiSubtractLine" />
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="icon"
                onClick={() => void closeWindow()}
                title={closeAction === "tray" ? t("hideToTray") : t("close")}
              >
                <IconPlaceholder lucide="X" hugeicons="Cancel01Icon" remixicon="RiCloseLine" />
              </Button>
            </>
          ) : null}
        </div>
      </div>
      <Separator />
    </header>
  );
}
