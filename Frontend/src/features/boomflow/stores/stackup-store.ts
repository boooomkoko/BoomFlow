import { create } from "zustand";

import type {
  CellManualOverride,
  ImpedanceRuleConfig,
  ImpedanceSolvedCell,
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
  loadPreset: (preset: StackupPreset) => void;
  setLayers: (layers: StackupLayer[]) => void;
  updateLayer: (id: string, patch: Partial<StackupLayer>) => void;
  setRules: (rules: ImpedanceRuleConfig[]) => void;
  updateRule: (id: string, patch: Partial<ImpedanceRuleConfig>) => void;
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
      return {
        initialized: true,
        presets,
        profileName: firstPreset ? firstPreset.name : state.profileName,
        layers: firstPreset ? firstPreset.layers.map((l) => ({ ...l })) : state.layers,
        rules: state.rules.length > 0 ? state.rules : defaultRules.map((r) => ({ ...r })),
        spacing: defaultSpacing,
        solverOptions: firstPreset
          ? {
              ...state.solverOptions,
              minTraceWidthMm: firstPreset.minTraceMil * MM_PER_MIL,
              minTraceSpaceMm: firstPreset.minSpaceMil * MM_PER_MIL
            }
          : state.solverOptions
      };
    }),

  loadPreset: (preset) =>
    set((state) => ({
      profileName: preset.name,
      layers: preset.layers.map((l) => ({ ...l })),
      overrides: [],
      selectedLayerId: preset.layers[1]?.id ?? preset.layers[0]?.id ?? null,
      solverOptions: {
        ...state.solverOptions,
        minTraceWidthMm: preset.minTraceMil * MM_PER_MIL,
        minTraceSpaceMm: preset.minSpaceMil * MM_PER_MIL
      }
    })),

  setLayers: (layers) => set({ layers }),

  updateLayer: (id, patch) =>
    set((state) => ({
      layers: state.layers.map((l) => (l.id === id ? { ...l, ...patch } : l))
    })),

  setRules: (rules) => set({ rules }),

  updateRule: (id, patch) =>
    set((state) => ({
      rules: state.rules.map((r) => (r.id === id ? { ...r, ...patch } : r))
    })),

  addRule: (rule) =>
    set((state) => ({
      rules: [...state.rules, rule]
    })),

  removeRule: (id) =>
    set((state) => ({
      rules: state.rules.filter((r) => r.id !== id),
      overrides: state.overrides.filter((o) => o.ruleId !== id)
    })),

  updateSolverOptions: (patch) =>
    set((state) => ({
      solverOptions: { ...state.solverOptions, ...patch }
    })),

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
    set((state) => ({
      profileName: name,
      layers: layers.map((l) => ({ ...l })),
      overrides: [],
      selectedLayerId: layers.find((l) => l.role === "signal")?.id ?? layers[0]?.id ?? null,
      rules:
        suggestedRules && suggestedRules.length > 0
          ? suggestedRules.map((r) => ({ ...r }))
          : state.rules
    }))
}));

export function getCellKey(cell: Pick<ImpedanceSolvedCell, "ruleId" | "layerName">): string {
  return `${cell.ruleId}::${cell.layerName.toUpperCase()}`;
}
