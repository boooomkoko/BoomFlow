import { create } from "zustand";

import type {
  CellManualOverride,
  ImpedanceRuleConfig,
  ImpedanceSolvedCell,
  LayerTopologyOverride,
  SolverOptions,
  SpacingConfig,
  StackupApplyOptions,
  StackupApplyResult,
  StackupBoardContext,
  StackupLayer,
  StackupPreset,
  StackupSolveMatrixResult
} from "@/features/boomflow/generated";

export type StackupDisplayUnit = "mil" | "mm";

export const MM_PER_MIL = 0.0254;
export const MIL_PER_MM = 1 / MM_PER_MIL;

export function formatDim(mm: number, unit: StackupDisplayUnit, decimals?: number): string {
  if (!Number.isFinite(mm)) return "0";
  if (unit === "mm") {
    const d = decimals ?? 4;
    return Number(mm.toFixed(d)).toString();
  }
  const d = decimals ?? 2;
  return Number((mm * MIL_PER_MM).toFixed(d)).toString();
}

export function parseDimToMm(raw: string, unit: StackupDisplayUnit): number | null {
  const num = Number.parseFloat(raw.trim());
  if (!Number.isFinite(num) || num < 0) return null;
  return unit === "mm" ? num : num * MM_PER_MIL;
}

const DEFAULT_SOLVER_OPTIONS: SolverOptions = {
  minTraceWidthMm: 3.5 * MM_PER_MIL,
  minTraceSpaceMm: 3.5 * MM_PER_MIL,
  gridStepMil: 0.05,
  includeSolderMask: true,
  solderMaskC1Mm: 0.02,
  solderMaskC2Mm: 0.015,
  solderMaskDk: 3.8,
  etchAngleDeg: 80.0,
  tolerancePct: 5.0
};

const DEFAULT_SPACING: SpacingConfig = {
  updateDefaultSpacing: true,
  lineLineMm: 4.0 * MM_PER_MIL,
  lineShapeMm: 6.0 * MM_PER_MIL,
  lineViaMm: 4.0 * MM_PER_MIL,
  lineSmdMm: 4.0 * MM_PER_MIL,
  lineThruMm: 5.0 * MM_PER_MIL,
  shapeShapeMm: 7.0 * MM_PER_MIL,
  viaViaMm: 5.0 * MM_PER_MIL,
  viaShapeMm: 6.0 * MM_PER_MIL,
  holeLineMm: 6.5 * MM_PER_MIL,
  holeShapeMm: 6.5 * MM_PER_MIL
};

const DEFAULT_APPLY_OPTIONS: StackupApplyOptions = {
  applyStackup: true,
  includeSolderMask: true,
  applyPhysicalCsets: true,
  updateDefaultPhysical: true,
  applySpacingCsets: true,
  createNetClasses: false,
  applyElectricalCsets: false,
  unlockLockedCsets: true,
  neckWidthRatio: 0.85,
  dpGapToleranceMil: 0.5
};

interface StackupStoreState {
  initialized: boolean;
  unit: StackupDisplayUnit;
  profileName: string;
  selectedLayerId: string | null;

  presets: StackupPreset[];
  layers: StackupLayer[];
  rules: ImpedanceRuleConfig[];
  solverOptions: SolverOptions;
  spacing: SpacingConfig;
  applyOptions: StackupApplyOptions;
  overrides: CellManualOverride[];

  matrixResult: StackupSolveMatrixResult | null;
  boardContext: StackupBoardContext | null;
  lastApplyResult: StackupApplyResult | null;

