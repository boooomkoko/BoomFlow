/**
 * Scientific colormaps for Ansys SIwave-style 3D & 2D DC IR field visualization.
 * Uses precomputed 256-entry RGB lookup tables for zero-allocation 60 FPS rendering.
 */

import type { DcIrPolygon, DcIrTrace } from "@/features/boomflow/generated";

export type DcIrColormapId = "ansys_rainbow" | "turbo" | "inferno" | "viridis";

export type DcIrFieldMode = "drop_mv" | "voltage_v" | "j_mag" | "temp_rise";

export interface DcIrColormapDef {
  id: DcIrColormapId;
  labelKey: string;
  stops: Array<[number, number, number, number]>; // [t, r, g, b] in 0..1
}

const COLORMAP_DEFS: Record<DcIrColormapId, DcIrColormapDef> = {
  // Classic Ansys SIwave / HFSS Rainbow field spectrum (deep blue -> cyan -> green -> yellow -> red)
  ansys_rainbow: {
    id: "ansys_rainbow",
    labelKey: "colormap.ansysRainbow",
    stops: [
      [0.0, 0.05, 0.14, 0.62],
      [0.16, 0.02, 0.42, 0.94],
      [0.34, 0.0, 0.78, 0.88],
      [0.52, 0.12, 0.86, 0.36],
      [0.72, 0.96, 0.88, 0.08],
      [0.88, 0.99, 0.46, 0.05],
      [1.0, 0.88, 0.06, 0.08]
    ]
  },
  // Google Turbo perceptually uniform rainbow
  turbo: {
    id: "turbo",
    labelKey: "colormap.turbo",
    stops: [
      [0.0, 0.19, 0.07, 0.23],
      [0.15, 0.27, 0.41, 0.86],
      [0.32, 0.12, 0.73, 0.85],
      [0.5, 0.43, 0.92, 0.43],
      [0.68, 0.92, 0.82, 0.19],
      [0.85, 0.96, 0.42, 0.11],
      [1.0, 0.48, 0.02, 0.01]
    ]
  },
  // Thermal Inferno (ideal for Joule heating temperature & current density)
  inferno: {
    id: "inferno",
    labelKey: "colormap.inferno",
    stops: [
      [0.0, 0.03, 0.02, 0.1],
      [0.2, 0.28, 0.05, 0.42],
      [0.42, 0.62, 0.16, 0.39],
      [0.64, 0.89, 0.35, 0.18],
      [0.84, 0.99, 0.68, 0.09],
      [1.0, 0.99, 0.98, 0.65]
    ]
  },
  // Colorblind-friendly Viridis
  viridis: {
    id: "viridis",
    labelKey: "colormap.viridis",
    stops: [
      [0.0, 0.267, 0.005, 0.329],
      [0.25, 0.229, 0.322, 0.546],
      [0.5, 0.128, 0.567, 0.551],
      [0.75, 0.369, 0.789, 0.383],
      [1.0, 0.993, 0.906, 0.144]
    ]
  }
};

export const DC_IR_COLORMAPS: readonly DcIrColormapId[] = [
  "ansys_rainbow",
  "turbo",
  "inferno",
  "viridis"
];

function evalStops(stops: Array<[number, number, number, number]>, tRaw: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, Number.isFinite(tRaw) ? tRaw : 0));
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const span = b[0] - a[0] || 1;
      const u = (t - a[0]) / span;
      return [
        a[1] + (b[1] - a[1]) * u,
        a[2] + (b[2] - a[2]) * u,
        a[3] + (b[3] - a[3]) * u
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}

const LUT_CACHE: Partial<Record<DcIrColormapId, Float32Array>> = {};
const LUT_U8_CACHE: Partial<Record<DcIrColormapId, Uint8Array>> = {};

export function getColormapLutFloat(id: DcIrColormapId): Float32Array {
  let lut = LUT_CACHE[id];
  if (!lut) {
    lut = new Float32Array(256 * 3);
    const stops = COLORMAP_DEFS[id].stops;
    for (let i = 0; i < 256; i++) {
      const [r, g, b] = evalStops(stops, i / 255);
      lut[i * 3] = r;
      lut[i * 3 + 1] = g;
      lut[i * 3 + 2] = b;
    }
    LUT_CACHE[id] = lut;
  }
  return lut;
}

