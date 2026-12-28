import { create } from "zustand";

import type {
  DcIrBoardContext,
  DcIrDemoInfo,
  DcIrNetGeometry,
  DcIrSolveResult,
  DcIrSolverOptions,
  DcIrTerminalSpec
} from "@/features/boomflow/generated";
import type {
  DcIrColormapId,
  DcIrFieldMode
} from "@/features/boomflow/views/dc-ir/dc-ir-colormaps";

export type DcIrSourceMode = "allegro" | "demo";
export type DcIrViewMode = "3d" | "2d";
export type DcIrScaleMode = "limit" | "auto";

export interface DcIrBaselineSnapshot {
  label: string;
  timestamp: number;
  maxIrDropMv: number;
  maxIrDropPct: number;
  maxJAperMm2: number;
  maxTempRiseC: number;
  totalPowerLossMw: number;
  overloadedViaCount: number;
  peakViaCurrentA: number;
  peakViaUtilPct: number;
}

export const DEFAULT_DC_IR_SOLVER_OPTIONS: DcIrSolverOptions = {
  meshQuality: "standard",
  copperConductivitySM: 5.8e7,
  viaPlatingUm: 20,
  solidFilledVias: false,
  ambientTempC: 25,
  thermalCoupling: true,
  runConvergenceCheck: true,
  runCornerAnalysis: true,
  maxDropPctLimit: 3.0,
  maxJAPerMm2Limit: 35.0,
  viaTempRiseLimitC: 20.0
};

interface DcIrStoreState {
  sourceMode: DcIrSourceMode;
  demos: DcIrDemoInfo[];
  selectedDemoId: string;
  boardContext: DcIrBoardContext | null;
  selectedNetName: string;
  geometry: DcIrNetGeometry | null;
  terminals: DcIrTerminalSpec[];
  solverOptions: DcIrSolverOptions;
  result: DcIrSolveResult | null;
  baseline: DcIrBaselineSnapshot | null;

  // Viewport controls
  viewMode: DcIrViewMode;
  fieldMode: DcIrFieldMode;
  scaleMode: DcIrScaleMode;
  colormap: DcIrColormapId;
  explodeFactor: number;
  reliefScale: number;
  showStreamlines: boolean;
  showVias: boolean;
  showSubstrate: boolean;
  showContours: boolean;
  visibleLayers: Record<number, boolean>;
  selectedViaId: string | null;
  selectedHotspotId: string | null;

  // Actions
  setSourceMode: (mode: DcIrSourceMode) => void;
  setDemos: (demos: DcIrDemoInfo[]) => void;
  setSelectedDemoId: (id: string) => void;
  setBoardContext: (ctx: DcIrBoardContext | null) => void;
  setSelectedNetName: (name: string) => void;
  setGeometry: (geom: DcIrNetGeometry | null) => void;
  updateTerminal: (refdes: string, patch: Partial<DcIrTerminalSpec>) => void;
  updateSolverOptions: (patch: Partial<DcIrSolverOptions>) => void;
  setResult: (res: DcIrSolveResult | null) => void;
  lockBaselineFromResult: () => void;
  clearBaseline: () => void;

  setViewMode: (mode: DcIrViewMode) => void;
  setFieldMode: (mode: DcIrFieldMode) => void;
  setScaleMode: (mode: DcIrScaleMode) => void;
  setColormap: (cm: DcIrColormapId) => void;
  setExplodeFactor: (val: number) => void;
  setReliefScale: (val: number) => void;
  setShowStreamlines: (v: boolean) => void;
  setShowVias: (v: boolean) => void;
  setShowSubstrate: (v: boolean) => void;
  setShowContours: (v: boolean) => void;
  toggleLayerVisibility: (layerIdx: number) => void;
  soloLayerVisibility: (layerIdx: number | null) => void;
  setSelectedViaId: (id: string | null) => void;
  setSelectedHotspotId: (id: string | null) => void;
}

function buildDefaultTerminals(geom: DcIrNetGeometry): DcIrTerminalSpec[] {
  return geom.components.map((c) => ({
    refdes: c.refdes,
    role: c.guessedRole,
    voltageV: geom.nominalVoltageV,
    currentA: c.suggestedCurrentA,
    contactMohm: 0
  }));
}