  setUnit: (unit: StackupDisplayUnit) => void;
  setProfileName: (name: string) => void;
  setSelectedLayerId: (id: string | null) => void;
  initFromBundle: (
    presets: StackupPreset[],
    defaultRules: ImpedanceRuleConfig[],
    defaultSpacing: SpacingConfig
  ) => void;
  setPresets: (presets: StackupPreset[]) => void;
  loadPreset: (preset: StackupPreset) => void;
  setLayers: (layers: StackupLayer[]) => void;
  updateLayer: (id: string, patch: Partial<StackupLayer>) => void;
  setRules: (rules: ImpedanceRuleConfig[]) => void;
  updateRule: (id: string, patch: Partial<ImpedanceRuleConfig>) => void;
  setRuleLayerOverride: (
    ruleId: string,
    layerName: string,
    override: LayerTopologyOverride | null
  ) => void;
  addRule: (rule: ImpedanceRuleConfig) => void;
  removeRule: (id: string) => void;
  updateSolverOptions: (patch: Partial<SolverOptions>) => void;
  updateSpacing: (patch: Partial<SpacingConfig>) => void;
  updateApplyOptions: (patch: Partial<StackupApplyOptions>) => void;
  setCellOverride: (
    ruleId: string,
    layerName: string,
    widthMm: number | null,
    spacingMm: number | null
  ) => void;
  clearOverrides: () => void;
  setMatrixResult: (res: StackupSolveMatrixResult | null) => void;
  setBoardContext: (ctx: StackupBoardContext | null) => void;
  setLastApplyResult: (res: StackupApplyResult | null) => void;
  applyImported: (
    name: string,
    layers: StackupLayer[],
    suggestedRules?: ImpedanceRuleConfig[]
  ) => void;
}

function extractMaskDk(layers: StackupLayer[]): number | null {
  const mask = layers.find((l) => l.role === "solder_mask" && l.dk > 1.0);
  return mask ? mask.dk : null;
}

function pruneOrphanedOverrides(
  overrides: CellManualOverride[],
  layers: StackupLayer[]
): CellManualOverride[] {
  const sigNames = new Set(
    layers.filter((l) => l.role === "signal").map((l) => l.name.toUpperCase())
  );
  return overrides.filter((o) => sigNames.has(o.layerName.toUpperCase()));
}

function normalizeRule(rule: ImpedanceRuleConfig): ImpedanceRuleConfig {
  return {
    ...rule,
    layerOverrides: rule.layerOverrides ? { ...rule.layerOverrides } : {}
  };
}

function pruneRuleLayerOverrides(
  rules: ImpedanceRuleConfig[],
  layers: StackupLayer[]
): ImpedanceRuleConfig[] {
  const sigNames = new Set(
    layers.filter((l) => l.role === "signal").map((l) => l.name.toUpperCase())
  );
  return rules.map((r) => {
    const entries = Object.entries(r.layerOverrides ?? {});
    if (entries.length === 0) return r;
    const next: ImpedanceRuleConfig["layerOverrides"] = {};
    let changed = false;
    for (const [k, v] of entries) {
      if (v && sigNames.has(k.toUpperCase())) {
        next[k] = v;
      } else {
        changed = true;
      }
    }
    return changed ? { ...r, layerOverrides: next } : r;
  });
}

function isBroadside(topo: string | null | undefined): boolean {
  return topo === "broadside_stripline" || topo === "broadside_microstrip";
}

