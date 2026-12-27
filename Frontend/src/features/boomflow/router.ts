import { matchPath } from "react-router-dom";

import type { AppView } from "@/features/boomflow/types";

const DEFAULT_TOOL_ID = "silk";
const TOOL_ROUTE_PATTERN = "/tools/:toolId";

export const HOME_ROUTE_PATH = "/";
export const SETTINGS_ROUTE_PATH = "/settings";
export const PLUGIN_RUNNER_TOOL_ID = "plugin-runner";

export function buildPluginToolRoutePath(pluginId: string): string {
  return `/tools/${PLUGIN_RUNNER_TOOL_ID}?id=${encodeURIComponent(pluginId)}`;
}

interface AppRouteState {
  currentView: AppView;
  selectedToolId: string;
  isKnownRoute: boolean;
}

function normalizePathname(pathname: string): string {
  if (!pathname) {
    return HOME_ROUTE_PATH;
  }
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export function resolveAppRouteState(pathname: string): AppRouteState {
  const normalizedPathname = normalizePathname(pathname);

  if (normalizedPathname === HOME_ROUTE_PATH) {
    return {
      currentView: "home",
      selectedToolId: DEFAULT_TOOL_ID,
      isKnownRoute: true
    };
  }

  if (normalizedPathname === SETTINGS_ROUTE_PATH) {
    return {
      currentView: "settings",
      selectedToolId: DEFAULT_TOOL_ID,
      isKnownRoute: true
    };
  }

  const toolMatch = matchPath(
    { path: TOOL_ROUTE_PATTERN, end: true },
    normalizedPathname
  );
  const routeToolId = String(toolMatch?.params?.toolId || "").trim();
  if (toolMatch) {
    return {
      currentView: "tool",
      selectedToolId: routeToolId || DEFAULT_TOOL_ID,
      isKnownRoute: true
    };
  }

  return {
    currentView: "home",
    selectedToolId: DEFAULT_TOOL_ID,
    isKnownRoute: false
  };
}

export function buildToolRoutePath(toolId: string): string {
  const normalizedToolId = String(toolId || "").trim() || DEFAULT_TOOL_ID;
  return `/tools/${encodeURIComponent(normalizedToolId)}`;
}

type AppNavigateFn = (to: string | number, options?: { replace?: boolean }) => void;

let registeredAppNavigate: AppNavigateFn | null = null;

/**
 * Registers the active router's `navigate` function from the top-level `<App />`.
 * Keeps memoized, always-mounted views (like `HomeView` & `PluginMarketplaceTab`)
 * decoupled from React Router's `useNavigate()` (which subscribes to `useLocation()`
 * under `<HashRouter>` and otherwise forces full re-renders on every route transition).
 */
export function registerAppNavigate(fn: AppNavigateFn | null): void {
  registeredAppNavigate = fn;
}

export function navigateApp(
  to: string | number,
  options?: { replace?: boolean }
): void {
  if (registeredAppNavigate) {
    registeredAppNavigate(to, options);
    return;
  }
  if (typeof window !== "undefined" && typeof to === "string") {
    window.location.hash = to.startsWith("#") ? to : `#${to}`;
  }
}