export const useDcIrStore = create<DcIrStoreState>((set, get) => ({
  sourceMode: "demo",
  demos: [],
  selectedDemoId: "buck_4l_3v3_8a",
  boardContext: null,
  selectedNetName: "",
  geometry: null,
  terminals: [],
  solverOptions: { ...DEFAULT_DC_IR_SOLVER_OPTIONS },
  result: null,
  baseline: null,

  viewMode: "3d",
  fieldMode: "drop_mv",
  scaleMode: "limit",
  colormap: "ansys_rainbow",
  explodeFactor: 5.5,
  reliefScale: 0.0,
  showStreamlines: true,
  showVias: true,
  showSubstrate: true,
  showContours: true,
  visibleLayers: {},
  selectedViaId: null,
  selectedHotspotId: null,

  setSourceMode: (mode) => set({ sourceMode: mode }),
  setDemos: (demos) => set({ demos }),
  setSelectedDemoId: (id) => set({ selectedDemoId: id }),
  setBoardContext: (ctx) =>
    set((s) => ({
      boardContext: ctx,
      selectedNetName:
        ctx && ctx.nets.length > 0
          ? ctx.nets.some((n) => n.name === s.selectedNetName)
            ? s.selectedNetName
            : ctx.nets[0].name
          : s.selectedNetName
    })),
  setSelectedNetName: (name) => set({ selectedNetName: name }),
  setGeometry: (geom) => {
    if (!geom) {
      set({ geometry: null, terminals: [], result: null, visibleLayers: {} });
      return;
    }
    const vis: Record<number, boolean> = {};
    for (const l of geom.layers) {
      vis[l.index] = true;
    }
    set({
      geometry: geom,
      terminals: buildDefaultTerminals(geom),
      visibleLayers: vis,
      selectedViaId: null,
      selectedHotspotId: null
    });
  },
  updateTerminal: (refdes, patch) =>
    set((s) => ({
      terminals: s.terminals.map((t) => (t.refdes === refdes ? { ...t, ...patch } : t))
    })),
  updateSolverOptions: (patch) =>
    set((s) => ({
      solverOptions: { ...s.solverOptions, ...patch }
    })),
  setResult: (res) => {
    if (!res) {
      set({ result: null });
      return;
    }
    const prevVis = get().visibleLayers;
    const vis: Record<number, boolean> = {};
    for (const l of res.layers) {
      vis[l.layerIndex] = prevVis[l.layerIndex] ?? true;
    }
    set({ result: res, visibleLayers: vis });
  },
  lockBaselineFromResult: () => {
    const res = get().result;
    if (!res) return;
    const topVia = res.vias[0];
    set({
      baseline: {
        label: `${res.netName} (${new Date().toLocaleTimeString()})`,
        timestamp: Date.now(),
        maxIrDropMv: res.summary.maxIrDropMv,
        maxIrDropPct: res.summary.maxIrDropPct,
        maxJAperMm2: res.summary.maxJAPerMm2,
        maxTempRiseC: res.summary.maxTempRiseC,
        totalPowerLossMw: res.summary.totalPowerLossMw,
        overloadedViaCount: res.summary.overloadedViaCount,
        peakViaCurrentA: topVia?.currentA ?? 0,
        peakViaUtilPct: topVia?.utilizationPct ?? 0
      }
    });
  },
  clearBaseline: () => set({ baseline: null }),

  setViewMode: (viewMode) => set({ viewMode }),
  setFieldMode: (fieldMode) => set({ fieldMode }),
  setScaleMode: (scaleMode) => set({ scaleMode }),
  setColormap: (colormap) => set({ colormap }),
  setExplodeFactor: (explodeFactor) => set({ explodeFactor }),
  setReliefScale: (reliefScale) => set({ reliefScale }),
  setShowStreamlines: (showStreamlines) => set({ showStreamlines }),
  setShowVias: (showVias) => set({ showVias }),
  setShowSubstrate: (showSubstrate) => set({ showSubstrate }),
  setShowContours: (showContours) => set({ showContours }),
  toggleLayerVisibility: (layerIdx) =>
    set((s) => ({
      visibleLayers: {
        ...s.visibleLayers,
        [layerIdx]: !(s.visibleLayers[layerIdx] ?? true)
      }
    })),
  soloLayerVisibility: (layerIdx) =>
    set((s) => {
      const layers = s.result?.layers ?? [];
      const vis: Record<number, boolean> = {};
      for (const l of layers) {
        vis[l.layerIndex] = layerIdx === null ? true : l.layerIndex === layerIdx;
      }
      return { visibleLayers: vis };
    }),
  setSelectedViaId: (selectedViaId) => set({ selectedViaId }),
  setSelectedHotspotId: (selectedHotspotId) => set({ selectedHotspotId })
}));
