import { create } from "zustand";
import { persist } from "zustand/middleware";

import type {
  AutoRefDesOptions,
  AutoRefDesSolveResult
} from "@/features/boomflow/generated";
import {
  buildPresetOptions,
  DEFAULT_AUTO_REFDES_OPTIONS,
  type AutoRefDesPresetId
} from "@/features/boomflow/views/auto-refdes/auto-refdes-presets";

interface AutoRefDesStoreState {
  options: AutoRefDesOptions;
  activePreset: AutoRefDesPresetId | "custom";
  result: AutoRefDesSolveResult | null;
  selectedRefdes: string | null;
  setOptions: (patch: Partial<AutoRefDesOptions>) => void;
  applyPreset: (preset: AutoRefDesPresetId) => AutoRefDesOptions;
  resetOptions: () => void;
  setResult: (result: AutoRefDesSolveResult | null) => void;
  setSelectedRefdes: (refdes: string | null) => void;
}

export const useAutoRefDesStore = create<AutoRefDesStoreState>()(
  persist(
    (set, get) => ({
      options: DEFAULT_AUTO_REFDES_OPTIONS,
      activePreset: "smart_silk",
      result: null,
      selectedRefdes: null,
      setOptions: (patch) =>
        set((state) => ({
          options: { ...state.options, ...patch },
          activePreset: "custom"
        })),
      applyPreset: (preset) => {
        const next = buildPresetOptions(preset, get().options);
        set({ options: next, activePreset: preset });
        return next;
      },
      resetOptions: () =>
        set({
          options: DEFAULT_AUTO_REFDES_OPTIONS,
          activePreset: "smart_silk"
        }),
      setResult: (result) => set({ result }),
      setSelectedRefdes: (refdes) => set({ selectedRefdes: refdes })
    }),
    {
      name: "boomflow-auto-refdes-v4",
      partialize: (state) => ({
        options: {
          ...state.options,
          selectedRefdes: [],
          scopeMode: "all"
        },
        activePreset: state.activePreset
      }),
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<AutoRefDesStoreState> | undefined;
        const mergedOptions: AutoRefDesOptions = {
          ...DEFAULT_AUTO_REFDES_OPTIONS,
          ...(persisted?.options ?? {})
        };
        // Normalize renamed "assy_xl" -> shared printable "xl" tier
        if (mergedOptions.autoFontMinTier === "assy_xl") {
          mergedOptions.autoFontMinTier = "xl";
        }
        if (mergedOptions.autoFontMaxTier === "assy_xl") {
          mergedOptions.autoFontMaxTier = "xl";
        }
        // Smoothly migrate older Assembly configs whose floor/ceiling were silkscreen-sized
        if (mergedOptions.targetLayer.startsWith("assy_")) {
          if (
            persisted?.options &&
            persisted.options.assyFitInsideBody === undefined &&
            (mergedOptions.autoFontMinTier === "micro" || mergedOptions.autoFontMinTier === "ultra")
          ) {
            mergedOptions.autoFontMinTier = "assy_nano";
          }
          if (
            persisted?.activePreset === "assy_center" &&
            mergedOptions.autoFontMaxTier === "large"
          ) {
            mergedOptions.autoFontMaxTier = "assy_4xl";
          }
        }
        return {
          ...currentState,
          ...(persisted ?? {}),
          options: mergedOptions
        };
      }
    }
  )
);
