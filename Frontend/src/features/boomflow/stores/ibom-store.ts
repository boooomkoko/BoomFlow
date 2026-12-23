import { create } from "zustand";
import { persist } from "zustand/middleware";

import type { IbomConfig, IbomPcbFileItem } from "@/features/boomflow/types";
import {
  defaultIbomLayerVisibility,
  type CompiledIbomBoard,
  type IbomBoardTheme,
  type IbomLayerVisibility,
  type IbomViewSide
} from "@/features/boomflow/views/ibom/ibom-model";
import {
  DEFAULT_IBOM_CONFIG,
  normalizeIbomConfig,
  type IbomExportMeta,
  type IbomMainTab
} from "@/features/boomflow/views/ibom/ibom-types";

const LEGACY_CONFIG_KEY = "boomflow.ibom.config.v1";

function loadLegacyConfigFallback(): IbomConfig {
  try {
    const raw = localStorage.getItem(LEGACY_CONFIG_KEY);
    if (!raw) return DEFAULT_IBOM_CONFIG;
    return normalizeIbomConfig(JSON.parse(raw) as Partial<IbomConfig>);
  } catch {
    return DEFAULT_IBOM_CONFIG;
  }
}

interface IbomStoreState {
  // Persisted user preferences
  config: IbomConfig;
  boardTheme: IbomBoardTheme;
  unit: "mm" | "mil";
  mirrorBack: boolean;
  groupedMode: boolean;

  // Session runtime state (survives switching BoomFlow tools without re-exporting!)
  board: CompiledIbomBoard | null;
  exportMeta: IbomExportMeta | null;
  pcbFiles: IbomPcbFileItem[];
  mainTab: IbomMainTab;
  viewSide: IbomViewSide;
  rotationDeg: number;
  layerVis: IbomLayerVisibility;

  // Actions
  setConfig: (config: IbomConfig) => void;
  setBoardTheme: (theme: IbomBoardTheme) => void;
  setUnit: (unit: "mm" | "mil") => void;
  setMirrorBack: (mirror: boolean) => void;
  setGroupedMode: (grouped: boolean) => void;
  setLoadedBoard: (board: CompiledIbomBoard | null, meta: IbomExportMeta | null) => void;
  setPcbFiles: (files: IbomPcbFileItem[]) => void;
  setMainTab: (tab: IbomMainTab) => void;
  setViewSide: (side: IbomViewSide) => void;
  setRotationDeg: (deg: number | ((prev: number) => number)) => void;
  setLayerVis: (
    next: IbomLayerVisibility | ((prev: IbomLayerVisibility) => IbomLayerVisibility)
  ) => void;
}

export const useIbomStore = create<IbomStoreState>()(
  persist(
    (set) => ({
      config: loadLegacyConfigFallback(),
      boardTheme: "auto",
      unit: "mm",
      mirrorBack: true,
      groupedMode: true,

      board: null,
      exportMeta: null,
      pcbFiles: [],
      mainTab: "interactive",
      viewSide: "FB",
      rotationDeg: 0,
      layerVis: defaultIbomLayerVisibility(),

      setConfig: (config) => {
        const normalized = normalizeIbomConfig(config);
        try {
          localStorage.setItem(LEGACY_CONFIG_KEY, JSON.stringify(normalized));
        } catch {
          // ignore
        }
        set({ config: normalized });
      },
      setBoardTheme: (boardTheme) => set({ boardTheme }),
      setUnit: (unit) => set({ unit }),
      setMirrorBack: (mirrorBack) => set({ mirrorBack }),
      setGroupedMode: (groupedMode) => set({ groupedMode }),
      setLoadedBoard: (board, exportMeta) => set({ board, exportMeta }),
      setPcbFiles: (pcbFiles) => set({ pcbFiles }),
      setMainTab: (mainTab) => set({ mainTab }),
      setViewSide: (viewSide) => set({ viewSide }),
      setRotationDeg: (deg) =>
        set((state) => ({
          rotationDeg: typeof deg === "function" ? deg(state.rotationDeg) : deg
        })),
      setLayerVis: (next) =>
        set((state) => ({
          layerVis: typeof next === "function" ? next(state.layerVis) : next
        }))
    }),
    {
      name: "boomflow-ibom-store-v2",
      partialize: (state) => ({
        config: state.config,
        boardTheme: state.boardTheme,
        unit: state.unit,
        mirrorBack: state.mirrorBack,
        groupedMode: state.groupedMode
      }),
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<IbomStoreState> | undefined;
        return {
          ...currentState,
          ...(persisted ?? {}),
          config: persisted?.config
            ? normalizeIbomConfig(persisted.config)
            : loadLegacyConfigFallback()
        };
      }
    }
  )
);