export function getColormapLutU8(id: DcIrColormapId): Uint8Array {
  let lut = LUT_U8_CACHE[id];
  if (!lut) {
    const f = getColormapLutFloat(id);
    lut = new Uint8Array(256 * 3);
    for (let i = 0; i < 256 * 3; i++) {
      lut[i] = Math.round(Math.max(0, Math.min(255, f[i] * 255)));
    }
    LUT_U8_CACHE[id] = lut;
  }
  return lut;
}

export function sampleColormapRgbFloat(
  id: DcIrColormapId,
  tRaw: number,
  invert = false
): [number, number, number] {
  const t = Math.max(0, Math.min(1, Number.isFinite(tRaw) ? tRaw : 0));
  const idx = Math.round((invert ? 1 - t : t) * 255);
  const lut = getColormapLutFloat(id);
  return [lut[idx * 3], lut[idx * 3 + 1], lut[idx * 3 + 2]];
}

export function buildColormapCssGradient(id: DcIrColormapId, vertical = true, invert = false): string {
  const stops = COLORMAP_DEFS[id].stops;
  const parts = stops.map(([t, r, g, b]) => {
    const pos = invert ? (1 - t) * 100 : t * 100;
    return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}) ${pos.toFixed(1)}%`;
  });
  if (invert) parts.reverse();
  const dir = vertical ? "to top" : "to right";
  return `linear-gradient(${dir}, ${parts.join(", ")})`;
}

export function decodeBase64ToUint8(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function decodeBase64ToFloat32(b64: string): Float32Array {
  const bytes = decodeBase64ToUint8(b64);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

export interface DecodedLayerField {
  layerIndex: number;
  layerName: string;
  zMm: number;
  thicknessMm: number;
  activeCells: number;
  mask: Uint8Array;
  voltage: Float32Array;
  dropMv: Float32Array;
  jMag: Float32Array;
  jx: Float32Array;
  jy: Float32Array;
  tempRise: Float32Array;
  meshXy: Float32Array;
  wallSeg: Float32Array;
  pinRects: Float32Array;
  vectorShapes: DcIrPolygon[];
  vectorTraces: DcIrTrace[];
  paddedActive: Uint8Array;
  paddedVoltage: Float32Array;
  paddedDropMv: Float32Array;
  paddedJMag: Float32Array;
  paddedTempRise: Float32Array;
}

/**
 * Bilinearly sample a padded `nx * ny` scalar field at exact board coordinates `(xMm, yMm)`.
 * Matches GPU `gl.LINEAR` texel-center addressing (`u = (x - originX) / (nx * pitch)`).
 */
export function sampleFieldBilinear(
  arr: Float32Array,
  nx: number,
  ny: number,
  originXMm: number,
  originYMm: number,
  pitchMm: number,
  xMm: number,
  yMm: number,
  fallback: number
): number {
  if (arr.length < nx * ny || nx === 0 || ny === 0) return fallback;
  const fx = (xMm - originXMm) / pitchMm - 0.5;
  const fy = (yMm - originYMm) / pitchMm - 0.5;
  const x0 = Math.max(0, Math.min(nx - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(ny - 1, Math.floor(fy)));
  const x1 = Math.min(nx - 1, x0 + 1);
  const y1 = Math.min(ny - 1, y0 + 1);
  const tx = Math.max(0, Math.min(1, fx - x0));
  const ty = Math.max(0, Math.min(1, fy - y0));

  const v00 = arr[y0 * nx + x0];
  const v10 = arr[y0 * nx + x1];
  const v01 = arr[y1 * nx + x0];
  const v11 = arr[y1 * nx + x1];
  const a00 = Number.isFinite(v00) ? v00 : fallback;
  const a10 = Number.isFinite(v10) ? v10 : a00;
  const a01 = Number.isFinite(v01) ? v01 : a00;
  const a11 = Number.isFinite(v11) ? v11 : a00;
  const top = a00 + (a10 - a00) * tx;
  const bot = a01 + (a11 - a01) * tx;
  return top + (bot - top) * ty;
}
