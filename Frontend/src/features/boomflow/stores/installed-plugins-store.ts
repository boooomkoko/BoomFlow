import { create } from "zustand";
import {
  boomflowApi,
  type InstalledPluginRecordDto,
} from "@/features/boomflow/api/boomflow-api";

interface InstalledPluginsStoreState {
  plugins: InstalledPluginRecordDto[];
  safeMode: boolean;
  loaded: boolean;
  loading: boolean;
  refreshPlugins: () => Promise<InstalledPluginRecordDto[]>;
}

export const useInstalledPluginsStore = create<InstalledPluginsStoreState>((set, get) => ({
  plugins: [],
  safeMode: false,
  loaded: false,
  loading: false,
  refreshPlugins: async () => {
    set({ loading: true });
    try {
      const overview = await boomflowApi.pluginGetRuntimeOverview();
      set({
        plugins: overview.plugins,
        safeMode: overview.safeMode,
        loaded: true,
        loading: false,
      });
      return overview.plugins;
    } catch {
      set({ loaded: true, loading: false });
      return get().plugins;
    }
  },
}));
