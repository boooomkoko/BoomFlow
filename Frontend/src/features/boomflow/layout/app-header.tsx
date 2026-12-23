import type { CSSProperties } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder"
import { Button } from "@/components/ui/button";
import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler"
import { useAppStore } from "@/features/boomflow/store";
import { Separator } from "@/components/ui/separator"
import {
  HOME_ROUTE_PATH,
  SETTINGS_ROUTE_PATH,
  resolveAppRouteState
} from "@/features/boomflow/router";
import boomFlowLogo from "@/assets/boomflow.svg";

const DRAG_STYLE = { WebkitAppRegion: "drag" } as CSSProperties;
const NO_DRAG_STYLE = { WebkitAppRegion: "no-drag" } as CSSProperties;

export function AppHeader() {
  const { t } = useTranslation("header-footer");
  const location = useLocation();
  const navigate = useNavigate();

  const alwaysOnTop = useAppStore((s) => s.alwaysOnTop);
  const closeAction = useAppStore((s) => s.form.closeAction);
  const bridgeAvailable = useAppStore((s) => s.bridgeAvailable);
  const busy = useAppStore((s) => s.busy);
  const { toggleAlwaysOnTop, minimizeWindow, closeWindow } = useAppStore.getState();

  const { currentView } = resolveAppRouteState(location.pathname);
  const showWindowControls = bridgeAvailable;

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
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <AnimatePresence mode="popLayout" initial={false}>
            {currentView === "home" ? (
              <motion.img
                key="logo"
                src={boomFlowLogo}
                alt="BoomFlow Logo"
                className="h-6 w-8 select-none dark:invert"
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
          <p className="min-w-0 truncate select-none font-semibold">{appTitle}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2" style={controlsStyle}>

          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={toggleSettingsView}
            title={currentView === "settings" ? t("backToPrevious") : t("openSettings")}
            aria-pressed={currentView === "settings"}
          >
            <IconPlaceholder
              lucide="SettingsIcon"
              hugeicons="SettingsIcon"
              remixicon="RiSettingsLine"
            />
          </Button>

          <Button asChild type="button" variant="outline" size="icon" title={t("toggleTheme")}>
            <AnimatedThemeToggler />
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
