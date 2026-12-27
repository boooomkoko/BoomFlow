import type { ComponentType } from "react";

export interface PreloadableRouteView {
  load: () => Promise<{ default: ComponentType }>;
  getLoadedComponent: () => ComponentType | null;
  preload: () => void;
}

export function createPreloadableRouteView(
  loader: () => Promise<{ default: ComponentType }>
): PreloadableRouteView {
  let cachedPromise: Promise<{ default: ComponentType }> | null = null;
  let resolvedComponent: ComponentType | null = null;

  const load = (): Promise<{ default: ComponentType }> => {
    if (!cachedPromise) {
      cachedPromise = loader()
        .then((mod) => {
          resolvedComponent = mod.default;
          return mod;
        })
        .catch((err) => {
          cachedPromise = null;
          throw err;
        });
    }
    return cachedPromise;
  };

  return {
    load,
    getLoadedComponent: () => resolvedComponent,
    preload: () => {
      void load();
    }
  };
}

export const settingsRouteView = createPreloadableRouteView(() =>
  import("@/features/boomflow/views/settings-view").then((m) => ({
    default: m.SettingsView
  }))
);

export const pluginToolRouteView = createPreloadableRouteView(() =>
  import("@/features/boomflow/views/plugin-tool-view").then((m) => ({
    default: m.PluginToolView
  }))
);