export const useStackupStore = create<StackupStoreState>((set) => ({
  initialized: false,
  unit: "mil",
  profileName: "JLC04161H-3313 (4L · 1.6mm)",
  selectedLayerId: null,

  presets: [],
  layers: [],
  rules: [],
  solverOptions: DEFAULT_SOLVER_OPTIONS,
  spacing: DEFAULT_SPACING,
  applyOptions: DEFAULT_APPLY_OPTIONS,
  overrides: [],

  matrixResult: null,
  boardContext: null,
  lastApplyResult: null,

  setUnit: (unit) => set({ unit }),
  setProfileName: (profileName) => set({ profileName }),
  setSelectedLayerId: (selectedLayerId) => set({ selectedLayerId }),

  initFromBundle: (presets, defaultRules, defaultSpacing) =>
    set((state) => {
      if (state.initialized && state.layers.length > 0) {
        return { presets };
      }
      const firstPreset = presets[0];
      const nextLayers = firstPreset
        ? firstPreset.layers.map((l) => ({ ...l }))
        : state.layers;
      const maskDk = extractMaskDk(nextLayers);
      return {
        initialized: true,
        presets,
        profileName: firstPreset ? firstPreset.name : state.profileName,
        layers: nextLayers,
        rules:
          state.rules.length > 0
            ? state.rules
            : defaultRules.map((r) => normalizeRule(r)),
        spacing: defaultSpacing,
        solverOptions: firstPreset
          ? {
              ...state.solverOptions,
              minTraceWidthMm: firstPreset.minTraceMil * MM_PER_MIL,
              minTraceSpaceMm: firstPreset.minSpaceMil * MM_PER_MIL,
              ...(maskDk !== null ? { solderMaskDk: maskDk } : {})
            }
          : state.solverOptions
      };
    }),

  setPresets: (presets) => set({ presets }),

  loadPreset: (preset) =>
    set((state) => {
      const nextLayers = preset.layers.map((l) => ({ ...l }));
      const maskDk = extractMaskDk(nextLayers);
      const baseSolver = preset.solverOptions
        ? { ...preset.solverOptions }
        : {
            ...state.solverOptions,
            minTraceWidthMm: preset.minTraceMil * MM_PER_MIL,
            minTraceSpaceMm: preset.minSpaceMil * MM_PER_MIL
          };
      return {
        profileName: preset.name,
        layers: nextLayers,
        overrides: [],
        selectedLayerId: null,
        rules:
          preset.rules && preset.rules.length > 0
            ? preset.rules.map((r) => normalizeRule(r))
            : pruneRuleLayerOverrides(state.rules, nextLayers),
        spacing: preset.spacing ? { ...preset.spacing } : state.spacing,
        solverOptions: {
          ...baseSolver,
          ...(maskDk !== null ? { solderMaskDk: maskDk } : {})
        }
      };
    }),

  setLayers: (layers) =>
    set((state) => ({
      layers,
      overrides: pruneOrphanedOverrides(state.overrides, layers),
      rules: pruneRuleLayerOverrides(state.rules, layers)
    })),

  updateLayer: (id, patch) =>
    set((state) => {
      const target = state.layers.find((l) => l.id === id);
      const nextLayers = state.layers.map((l) => (l.id === id ? { ...l, ...patch } : l));
      let nextOverrides = state.overrides;
      let nextRules = state.rules;

      // Keep manual cell overrides and per-layer topology overrides linked when a signal layer is renamed
      if (target && patch.name !== undefined && patch.name !== target.name) {
        const oldUp = target.name.toUpperCase();
        nextOverrides = nextOverrides.map((o) =>
          o.layerName.toUpperCase() === oldUp ? { ...o, layerName: patch.name! } : o
        );
        nextRules = nextRules.map((r) => {
          const entries = Object.entries(r.layerOverrides ?? {});
          if (entries.length === 0) return r;
          const updated: ImpedanceRuleConfig["layerOverrides"] = {};
          let changed = false;
          for (const [k, v] of entries) {
            if (!v) continue;
            if (k.toUpperCase() === oldUp) {
              updated[patch.name!] = v;
              changed = true;
            } else {
              updated[k] = v;
            }
          }
          return changed ? { ...r, layerOverrides: updated } : r;
        });
      }
      if (patch.role !== undefined) {
        nextOverrides = pruneOrphanedOverrides(nextOverrides, nextLayers);
        nextRules = pruneRuleLayerOverrides(nextRules, nextLayers);
      }

      // Keep SolverOptions.solderMaskDk synchronized with stackup solder mask Dk
      const nextSolverOptions =
        target?.role === "solder_mask" && patch.dk !== undefined
          ? { ...state.solverOptions, solderMaskDk: patch.dk }
          : state.solverOptions;

      return {
        layers: nextLayers,
        overrides: nextOverrides,
        rules: nextRules,
        solverOptions: nextSolverOptions
      };
    }),

  setRules: (rules) => set({ rules: rules.map((r) => normalizeRule(r)) }),

  updateRule: (id, patch) =>
    set((state) => ({
      rules: state.rules.map((r) => {
        if (r.id !== id) return r;
        const merged = normalizeRule({ ...r, ...patch });
        // Broadside-coupled models are differential-only; revert them to Auto when switching back to SE
        if (patch.mode === "single_ended") {
          const cleaned: ImpedanceRuleConfig["layerOverrides"] = {};
          for (const [k, v] of Object.entries(merged.layerOverrides ?? {})) {
            if (v && !isBroadside(v.topology)) {
              cleaned[k] = v;
            }
          }
          merged.layerOverrides = cleaned;
          if (isBroadside(merged.topologyOverride)) {
            merged.topologyOverride = null;
          }
        }
        return merged;
      })
    })),

  setRuleLayerOverride: (ruleId, layerName, override) =>
    set((state) => ({
      rules: state.rules.map((r) => {
        if (r.id !== ruleId) return r;
        const targetUp = layerName.toUpperCase();
        const nextMap: ImpedanceRuleConfig["layerOverrides"] = {};
        for (const [k, v] of Object.entries(r.layerOverrides ?? {})) {
          if (v && k.toUpperCase() !== targetUp) {
            nextMap[k] = v;
          }
        }
        if (override) {
          nextMap[layerName] = override;
        }
        return {
          ...r,
          topologyOverride: null,
          layerOverrides: nextMap
        };
      })
    })),

  addRule: (rule) =>
    set((state) => ({
      rules: [...state.rules, normalizeRule(rule)]
    })),

  removeRule: (id) =>
    set((state) => ({
      rules: state.rules.filter((r) => r.id !== id),
      overrides: state.overrides.filter((o) => o.ruleId !== id)
    })),

  updateSolverOptions: (patch) =>
    set((state) => {
      const nextLayers =
        patch.solderMaskDk !== undefined
          ? state.layers.map((l) =>
              l.role === "solder_mask" ? { ...l, dk: patch.solderMaskDk! } : l
            )
          : state.layers;
      return {
        layers: nextLayers,
        solverOptions: { ...state.solverOptions, ...patch }
      };
    }),

  updateSpacing: (patch) =>
    set((state) => ({
      spacing: { ...state.spacing, ...patch }
    })),

  updateApplyOptions: (patch) =>
    set((state) => ({
      applyOptions: { ...state.applyOptions, ...patch }
    })),

  setCellOverride: (ruleId, layerName, widthMm, spacingMm) =>
    set((state) => {
      const up = layerName.toUpperCase();
      const rest = state.overrides.filter(
        (o) => !(o.ruleId === ruleId && o.layerName.toUpperCase() === up)
      );
      if (widthMm === null && spacingMm === null) {
        return { overrides: rest };
      }
      return {
        overrides: [...rest, { ruleId, layerName, widthMm, spacingMm }]
      };
    }),

  clearOverrides: () => set({ overrides: [] }),
  setMatrixResult: (matrixResult) => set({ matrixResult }),
  setBoardContext: (boardContext) => set({ boardContext }),
  setLastApplyResult: (lastApplyResult) => set({ lastApplyResult }),

  applyImported: (name, layers, suggestedRules) =>
    set((state) => {
      const nextLayers = layers.map((l) => ({ ...l }));
      const maskDk = extractMaskDk(nextLayers);
      return {
        profileName: name,
        layers: nextLayers,
        overrides: [],
        selectedLayerId: null,
        solverOptions:
          maskDk !== null
            ? { ...state.solverOptions, solderMaskDk: maskDk }
            : state.solverOptions,
        rules:
          suggestedRules && suggestedRules.length > 0
            ? suggestedRules.map((r) => normalizeRule(r))
            : pruneRuleLayerOverrides(state.rules, nextLayers)
      };
    })
}));

export function getCellKey(cell: Pick<ImpedanceSolvedCell, "ruleId" | "layerName">): string {
  return `${cell.ruleId}::${cell.layerName.toUpperCase()}`;
}
