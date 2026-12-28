import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { SHADCN_CONTROL_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  DcIrHotspot,
  DcIrSolveResult,
  DcIrSolverOptions,
  DcIrTerminalResult,
  DcIrViaResult
} from "@/features/boomflow/generated";
import type { DcIrScaleMode } from "@/features/boomflow/stores/dc-ir-store";
import { cn } from "@/lib/utils";

import {
  buildColormapCssGradient,
  getColormapLutU8,
  sampleColormapRgbFloat,
  sampleFieldBilinear,
  type DcIrColormapId,
  type DcIrFieldMode,
  type DecodedLayerField
} from "./dc-ir-colormaps";

interface DcIrViewport3dProps {
  result: DcIrSolveResult;
  decodedLayers: DecodedLayerField[];
  fieldMode: DcIrFieldMode;
  scaleMode: DcIrScaleMode;
  solverOptions: DcIrSolverOptions;
  colormap: DcIrColormapId;
  explodeFactor: number;
  reliefScale: number;
  showStreamlines: boolean;
  showVias: boolean;
  showSubstrate: boolean;
  visibleLayers: Record<number, boolean>;
  selectedViaId: string | null;
  selectedHotspotId: string | null;
  onSelectVia: (via: DcIrViaResult) => void;
  onFocusPoint: (xMm: number, yMm: number, layerName: string) => void;
}

export interface DcIrProbeReading {
  kind: "copper" | "via";
  layerName: string;
  xMm: number;
  yMm: number;
  voltageV: number;
  dropMv: number;
  jMag: number;
  tempRiseC: number;
  via?: DcIrViaResult;
}

// =============================================================================
// WebGL Shaders (True-Vector CAD Copper + GPU Bilinear Field Shading + Vias)
// =============================================================================

const COPPER_VERT = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec2 aUv;
attribute float aRelief;

uniform mat4 uMvp;
uniform mat4 uModel;
uniform float uMidZ;
uniform float uExplode;
uniform float uReliefScale;
uniform float uLayerZ;

varying vec3 vNormal;
varying vec2 vUv;
varying vec3 vWorldPos;
varying float vIsWall;

void main() {
  vec3 pos = aPos;
  // Invert Z so Layer 0 (TOP, smallest zMm) renders at the TOP (+Z) visually
  float zRaw = -(pos.z - uMidZ);
  float layerOffset = -(uLayerZ - uMidZ) * (uExplode - 1.0);
  pos.z = zRaw + layerOffset + aRelief * uReliefScale;

  vec4 wp = uModel * vec4(pos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = mat3(uModel) * vec3(aNormal.x, aNormal.y, -aNormal.z);
  vUv = aUv;
  vIsWall = 1.0 - abs(aNormal.z);
  gl_Position = uMvp * vec4(pos, 1.0);
}
`;

const COPPER_FRAG = `
precision mediump float;

varying vec3 vNormal;
varying vec2 vUv;
varying vec3 vWorldPos;
varying float vIsWall;

uniform vec3 uEyePos;
uniform sampler2D uFieldTex;
uniform sampler2D uColormapTex;
uniform float uInvertColormap;

void main() {
  vec2 uv = clamp(vUv, vec2(0.0005), vec2(0.9995));
  vec4 fSample = texture2D(uFieldTex, uv);
  float t = mix(fSample.r, 1.0 - fSample.r, uInvertColormap);
  vec3 mapCol = texture2D(uColormapTex, vec2(clamp(t, 0.0, 1.0), 0.5)).rgb;

  // Disconnected copper islands (paddedActive == 0) render in crisp muted steel grey
  float activeMix = smoothstep(0.35, 0.65, fSample.g);
  vec3 baseCol = mix(vec3(0.36, 0.41, 0.48), mapCol, activeMix);

  // Subtle machined-copper edge contrast on vertical outer & antipad walls
  baseCol *= mix(1.0, 0.84, vIsWall);

  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) {
    n = -n;
  }
  vec3 l1 = normalize(vec3(0.48, -0.52, 0.76));
  vec3 l2 = normalize(vec3(-0.62, 0.44, 0.42));
  vec3 v = normalize(uEyePos - vWorldPos);

  float d1 = max(dot(n, l1), 0.0);
  float d2 = max(dot(n, l2), 0.0);
  float hemi = 0.5 + 0.5 * n.z;
  vec3 h1 = normalize(l1 + v);
  float spec = pow(max(dot(n, h1), 0.0), 40.0) * mix(0.22, 0.34, vIsWall);

  float lit = 0.58 + 0.10 * hemi + 0.30 * d1 + 0.14 * d2;
  vec3 col = clamp(baseCol * lit + vec3(spec), 0.0, 1.0);
  gl_FragColor = vec4(col, 1.0);
}
`;

const MESH_VERT = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec3 aColor;
attribute float aLayerZ;
attribute float aRelief;
attribute float aAlpha;

uniform mat4 uMvp;
uniform mat4 uModel;
uniform float uMidZ;
uniform float uExplode;
uniform float uReliefScale;

varying vec3 vNormal;
varying vec3 vColor;
varying vec3 vWorldPos;
varying float vAlpha;

void main() {
  vec3 pos = aPos;
  // Invert Z so Layer 0 (TOP, smallest zMm) renders at the TOP (+Z) visually
  float zRaw = -(pos.z - uMidZ);
  float layerOffset = -(aLayerZ - uMidZ) * (uExplode - 1.0);
  pos.z = zRaw + layerOffset + aRelief * uReliefScale;

  vec4 wp = uModel * vec4(pos, 1.0);
  vWorldPos = wp.xyz;
  vNormal = mat3(uModel) * vec3(aNormal.x, aNormal.y, -aNormal.z);
  vColor = aColor;
  vAlpha = aAlpha;
  gl_Position = uMvp * vec4(pos, 1.0);
}
`;

const MESH_FRAG = `
precision mediump float;

varying vec3 vNormal;
varying vec3 vColor;
varying vec3 vWorldPos;
varying float vAlpha;

uniform vec3 uEyePos;

void main() {
  vec3 n = normalize(vNormal);
  if (!gl_FrontFacing) {
    n = -n;
  }
  vec3 l1 = normalize(vec3(0.48, -0.52, 0.76));
  vec3 l2 = normalize(vec3(-0.62, 0.44, 0.42));
  vec3 v = normalize(uEyePos - vWorldPos);

  float d1 = max(dot(n, l1), 0.0);
  float d2 = max(dot(n, l2), 0.0);
  float hemi = 0.5 + 0.5 * n.z;
  vec3 h1 = normalize(l1 + v);
  float spec = pow(max(dot(n, h1), 0.0), 36.0) * 0.24;

  // Keep scientific colormap vibrant while preserving 3D depth perception
  float lit = 0.58 + 0.10 * hemi + 0.30 * d1 + 0.14 * d2;
  vec3 col = clamp(vColor * lit + vec3(spec), 0.0, 1.0);
  gl_FragColor = vec4(col, vAlpha);
}
`;

const LINE_VERT = `
attribute vec3 aPos;
attribute vec4 aColor;
attribute float aLayerZ;

uniform mat4 uMvp;
uniform float uMidZ;
uniform float uExplode;

varying vec4 vColor;

void main() {
  vec3 pos = aPos;
  float zRaw = -(pos.z - uMidZ);
  float layerOffset = -(aLayerZ - uMidZ) * (uExplode - 1.0);
  pos.z = zRaw + layerOffset;
  vColor = aColor;
  gl_Position = uMvp * vec4(pos, 1.0);
}
`;

const LINE_FRAG = `
precision mediump float;
varying vec4 vColor;
void main() {
  gl_FragColor = vColor;
}
`;

const PARTICLE_VERT = `
attribute vec3 aPos;
attribute vec4 aColor;
attribute float aLayerZ;
attribute float aSize;

uniform mat4 uMvp;
uniform float uMidZ;
uniform float uExplode;

varying vec4 vColor;

void main() {
  vec3 pos = aPos;
  float zRaw = -(pos.z - uMidZ);
  float layerOffset = -(aLayerZ - uMidZ) * (uExplode - 1.0);
  pos.z = zRaw + layerOffset;
  vColor = aColor;
  gl_Position = uMvp * vec4(pos, 1.0);
  gl_PointSize = aSize;
}
`;

const PARTICLE_FRAG = `
precision mediump float;
varying vec4 vColor;
void main() {
  vec2 c = gl_PointCoord - vec2(0.5);
  float r = length(c);
  if (r > 0.5) discard;
  float glow = smoothstep(0.5, 0.08, r);
  gl_FragColor = vec4(vColor.rgb, vColor.a * glow);
}
`;

// =============================================================================
// Minimal Float32 Matrix Math (Zero External Dependencies)
// =============================================================================

type Mat4 = Float32Array;

function mat4Identity(): Mat4 {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4];
    const b1 = b[col * 4 + 1];
    const b2 = b[col * 4 + 2];
    const b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function mat4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number]
): Mat4 {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx;
  m[1] = yx;
  m[2] = zx;
  m[4] = xy;
  m[5] = yy;
  m[6] = zy;
  m[8] = xz;
  m[9] = yz;
  m[10] = zz;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

function projectPoint(
  mvp: Mat4,
  x: number,
  y: number,
  z: number,
  width: number,
  height: number
): { sx: number; sy: number; ndcZ: number; visible: boolean } {
  const cx = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
  const cy = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
  const cz = mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14];
  const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
  if (cw <= 0.0001) {
    return { sx: -9999, sy: -9999, ndcZ: 2, visible: false };
  }
  const nx = cx / cw;
  const ny = cy / cw;
  const nz = cz / cw;
  return {
    sx: (nx * 0.5 + 0.5) * width,
    sy: (0.5 - ny * 0.5) * height,
    ndcZ: nz,
    visible: nx >= -1.15 && nx <= 1.15 && ny >= -1.15 && ny <= 1.15 && nz >= -1 && nz <= 1
  };
}

function compileProgram(
  gl: WebGLRenderingContext,
  vsSrc: string,
  fsSrc: string
): WebGLProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vs || !fs) return null;
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

// =============================================================================
// Field Range & 3D Geometry Builder
// =============================================================================

export interface FieldRange {
  min: number;
  max: number;
  unit: string;
  invertColormap: boolean;
  /** Engineering limit anchored at 75% of the colorbar in smart scale mode (linear below, log headroom above). */
  smartLimit?: number;
  /** Reference nominal voltage for `voltage_v` smart scale (severity measured by nominal - V). */
  smartRefNominal?: number;
  /** Upper drop bound (V) for `voltage_v` smart scale. */
  smartMaxDropV?: number;
}

const SMART_LIMIT_POS = 0.75;

/**
 * Map a raw physical field value into normalized `[0, 1]` texture scalar space.
 * In smart mode (`smartLimit` set):
 *   - `[0, limit]` maps linearly to `[0, 0.75]` (blue -> cyan -> green -> amber) so small currents look cool blue.
 *   - `[limit, max(peak, 2.5*limit)]` maps logarithmically to `[0.75, 1.0]` (amber -> orange -> crimson)
 *     so heavy currents NEVER clip into a flat red blob and still show full hotspot gradation.
 */
export function mapFieldValueToNorm(val: number, range: FieldRange): number {
  const safeVal = Number.isFinite(val) ? val : range.min;
  if (range.smartLimit && range.smartLimit > 0) {
    if (range.smartRefNominal !== undefined && range.smartMaxDropV !== undefined) {
      // voltage_v: invertColormap=true, so texture R = 1 - severity
      const drop = Math.max(0, range.smartRefNominal - safeVal);
      const sev =
        drop <= range.smartLimit
          ? SMART_LIMIT_POS * (drop / range.smartLimit)
          : SMART_LIMIT_POS +
            (1 - SMART_LIMIT_POS) *
              Math.min(
                1,
                Math.log(drop / range.smartLimit) /
                  Math.log(Math.max(range.smartMaxDropV / range.smartLimit, 1.01))
              );
      return Math.max(0, Math.min(1, 1 - sev));
    }
    const v = Math.max(0, safeVal);
    if (v <= range.smartLimit) {
      return Math.max(0, Math.min(SMART_LIMIT_POS, SMART_LIMIT_POS * (v / range.smartLimit)));
    }
    const ratio = Math.max(range.max / range.smartLimit, 1.01);
    const t = SMART_LIMIT_POS + (1 - SMART_LIMIT_POS) * Math.min(1, Math.log(v / range.smartLimit) / Math.log(ratio));
    return Math.max(0, Math.min(1, t));
  }
  const invSpan = 1 / Math.max(range.max - range.min, 1e-6);
  return Math.max(0, Math.min(1, (safeVal - range.min) * invSpan));
}

/**
 * Evaluate the physical value at colorbar vertical position `fracFromBottom` in `[0, 1]`
 * (exact inverse of `mapFieldValueToNorm` so colorbar ticks align pixel-for-pixel).
 */
export function evalRangeTickValue(fracFromBottom: number, range: FieldRange): number {
  const f = Math.max(0, Math.min(1, fracFromBottom));
  if (range.smartLimit && range.smartLimit > 0) {
    if (range.smartRefNominal !== undefined && range.smartMaxDropV !== undefined) {
      // For voltage_v (invertColormap=true): top (f=1) = nominalV (severity=0), bottom (f=0) = maxDrop (severity=1)
      const sev = 1 - f;
      const drop =
        sev <= SMART_LIMIT_POS
          ? range.smartLimit * (sev / SMART_LIMIT_POS)
          : range.smartLimit *
            Math.pow(
              Math.max(range.smartMaxDropV / range.smartLimit, 1.01),
              (sev - SMART_LIMIT_POS) / (1 - SMART_LIMIT_POS)
            );
      return range.smartRefNominal - drop;
    }
    if (f <= SMART_LIMIT_POS) {
      return range.smartLimit * (f / SMART_LIMIT_POS);
    }
    const ratio = Math.max(range.max / range.smartLimit, 1.01);
    return range.smartLimit * Math.pow(ratio, (f - SMART_LIMIT_POS) / (1 - SMART_LIMIT_POS));
  }
  return range.min + (range.max - range.min) * f;
}

export function getFieldRange(
  result: DcIrSolveResult,
  fieldMode: DcIrFieldMode,
  scaleMode: DcIrScaleMode = "limit",
  solverOptions?: DcIrSolverOptions
): FieldRange {
  const dropPctLim = Math.max(0.5, solverOptions?.maxDropPctLimit ?? 3.0);
  const jLim = Math.max(1.0, solverOptions?.maxJAPerMm2Limit ?? 35.0);
  const tempLim = Math.max(5.0, solverOptions?.viaTempRiseLimitC ?? 20.0);

  switch (fieldMode) {
    case "voltage_v": {
      if (scaleMode === "limit") {
        const nom = result.summary.nominalVoltageV;
        const dropLimV = Math.max(nom * (dropPctLim / 100), 0.005);
        const actualDropV = Math.max(0, nom - result.summary.minVoltageV);
        const maxDropV = Math.max(actualDropV, dropLimV * 2.5);
        return {
          min: nom - maxDropV,
          max: nom,
          unit: "V",
          invertColormap: true,
          smartLimit: dropLimV,
          smartRefNominal: nom,
          smartMaxDropV: maxDropV
        };
      }
      const span = Math.max(result.summary.maxVoltageV - result.summary.minVoltageV, 0.001);
      return {
        min: result.summary.minVoltageV,
        max: result.summary.minVoltageV + span,
        unit: "V",
        invertColormap: true
      };
    }
    case "j_mag":
      if (scaleMode === "limit") {
        const peak = result.summary.maxJAPerMm2;
        return {
          min: 0,
          max: Math.max(peak, jLim * 2.5),
          unit: "A/mm²",
          invertColormap: false,
          smartLimit: jLim
        };
      }
      return {
        min: 0,
        max: Math.max(result.summary.maxJAPerMm2, 1.0),
        unit: "A/mm²",
        invertColormap: false
      };
    case "temp_rise":
      if (scaleMode === "limit") {
        const peak = result.summary.maxTempRiseC;
        return {
          min: 0,
          max: Math.max(peak, tempLim * 2.5),
          unit: "°C",
          invertColormap: false,
          smartLimit: tempLim
        };
      }
      return {
        min: 0,
        max: Math.max(result.summary.maxTempRiseC, 1.0),
        unit: "°C",
        invertColormap: false
      };
    case "drop_mv":
    default: {
      if (scaleMode === "limit") {
        const dropLimMv = Math.max(result.summary.nominalVoltageV * (dropPctLim / 100) * 1000, 1.0);
        const peak = result.summary.maxIrDropMv;
        return {
          min: 0,
          max: Math.max(peak, dropLimMv * 2.5),
          unit: "mV",
          invertColormap: false,
          smartLimit: dropLimMv
        };
      }
      return {
        min: 0,
        max: Math.max(result.summary.maxIrDropMv, 0.5),
        unit: "mV",
        invertColormap: false
      };
    }
  }
}

function readFieldValue(layer: DecodedLayerField, idx: number, fieldMode: DcIrFieldMode): number {
  switch (fieldMode) {
    case "voltage_v":
      return layer.voltage[idx];
    case "j_mag":
      return layer.jMag[idx];
    case "temp_rise":
      return layer.tempRise[idx];
    case "drop_mv":
    default:
      return layer.dropMv[idx];
  }
}

function getPaddedFieldArray(layer: DecodedLayerField, fieldMode: DcIrFieldMode): Float32Array {
  switch (fieldMode) {
    case "voltage_v":
      return layer.paddedVoltage;
    case "j_mag":
      return layer.paddedJMag;
    case "temp_rise":
      return layer.paddedTempRise;
    case "drop_mv":
    default:
      return layer.paddedDropMv;
  }
}

interface CopperLayerGpuData {
  layerIndex: number;
  layerZ: number;
  // Interleaved per vertex (9 floats): pos(3), normal(3), uv(2), relief(1)
  verts: Float32Array;
  vertCount: number;
  texWidth: number;
  texHeight: number;
  // RGBA bytes: R = normalized padded scalar field [0..255], G = paddedActive [0|255]
  texRgba: Uint8Array;
}

interface MeshBuffersData {
  // Interleaved per vertex (12 floats): pos(3), normal(3), color(3), layerZ(1), relief(1), alpha(1)
  solidVerts: Float32Array;
  solidCount: number;
  // Line verts (8 floats): pos(3), color(4), layerZ(1)
  lineVerts: Float32Array;
  lineCount: number;
}

function buildCopperVectorLayers(
  result: DcIrSolveResult,
  decodedLayers: DecodedLayerField[],
  fieldMode: DcIrFieldMode,
  scaleMode: DcIrScaleMode,
  solverOptions: DcIrSolverOptions,
  visibleLayers: Record<number, boolean>,
  cx: number,
  cy: number
): CopperLayerGpuData[] {
  const { nx, ny, originXMm, originYMm, pitchMm } = result;
  const gridW = Math.max(nx * pitchMm, 1e-6);
  const gridH = Math.max(ny * pitchMm, 1e-6);
  const range = getFieldRange(result, fieldMode, scaleMode, solverOptions);
  // Exact 1:1 physical copper foil thickness from Allegro Cross-Section / Stackup Manager
  const visHalfThk = (thkMm: number) => Math.max(thkMm * 0.5, 0.004);

  const out: CopperLayerGpuData[] = [];

  for (const layer of decodedLayers) {
    if (visibleLayers[layer.layerIndex] === false) continue;
    if (layer.meshXy.length < 6) continue;

    const paddedArr = getPaddedFieldArray(layer, fieldMode);
    const nGrid = nx * ny;
    const texRgba = new Uint8Array(nGrid * 4);
    for (let i = 0; i < nGrid; i++) {
      const tNorm = mapFieldValueToNorm(paddedArr[i], range);
      const off = i * 4;
      texRgba[off] = Math.round(tNorm * 255);
      texRgba[off + 1] = layer.paddedActive[i] === 1 ? 255 : 0;
      texRgba[off + 2] = 0;
      texRgba[off + 3] = 255;
    }

    const triCount = Math.floor(layer.meshXy.length / 6);
    const wallCount = Math.floor(layer.wallSeg.length / 6);
    const vertCount = triCount * 6 + wallCount * 6;
    const verts = new Float32Array(vertCount * 9);

    const ht = visHalfThk(layer.thicknessMm);
    const zTop = layer.zMm - ht;
    const zBot = layer.zMm + ht;
    // Proportionally tuck vertical walls inside top/bottom planes so internal overlapping pad walls
    // hidden inside copper pours never Z-fight with the top/bottom copper face at any copper weight.
    const wallInset = Math.min(0.001, ht * 0.08);
    const zWallTop = zTop + wallInset;
    const zWallBot = zBot - wallInset;

    const evalRelief = (xMm: number, yMm: number): number => {
      const val = sampleFieldBilinear(
        paddedArr,
        nx,
        ny,
        originXMm,
        originYMm,
        pitchMm,
        xMm,
        yMm,
        range.min
      );
      const t = mapFieldValueToNorm(val, range);
      return range.invertColormap ? 1 - t : t;
    };

    let ptr = 0;
    const writeVert = (
      px: number,
      py: number,
      pz: number,
      nxv: number,
      nyv: number,
      nzv: number,
      u: number,
      v: number,
      rel: number
    ) => {
      verts[ptr++] = px;
      verts[ptr++] = py;
      verts[ptr++] = pz;
      verts[ptr++] = nxv;
      verts[ptr++] = nyv;
      verts[ptr++] = nzv;
      verts[ptr++] = u;
      verts[ptr++] = v;
      verts[ptr++] = rel;
    };

    // Exact CAD copper top & bottom faces
    const mxy = layer.meshXy;
    for (let i = 0; i < triCount; i++) {
      const base = i * 6;
      const x0 = mxy[base];
      const y0 = mxy[base + 1];
      const x1 = mxy[base + 2];
      const y1 = mxy[base + 3];
      const x2 = mxy[base + 4];
      const y2 = mxy[base + 5];

      const u0 = (x0 - originXMm) / gridW;
      const v0 = (y0 - originYMm) / gridH;
      const u1 = (x1 - originXMm) / gridW;
      const v1 = (y1 - originYMm) / gridH;
      const u2 = (x2 - originXMm) / gridW;
      const v2 = (y2 - originYMm) / gridH;

      const r0 = evalRelief(x0, y0);
      const r1 = evalRelief(x1, y1);
      const r2 = evalRelief(x2, y2);

      const cx0 = x0 - cx;
      const cy0 = y0 - cy;
      const cx1 = x1 - cx;
      const cy1 = y1 - cy;
      const cx2 = x2 - cx;
      const cy2 = y2 - cy;

      // Top face (CCW, normal -Z in raw coords -> +Z after flip)
      writeVert(cx0, cy0, zTop, 0, 0, -1, u0, v0, r0);
      writeVert(cx1, cy1, zTop, 0, 0, -1, u1, v1, r1);
      writeVert(cx2, cy2, zTop, 0, 0, -1, u2, v2, r2);

      // Bottom face (CW from top -> CCW from below, normal +Z -> -Z after flip)
      writeVert(cx0, cy0, zBot, 0, 0, 1, u0, v0, r0);
      writeVert(cx2, cy2, zBot, 0, 0, 1, u2, v2, r2);
      writeVert(cx1, cy1, zBot, 0, 0, 1, u1, v1, r1);
    }

    // Smooth extruded CAD copper walls along outer perimeters & circular antipad cavities
    const ws = layer.wallSeg;
    for (let i = 0; i < wallCount; i++) {
      const base = i * 6;
      const ax = ws[base];
      const ay = ws[base + 1];
      const bx = ws[base + 2];
      const by = ws[base + 3];
      const wnx = ws[base + 4];
      const wny = ws[base + 5];

      const ua = (ax - originXMm) / gridW;
      const va = (ay - originYMm) / gridH;
      const ub = (bx - originXMm) / gridW;
      const vb = (by - originYMm) / gridH;

      const ra = evalRelief(ax, ay);
      const rb = evalRelief(bx, by);

      const cax = ax - cx;
      const cay = ay - cy;
      const cbx = bx - cx;
      const cby = by - cy;

      // Quad (aTop, aBot, bBot) & (aTop, bBot, bTop) — outward-facing CCW in world space
      writeVert(cax, cay, zWallTop, wnx, wny, 0, ua, va, ra);
      writeVert(cax, cay, zWallBot, wnx, wny, 0, ua, va, ra);
      writeVert(cbx, cby, zWallBot, wnx, wny, 0, ub, vb, rb);

      writeVert(cax, cay, zWallTop, wnx, wny, 0, ua, va, ra);
      writeVert(cbx, cby, zWallBot, wnx, wny, 0, ub, vb, rb);
      writeVert(cbx, cby, zWallTop, wnx, wny, 0, ub, vb, rb);
    }

    out.push({
      layerIndex: layer.layerIndex,
      layerZ: layer.zMm,
      verts,
      vertCount,
      texWidth: nx,
      texHeight: ny,
      texRgba
    });
  }

  return out;
}

function build3dSceneBuffers(
  result: DcIrSolveResult,
  decodedLayers: DecodedLayerField[],
  fieldMode: DcIrFieldMode,
  scaleMode: DcIrScaleMode,
  solverOptions: DcIrSolverOptions,
  colormap: DcIrColormapId,
  visibleLayers: Record<number, boolean>,
  showVias: boolean,
  showSubstrate: boolean,
  selectedViaId: string | null,
  cx: number,
  cy: number
): MeshBuffersData {
  const { nx, ny, originXMm, originYMm, pitchMm } = result;
  const range = getFieldRange(result, fieldMode, scaleMode, solverOptions);
  const invSpan = 1 / Math.max(range.max - range.min, 1e-6);

  const solid: number[] = [];
  const pushTri = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    n: [number, number, number],
    c0: [number, number, number],
    c1: [number, number, number],
    c2: [number, number, number],
    lz0: number,
    lz1: number,
    lz2: number,
    r0: number,
    r1: number,
    r2: number,
    alpha: number
  ) => {
    solid.push(
      p0[0], p0[1], p0[2], n[0], n[1], n[2], c0[0], c0[1], c0[2], lz0, r0, alpha,
      p1[0], p1[1], p1[2], n[0], n[1], n[2], c1[0], c1[1], c1[2], lz1, r1, alpha,
      p2[0], p2[1], p2[2], n[0], n[1], n[2], c2[0], c2[1], c2[2], lz2, r2, alpha
    );
  };

  // Exact 1:1 physical copper foil thickness from Allegro Cross-Section / Stackup Manager
  const visHalfThk = (thkMm: number) => Math.max(thkMm * 0.5, 0.004);

  // 1. Legacy FVM-grid fallback ONLY for layers without vector meshXy
  for (const layer of decodedLayers) {
    if (visibleLayers[layer.layerIndex] === false) continue;
    if (layer.activeCells === 0 || layer.meshXy.length >= 6) continue;

    // Precompute smooth corner scalar values on (nx+1) x (ny+1) grid for silky Ansys gradients
    const cNx = nx + 1;
    const cornerSum = new Float32Array(cNx * (ny + 1));
    const cornerCnt = new Uint8Array(cNx * (ny + 1));

    for (let iy = 0; iy < ny; iy++) {
      const row = iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        const idx = row + ix;
        if (layer.mask[idx] !== 1) continue;
        const val = readFieldValue(layer, idx, fieldMode);
        if (!Number.isFinite(val)) continue;
        const t = Math.max(0, Math.min(1, (val - range.min) * invSpan));
        const corners = [
          iy * cNx + ix,
          iy * cNx + ix + 1,
          (iy + 1) * cNx + ix,
          (iy + 1) * cNx + ix + 1
        ];
        for (const ci of corners) {
          cornerSum[ci] += t;
          cornerCnt[ci] += 1;
        }
      }
    }

    const sampleCorner = (gx: number, gy: number, fallbackT: number): number => {
      const ci = gy * cNx + gx;
      return cornerCnt[ci] > 0 ? cornerSum[ci] / cornerCnt[ci] : fallbackT;
    };

    const ht = visHalfThk(layer.thicknessMm);
    const zTop = layer.zMm - ht; // smaller zMm is visually TOP (+Z after flip)
    const zBot = layer.zMm + ht;
    const lz = layer.zMm;

    for (let iy = 0; iy < ny; iy++) {
      const row = iy * nx;
      const y0 = originYMm + iy * pitchMm - cy;
      const y1 = y0 + pitchMm;
      for (let ix = 0; ix < nx; ix++) {
        const idx = row + ix;
        const m = layer.mask[idx];
        if (m === 0) continue;

        const x0 = originXMm + ix * pitchMm - cx;
        const x1 = x0 + pitchMm;

        let t00 = 0;
        let t10 = 0;
        let t11 = 0;
        let t01 = 0;
        let c00: [number, number, number];
        let c10: [number, number, number];
        let c11: [number, number, number];
        let c01: [number, number, number];

        if (m === 1) {
          const val = readFieldValue(layer, idx, fieldMode);
          const tc = Math.max(0, Math.min(1, ((Number.isFinite(val) ? val : range.min) - range.min) * invSpan));
          t00 = sampleCorner(ix, iy, tc);
          t10 = sampleCorner(ix + 1, iy, tc);
          t11 = sampleCorner(ix + 1, iy + 1, tc);
          t01 = sampleCorner(ix, iy + 1, tc);
          c00 = sampleColormapRgbFloat(colormap, t00, range.invertColormap);
          c10 = sampleColormapRgbFloat(colormap, t10, range.invertColormap);
          c11 = sampleColormapRgbFloat(colormap, t11, range.invertColormap);
          c01 = sampleColormapRgbFloat(colormap, t01, range.invertColormap);
        } else {
          // Disconnected copper island: muted steel grey
          c00 = [0.38, 0.42, 0.48];
          c10 = c00;
          c11 = c00;
          c01 = c00;
        }

        const r00 = range.invertColormap ? 1 - t00 : t00;
        const r10 = range.invertColormap ? 1 - t10 : t10;
        const r11 = range.invertColormap ? 1 - t11 : t11;
        const r01 = range.invertColormap ? 1 - t01 : t01;

        // Top face (normal pointing -z in raw coordinates -> +z after flip)
        const nTop: [number, number, number] = [0, 0, -1];
        pushTri([x0, y0, zTop], [x1, y0, zTop], [x1, y1, zTop], nTop, c00, c10, c11, lz, lz, lz, r00, r10, r11, 1.0);
        pushTri([x0, y0, zTop], [x1, y1, zTop], [x0, y1, zTop], nTop, c00, c11, c01, lz, lz, lz, r00, r11, r01, 1.0);

        // Bottom face
        const nBot: [number, number, number] = [0, 0, 1];
        pushTri([x0, y0, zBot], [x1, y1, zBot], [x1, y0, zBot], nBot, c00, c11, c10, lz, lz, lz, r00, r11, r10, 1.0);
        pushTri([x0, y0, zBot], [x0, y1, zBot], [x1, y1, zBot], nBot, c00, c01, c11, lz, lz, lz, r00, r01, r11, 1.0);

        // Extruded vertical side skirts only on copper perimeter / hole edges
        const isEmpty = (tx: number, ty: number) =>
          tx < 0 || tx >= nx || ty < 0 || ty >= ny || layer.mask[ty * nx + tx] === 0;

        if (isEmpty(ix, iy - 1)) {
          const nS: [number, number, number] = [0, -1, 0];
          pushTri([x0, y0, zTop], [x0, y0, zBot], [x1, y0, zBot], nS, c00, c00, c10, lz, lz, lz, r00, r00, r10, 1.0);
          pushTri([x0, y0, zTop], [x1, y0, zBot], [x1, y0, zTop], nS, c00, c10, c10, lz, lz, lz, r00, r10, r10, 1.0);
        }
        if (isEmpty(ix, iy + 1)) {
          const nN: [number, number, number] = [0, 1, 0];
          pushTri([x1, y1, zTop], [x1, y1, zBot], [x0, y1, zBot], nN, c11, c11, c01, lz, lz, lz, r11, r11, r01, 1.0);
          pushTri([x1, y1, zTop], [x0, y1, zBot], [x0, y1, zTop], nN, c11, c01, c01, lz, lz, lz, r11, r01, r01, 1.0);
        }
        if (isEmpty(ix - 1, iy)) {
          const nW: [number, number, number] = [-1, 0, 0];
          pushTri([x0, y1, zTop], [x0, y1, zBot], [x0, y0, zBot], nW, c01, c01, c00, lz, lz, lz, r01, r01, r00, 1.0);
          pushTri([x0, y1, zTop], [x0, y0, zBot], [x0, y0, zTop], nW, c01, c00, c00, lz, lz, lz, r01, r00, r00, 1.0);
        }
        if (isEmpty(ix + 1, iy)) {
          const nE: [number, number, number] = [1, 0, 0];
          pushTri([x1, y0, zTop], [x1, y0, zBot], [x1, y1, zBot], nE, c10, c10, c11, lz, lz, lz, r10, r10, r11, 1.0);
          pushTri([x1, y0, zTop], [x1, y1, zBot], [x1, y1, zTop], nE, c10, c11, c11, lz, lz, lz, r10, r11, r11, 1.0);
        }
      }
    }
  }

  // 2. Build 3D Glowing Via Current Barrels using EXACT inner drill diameter (drillMm)
  //    (Real copper pad annulus is rendered on each copper layer by true-vector meshXy!)
  if (showVias) {
    const segs = 20;
    const boreCol: [number, number, number] = [0.04, 0.06, 0.10];
    for (const v of result.vias) {
      const vx = v.xMm - cx;
      const vy = v.yMm - cy;
      const isSelected = v.id === selectedViaId;
      const drillR = Math.max(v.drillMm * 0.5, 0.025) * (isSelected ? 1.12 : 1.0);
      const boreR = drillR * 0.62;

      // Color by IPC-2152 utilization (blue/cyan -> green -> orange -> bright crimson)
      const utilT = Math.max(0, Math.min(1, v.utilizationPct / 115.0));
      let col: [number, number, number] = sampleColormapRgbFloat("ansys_rainbow", utilT, false);
      if (isSelected) {
        col = [1.0, 1.0, 1.0];
      } else if (v.status === "fail") {
        col = [1.0, 0.16, 0.18];
      }

      const zS = v.zStartMm;
      const zE = v.zEndMm;
      const startHt = visHalfThk(result.layers[v.startLayer]?.thicknessMm ?? 0.035);
      const endHt = visHalfThk(result.layers[v.endLayer]?.thicknessMm ?? 0.035);
      // Barrel spans cleanly through top & bottom annular copper pads with subtle 6 um lip
      const zTopCap = zS - startHt - 0.006;
      const zBotCap = zE + endHt + 0.006;

      for (let k = 0; k < segs; k++) {
        const a0 = (k / segs) * Math.PI * 2;
        const a1 = ((k + 1) / segs) * Math.PI * 2;
        const c0 = Math.cos(a0);
        const s0 = Math.sin(a0);
        const c1 = Math.cos(a1);
        const s1 = Math.sin(a1);
        const x0 = vx + drillR * c0;
        const y0 = vy + drillR * s0;
        const x1 = vx + drillR * c1;
        const y1 = vy + drillR * s1;
        const bx0 = vx + boreR * c0;
        const by0 = vy + boreR * s0;
        const bx1 = vx + boreR * c1;
        const by1 = vy + boreR * s1;
        const nm: [number, number, number] = [Math.cos((a0 + a1) * 0.5), Math.sin((a0 + a1) * 0.5), 0];

        // Exact drill-diameter barrel cylinder spanning zTopCap -> zBotCap (CCW outward winding; tracks GPU uExplode!)
        pushTri([x0, y0, zTopCap], [x1, y1, zBotCap], [x1, y1, zTopCap], nm, col, col, col, zS, zE, zS, 0, 0, 0, 1.0);
        pushTri([x0, y0, zTopCap], [x0, y0, zBotCap], [x1, y1, zBotCap], nm, col, col, col, zS, zE, zE, 0, 0, 0, 1.0);

        // Top & bottom plated barrel rim annulus (outer = drillR, inner = dark drill bore)
        pushTri([x0, y0, zTopCap], [x1, y1, zTopCap], [bx1, by1, zTopCap], [0, 0, -1], col, col, col, zS, zS, zS, 0, 0, 0, 1.0);
        pushTri([x0, y0, zTopCap], [bx1, by1, zTopCap], [bx0, by0, zTopCap], [0, 0, -1], col, col, col, zS, zS, zS, 0, 0, 0, 1.0);
        pushTri([vx, vy, zTopCap], [bx0, by0, zTopCap], [bx1, by1, zTopCap], [0, 0, -1], boreCol, boreCol, boreCol, zS, zS, zS, 0, 0, 0, 1.0);

        pushTri([x0, y0, zBotCap], [bx1, by1, zBotCap], [x1, y1, zBotCap], [0, 0, 1], col, col, col, zE, zE, zE, 0, 0, 0, 1.0);
        pushTri([x0, y0, zBotCap], [bx0, by0, zBotCap], [bx1, by1, zBotCap], [0, 0, 1], col, col, col, zE, zE, zE, 0, 0, 0, 1.0);
        pushTri([vx, vy, zBotCap], [bx1, by1, zBotCap], [bx0, by0, zBotCap], [0, 0, 1], boreCol, boreCol, boreCol, zE, zE, zE, 0, 0, 0, 1.0);
      }
    }
  }

  // 3. Build sleek floating 3D VRM / Sink Terminal Pin Markers (never covers BGA pads underneath!)
  const netSpanMm = Math.max(result.nx * result.pitchMm, result.ny * result.pitchMm, 8);
  const pinRBase = Math.max(0.14, Math.min(0.36, netSpanMm * 0.011));
  for (const term of result.terminals) {
    const layer = result.layers[term.primaryLayer];
    if (!layer) continue;
    const tx = term.centerXMm - cx;
    const ty = term.centerYMm - cy;
    const tz = layer.zMm;
    const ht = visHalfThk(layer.thicknessMm);
    const dir = term.primaryLayer === 0 ? -1 : 1; // float cleanly above TOP or below BOTTOM
    const r = term.role === "vrm" ? pinRBase * 1.12 : pinRBase;
    const h = r * 2.4;
    const col: [number, number, number] =
      term.role === "vrm"
        ? [0.12, 0.94, 0.64]
        : term.status === "fail"
          ? [1.0, 0.25, 0.25]
          : [1.0, 0.68, 0.18];

    // Inverted sleek pinpoint diamond hovering cleanly above the pads
    const zTip = tz + dir * (ht + 0.18);
    const zMid = tz + dir * (ht + 0.18 + h * 0.72);
    const zTop = tz + dir * (ht + 0.18 + h);
    const segs = 12;
    for (let k = 0; k < segs; k++) {
      const a0 = (k / segs) * Math.PI * 2;
      const a1 = ((k + 1) / segs) * Math.PI * 2;
      const x0 = tx + r * Math.cos(a0);
      const y0 = ty + r * Math.sin(a0);
      const x1 = tx + r * Math.cos(a1);
      const y1 = ty + r * Math.sin(a1);
      const nxm = Math.cos((a0 + a1) * 0.5);
      const nym = Math.sin((a0 + a1) * 0.5);
      pushTri([tx, ty, zTip], [x1, y1, zMid], [x0, y0, zMid], [nxm, nym, -dir * 0.35], [1, 1, 1], col, col, tz, tz, tz, 0, 0, 0, 0.92);
      pushTri([x0, y0, zMid], [x1, y1, zMid], [tx, ty, zTop], [nxm, nym, dir * 0.55], col, col, [1, 1, 1], tz, tz, tz, 0, 0, 0, 0.92);
    }
  }

  // 4. Lines: Board outline frame per outer face + vertical corner pillars + streamline trails
  const lines: number[] = [];
  const pushLine = (
    a: [number, number, number],
    b: [number, number, number],
    col: [number, number, number, number],
    lza: number,
    lzb: number
  ) => {
    lines.push(
      a[0], a[1], a[2], col[0], col[1], col[2], col[3], lza,
      b[0], b[1], b[2], col[0], col[1], col[2], col[3], lzb
    );
  };

  if (showSubstrate) {
    const [bx0, by0, bx1, by1] = result.boardBboxMm;
    const x0 = bx0 - cx;
    const y0 = by0 - cy;
    const x1 = bx1 - cx;
    const y1 = by1 - cy;
    const zFirst = result.layers[0]?.zMm ?? 0;
    const zLast = result.layers[result.layers.length - 1]?.zMm ?? 1.6;
    const frameCol: [number, number, number, number] = [0.36, 0.56, 0.78, 0.42];
    const innerCol: [number, number, number, number] = [0.28, 0.44, 0.62, 0.18];

    for (const l of result.layers) {
      if (visibleLayers[l.layerIndex] === false) continue;
      const c = l.layerIndex === 0 || l.layerIndex === result.layers.length - 1 ? frameCol : innerCol;
      const z = l.zMm;
      pushLine([x0, y0, z], [x1, y0, z], c, z, z);
      pushLine([x1, y0, z], [x1, y1, z], c, z, z);
      pushLine([x1, y1, z], [x0, y1, z], c, z, z);
      pushLine([x0, y1, z], [x0, y0, z], c, z, z);
    }
    // 4 vertical board corner rails
    const cornerCol: [number, number, number, number] = [0.42, 0.64, 0.88, 0.35];
    for (const [px, py] of [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1]
    ]) {
      pushLine([px, py, zFirst], [px, py, zLast], cornerCol, zFirst, zLast);
    }
  }

  // Subtle floor grid lines underneath PCB
  const gridSpan = Math.max(
    result.boardBboxMm[2] - result.boardBboxMm[0],
    result.boardBboxMm[3] - result.boardBboxMm[1],
    30
  ) * 0.75;
  const gridStep = Math.pow(10, Math.floor(Math.log10(gridSpan / 5))) || 5;
  const zFloor = (result.layers[result.layers.length - 1]?.zMm ?? 1.6) + 2.2;
  const gridCol: [number, number, number, number] = [0.25, 0.34, 0.48, 0.22];
  for (let g = -Math.floor(gridSpan / gridStep); g <= Math.floor(gridSpan / gridStep); g++) {
    const v = g * gridStep;
    pushLine([-gridSpan, v, zFloor], [gridSpan, v, zFloor], gridCol, zFloor, zFloor);
    pushLine([v, -gridSpan, zFloor], [v, gridSpan, zFloor], gridCol, zFloor, zFloor);
  }

  // Static translucent current streamline paths floating crisply above each real copper foil
  for (const sl of result.streamlines) {
    if (visibleLayers[sl.layerIndex] === false) continue;
    const layer = result.layers[sl.layerIndex];
    if (!layer || sl.points.length < 2) continue;
    const z = layer.zMm - visHalfThk(layer.thicknessMm) - 0.025;
    const trailCol: [number, number, number, number] = [0.95, 0.98, 1.0, 0.38];
    for (let i = 0; i < sl.points.length - 1; i++) {
      const p0 = sl.points[i];
      const p1 = sl.points[i + 1];
      pushLine(
        [p0.xMm - cx, p0.yMm - cy, z],
        [p1.xMm - cx, p1.yMm - cy, z],
        trailCol,
        layer.zMm,
        layer.zMm
      );
    }
  }

  return {
    solidVerts: new Float32Array(solid),
    solidCount: solid.length / 12,
    lineVerts: new Float32Array(lines),
    lineCount: lines.length / 8
  };
}

// =============================================================================
// Component
// =============================================================================

export function DcIrViewport3d({
  result,
  decodedLayers,
  fieldMode,
  scaleMode,
  solverOptions,
  colormap,
  explodeFactor,
  reliefScale,
  showStreamlines,
  showVias,
  showSubstrate,
  visibleLayers,
  selectedViaId,
  selectedHotspotId,
  onSelectVia,
  onFocusPoint
}: DcIrViewport3dProps) {
  const { t } = useTranslation("dc-ir");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [probe, setProbe] = useState<DcIrProbeReading | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);

  // Auto-focus Orbit camera on the active net's copper extent (so local rails on large boards fill the viewport!)
  const sceneMetrics = useMemo(() => {
    const netX0 = result.originXMm;
    const netY0 = result.originYMm;
    const netX1 = result.originXMm + result.nx * result.pitchMm;
    const netY1 = result.originYMm + result.ny * result.pitchMm;
    const cx = (netX0 + netX1) * 0.5;
    const cy = (netY0 + netY1) * 0.5;
    const netSpan = Math.max(netX1 - netX0, netY1 - netY0, 8);
    const zFirst = result.layers[0]?.zMm ?? 0;
    const zLast = result.layers[result.layers.length - 1]?.zMm ?? 1.6;
    const midZ = (zFirst + zLast) * 0.5;
    return { cx, cy, span: netSpan, midZ };
  }, [result.layers, result.nx, result.ny, result.originXMm, result.originYMm, result.pitchMm]);

  const camRef = useRef({
    yaw: -0.62, // radians
    pitch: 0.68, // radians (looking down at ~39 deg)
    dist: 95,
    panX: 0,
    panY: 0,
    panZ: 0
  });

  // Reset camera distance whenever a new board is loaded
  const boardSig = `${result.designName}:${result.netName}:${result.boardBboxMm.join(",")}`;
  useEffect(() => {
    camRef.current = {
      yaw: -0.58,
      pitch: 0.66,
      dist: sceneMetrics.span * 1.48,
      panX: 0,
      panY: 0,
      panZ: 0
    };
  }, [boardSig, sceneMetrics.span]);

  const setPresetCamera = useCallback(
    (preset: "iso" | "top" | "front" | "reset") => {
      if (preset === "top") {
        camRef.current = {
          yaw: 0,
          pitch: 1.52,
          dist: sceneMetrics.span * 1.38,
          panX: 0,
          panY: 0,
          panZ: 0
        };
      } else if (preset === "front") {
        camRef.current = {
          yaw: 0,
          pitch: 0.14,
          dist: sceneMetrics.span * 1.42,
          panX: 0,
          panY: 0,
          panZ: 0
        };
      } else {
        camRef.current = {
          yaw: -0.58,
          pitch: 0.66,
          dist: sceneMetrics.span * 1.48,
          panX: 0,
          panY: 0,
          panZ: 0
        };
      }
    },
    [sceneMetrics.span]
  );

  // Build true-vector CAD copper layer meshes & padded textures (independent of colormap!)
  const copperLayersData = useMemo(
    () =>
      buildCopperVectorLayers(
        result,
        decodedLayers,
        fieldMode,
        scaleMode,
        solverOptions,
        visibleLayers,
        sceneMetrics.cx,
        sceneMetrics.cy
      ),
    [result, decodedLayers, fieldMode, scaleMode, solverOptions, visibleLayers, sceneMetrics.cx, sceneMetrics.cy]
  );

  // Rebuild via barrels, terminal pedestals, board outline & streamlines
  // (Z-explode and 3D relief run purely via shader uniforms at 120 FPS!)
  const sceneBuffers = useMemo(
    () =>
      build3dSceneBuffers(
        result,
        decodedLayers,
        fieldMode,
        scaleMode,
        solverOptions,
        colormap,
        visibleLayers,
        showVias,
        showSubstrate,
        selectedViaId,
        sceneMetrics.cx,
        sceneMetrics.cy
      ),
    [
      result,
      decodedLayers,
      fieldMode,
      scaleMode,
      solverOptions,
      colormap,
      visibleLayers,
      showVias,
      showSubstrate,
      selectedViaId,
      sceneMetrics.cx,
      sceneMetrics.cy
    ]
  );

  const invertColormap = fieldMode === "voltage_v" ? 1.0 : 0.0;

  // Refs synced for animation loop without re-initializing WebGL context
  const liveParamsRef = useRef({
    explodeFactor,
    reliefScale,
    invertColormap,
    showStreamlines,
    showVias,
    visibleLayers,
    selectedViaId,
    selectedHotspotId,
    result,
    sceneMetrics
  });
  liveParamsRef.current = {
    explodeFactor,
    reliefScale,
    invertColormap,
    showStreamlines,
    showVias,
    visibleLayers,
    selectedViaId,
    selectedHotspotId,
    result,
    sceneMetrics
  };

  // WebGL resources ref
  const glStateRef = useRef<{
    gl: WebGLRenderingContext;
    copperProg: WebGLProgram;
    meshProg: WebGLProgram;
    lineProg: WebGLProgram;
    partProg: WebGLProgram;
    colormapTex: WebGLTexture;
    copperDraws: Array<{
      layerZ: number;
      vbo: WebGLBuffer;
      vertCount: number;
      fieldTex: WebGLTexture;
    }>;
    solidBuf: WebGLBuffer;
    lineBuf: WebGLBuffer;
    partBuf: WebGLBuffer;
    solidCount: number;
    lineCount: number;
  } | null>(null);

  // Initialize WebGL context & shaders once
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl", {
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true
    });
    if (!gl) {
      setWebglError("WebGL is unavailable in this environment; switch to 2D Map view.");
      return;
    }

    const copperProg = compileProgram(gl, COPPER_VERT, COPPER_FRAG);
    const meshProg = compileProgram(gl, MESH_VERT, MESH_FRAG);
    const lineProg = compileProgram(gl, LINE_VERT, LINE_FRAG);
    const partProg = compileProgram(gl, PARTICLE_VERT, PARTICLE_FRAG);
    const colormapTex = gl.createTexture();
    const solidBuf = gl.createBuffer();
    const lineBuf = gl.createBuffer();
    const partBuf = gl.createBuffer();

    if (
      !copperProg ||
      !meshProg ||
      !lineProg ||
      !partProg ||
      !colormapTex ||
      !solidBuf ||
      !lineBuf ||
      !partBuf
    ) {
      setWebglError("Failed to compile 3D WebGL shaders.");
      return;
    }

    glStateRef.current = {
      gl,
      copperProg,
      meshProg,
      lineProg,
      partProg,
      colormapTex,
      copperDraws: [],
      solidBuf,
      lineBuf,
      partBuf,
      solidCount: 0,
      lineCount: 0
    };

    return () => {
      const st = glStateRef.current;
      if (st) {
        for (const cd of st.copperDraws) {
          gl.deleteBuffer(cd.vbo);
          gl.deleteTexture(cd.fieldTex);
        }
      }
      gl.deleteTexture(colormapTex);
      gl.deleteBuffer(solidBuf);
      gl.deleteBuffer(lineBuf);
      gl.deleteBuffer(partBuf);
      gl.deleteProgram(copperProg);
      gl.deleteProgram(meshProg);
      gl.deleteProgram(lineProg);
      gl.deleteProgram(partProg);
      glStateRef.current = null;
    };
  }, []);

  // Upload 256x1 scientific colormap LUT texture (instant palette switch!)
  useEffect(() => {
    const st = glStateRef.current;
    if (!st) return;
    const { gl } = st;
    const lutRgb = getColormapLutU8(colormap);
    const rgba = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      rgba[i * 4] = lutRgb[i * 3];
      rgba[i * 4 + 1] = lutRgb[i * 3 + 1];
      rgba[i * 4 + 2] = lutRgb[i * 3 + 2];
      rgba[i * 4 + 3] = 255;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, st.colormapTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  }, [colormap]);

  // Upload true-vector copper meshes & per-layer bilinear field textures
  useEffect(() => {
    const st = glStateRef.current;
    if (!st) return;
    const { gl } = st;

    for (const prev of st.copperDraws) {
      gl.deleteBuffer(prev.vbo);
      gl.deleteTexture(prev.fieldTex);
    }
    st.copperDraws = [];

    gl.activeTexture(gl.TEXTURE0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    for (const layerData of copperLayersData) {
      const vbo = gl.createBuffer();
      const fieldTex = gl.createTexture();
      if (!vbo || !fieldTex) {
        if (vbo) gl.deleteBuffer(vbo);
        if (fieldTex) gl.deleteTexture(fieldTex);
        continue;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, layerData.verts, gl.STATIC_DRAW);

      gl.bindTexture(gl.TEXTURE_2D, fieldTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        layerData.texWidth,
        layerData.texHeight,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        layerData.texRgba
      );

      st.copperDraws.push({
        layerZ: layerData.layerZ,
        vbo,
        vertCount: layerData.vertCount,
        fieldTex
      });
    }
  }, [copperLayersData]);

  // Upload non-copper scene buffers (vias, pedestals, board frame, streamlines)
  useEffect(() => {
    const st = glStateRef.current;
    if (!st) return;
    const { gl } = st;
    gl.bindBuffer(gl.ARRAY_BUFFER, st.solidBuf);
    gl.bufferData(gl.ARRAY_BUFFER, sceneBuffers.solidVerts, gl.STATIC_DRAW);
    st.solidCount = sceneBuffers.solidCount;

    gl.bindBuffer(gl.ARRAY_BUFFER, st.lineBuf);
    gl.bufferData(gl.ARRAY_BUFFER, sceneBuffers.lineVerts, gl.STATIC_DRAW);
    st.lineCount = sceneBuffers.lineCount;
  }, [sceneBuffers]);

  // Continuous smooth animation loop (handles camera orbit, Z-explode, animated flow particles & crisp 2D overlay labels)
  const lastMvpRef = useRef<{ mvp: Mat4; eye: [number, number, number]; width: number; height: number } | null>(
    null
  );

  useEffect(() => {
    let rafId = 0;
    const startTs = performance.now();

    const drawFrame = (now: number) => {
      rafId = requestAnimationFrame(drawFrame);
      const st = glStateRef.current;
      const canvas = canvasRef.current;
      const overlay = overlayCanvasRef.current;
      const container = containerRef.current;
      if (!st || !canvas || !container) return;

      const rect = container.getBoundingClientRect();
      const cssW = Math.max(1, Math.floor(rect.width));
      const cssH = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pxW = Math.floor(cssW * dpr);
      const pxH = Math.floor(cssH * dpr);

      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      if (overlay && (overlay.width !== pxW || overlay.height !== pxH)) {
        overlay.width = pxW;
        overlay.height = pxH;
      }

      const { gl } = st;
      const lp = liveParamsRef.current;
      const cam = camRef.current;

      const cp = Math.cos(cam.pitch);
      const sp = Math.sin(cam.pitch);
      const cyaw = Math.cos(cam.yaw);
      const syaw = Math.sin(cam.yaw);
      const target: [number, number, number] = [cam.panX, cam.panY, cam.panZ];
      const eye: [number, number, number] = [
        target[0] + cam.dist * cp * syaw,
        target[1] - cam.dist * cp * cyaw,
        target[2] + cam.dist * sp
      ];

      const view = mat4LookAt(eye, target, [0, 0, 1]);
      const proj = mat4Perspective(
        (40 * Math.PI) / 180,
        cssW / cssH,
        Math.max(0.05, cam.dist * 0.01),
        cam.dist * 12
      );
      const mvp = mat4Mul(proj, view);
      const model = mat4Identity();
      lastMvpRef.current = { mvp, eye, width: cssW, height: cssH };

      gl.viewport(0, 0, pxW, pxH);
      gl.clearColor(0.047, 0.066, 0.105, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

      // 1A. Draw true-vector CAD copper layers with GPU fragment bilinear field shading
      if (st.copperDraws.length > 0) {
        gl.useProgram(st.copperProg);
        gl.uniformMatrix4fv(gl.getUniformLocation(st.copperProg, "uMvp"), false, mvp);
        gl.uniformMatrix4fv(gl.getUniformLocation(st.copperProg, "uModel"), false, model);
        gl.uniform3f(gl.getUniformLocation(st.copperProg, "uEyePos"), eye[0], eye[1], eye[2]);
        gl.uniform1f(gl.getUniformLocation(st.copperProg, "uMidZ"), lp.sceneMetrics.midZ);
        gl.uniform1f(gl.getUniformLocation(st.copperProg, "uExplode"), lp.explodeFactor);
        gl.uniform1f(gl.getUniformLocation(st.copperProg, "uReliefScale"), lp.reliefScale);
        gl.uniform1f(gl.getUniformLocation(st.copperProg, "uInvertColormap"), lp.invertColormap);

        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, st.colormapTex);
        gl.uniform1i(gl.getUniformLocation(st.copperProg, "uColormapTex"), 1);
        gl.uniform1i(gl.getUniformLocation(st.copperProg, "uFieldTex"), 0);

        const uLayerZLoc = gl.getUniformLocation(st.copperProg, "uLayerZ");
        const cPosLoc = gl.getAttribLocation(st.copperProg, "aPos");
        const cNormLoc = gl.getAttribLocation(st.copperProg, "aNormal");
        const cUvLoc = gl.getAttribLocation(st.copperProg, "aUv");
        const cRelLoc = gl.getAttribLocation(st.copperProg, "aRelief");
        const cStride = 9 * 4;

        gl.activeTexture(gl.TEXTURE0);
        for (const cd of st.copperDraws) {
          gl.uniform1f(uLayerZLoc, cd.layerZ);
          gl.bindTexture(gl.TEXTURE_2D, cd.fieldTex);
          gl.bindBuffer(gl.ARRAY_BUFFER, cd.vbo);
          if (cPosLoc >= 0) {
            gl.enableVertexAttribArray(cPosLoc);
            gl.vertexAttribPointer(cPosLoc, 3, gl.FLOAT, false, cStride, 0);
          }
          if (cNormLoc >= 0) {
            gl.enableVertexAttribArray(cNormLoc);
            gl.vertexAttribPointer(cNormLoc, 3, gl.FLOAT, false, cStride, 3 * 4);
          }
          if (cUvLoc >= 0) {
            gl.enableVertexAttribArray(cUvLoc);
            gl.vertexAttribPointer(cUvLoc, 2, gl.FLOAT, false, cStride, 6 * 4);
          }
          if (cRelLoc >= 0) {
            gl.enableVertexAttribArray(cRelLoc);
            gl.vertexAttribPointer(cRelLoc, 1, gl.FLOAT, false, cStride, 8 * 4);
          }
          gl.drawArrays(gl.TRIANGLES, 0, cd.vertCount);
        }

        if (cPosLoc >= 0) gl.disableVertexAttribArray(cPosLoc);
        if (cNormLoc >= 0) gl.disableVertexAttribArray(cNormLoc);
        if (cUvLoc >= 0) gl.disableVertexAttribArray(cUvLoc);
        if (cRelLoc >= 0) gl.disableVertexAttribArray(cRelLoc);
      }

      // 1B. Draw 3D via current barrels, VRM/Sink pedestals (and fallback cells if any)
      if (st.solidCount > 0) {
        gl.useProgram(st.meshProg);
        gl.uniformMatrix4fv(gl.getUniformLocation(st.meshProg, "uMvp"), false, mvp);
        gl.uniformMatrix4fv(gl.getUniformLocation(st.meshProg, "uModel"), false, model);
        gl.uniform3f(gl.getUniformLocation(st.meshProg, "uEyePos"), eye[0], eye[1], eye[2]);
        gl.uniform1f(gl.getUniformLocation(st.meshProg, "uMidZ"), lp.sceneMetrics.midZ);
        gl.uniform1f(gl.getUniformLocation(st.meshProg, "uExplode"), lp.explodeFactor);
        gl.uniform1f(gl.getUniformLocation(st.meshProg, "uReliefScale"), lp.reliefScale);

        gl.bindBuffer(gl.ARRAY_BUFFER, st.solidBuf);
        const stride = 12 * 4;
        const mLocs: number[] = [];
        const bindAttr = (name: string, size: number, offsetFloats: number) => {
          const loc = gl.getAttribLocation(st.meshProg, name);
          if (loc >= 0) {
            mLocs.push(loc);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offsetFloats * 4);
          }
        };
        bindAttr("aPos", 3, 0);
        bindAttr("aNormal", 3, 3);
        bindAttr("aColor", 3, 6);
        bindAttr("aLayerZ", 1, 9);
        bindAttr("aRelief", 1, 10);
        bindAttr("aAlpha", 1, 11);
        gl.drawArrays(gl.TRIANGLES, 0, st.solidCount);
        for (const loc of mLocs) gl.disableVertexAttribArray(loc);
      }

      // 2. Draw board frame, floor grid & streamline trails
      if (st.lineCount > 0) {
        gl.useProgram(st.lineProg);
        gl.uniformMatrix4fv(gl.getUniformLocation(st.lineProg, "uMvp"), false, mvp);
        gl.uniform1f(gl.getUniformLocation(st.lineProg, "uMidZ"), lp.sceneMetrics.midZ);
        gl.uniform1f(gl.getUniformLocation(st.lineProg, "uExplode"), lp.explodeFactor);

        gl.bindBuffer(gl.ARRAY_BUFFER, st.lineBuf);
        const stride = 8 * 4;
        const lLocs: number[] = [];
        const bindL = (name: string, size: number, offsetFloats: number) => {
          const loc = gl.getAttribLocation(st.lineProg, name);
          if (loc >= 0) {
            lLocs.push(loc);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offsetFloats * 4);
          }
        };
        bindL("aPos", 3, 0);
        bindL("aColor", 4, 3);
        bindL("aLayerZ", 1, 7);
        gl.drawArrays(gl.LINES, 0, st.lineCount);
        for (const loc of lLocs) gl.disableVertexAttribArray(loc);
      }

      // 3. Draw animated glowing 3D current flow particles along streamlines
      if (lp.showStreamlines && lp.result.streamlines.length > 0) {
        const elapsedSec = Math.max(0, (now - startTs) * 0.001);
        const pData: number[] = [];
        const maxJ = Math.max(lp.result.summary.maxJAPerMm2, 1.0);

        for (let si = 0; si < lp.result.streamlines.length; si++) {
          const sl = lp.result.streamlines[si];
          if (lp.visibleLayers[sl.layerIndex] === false) continue;
          const layer = lp.result.layers[sl.layerIndex];
          if (!layer || sl.points.length < 3) continue;
          const nPts = sl.points.length;

          // Spawn 3 evenly phased glowing pulses per streamline
          for (let k = 0; k < 3; k++) {
            const rawPhase = (elapsedSec * 0.42 + si * 0.13 + k / 3) % 1.0;
            const phase = rawPhase < 0 ? rawPhase + 1.0 : rawPhase;
            const fIdx = phase * (nPts - 1);
            const i0 = Math.max(0, Math.min(nPts - 1, Math.floor(fIdx)));
            const i1 = Math.min(nPts - 1, i0 + 1);
            const frac = fIdx - i0;
            const a = sl.points[i0];
            const b = sl.points[i1];
            if (!a || !b) continue;
            const px = a.xMm + (b.xMm - a.xMm) * frac - lp.sceneMetrics.cx;
            const py = a.yMm + (b.yMm - a.yMm) * frac - lp.sceneMetrics.cy;
            const jVal = a.jAPerMm2 + (b.jAPerMm2 - a.jAPerMm2) * frac;
            const jNorm = Math.min(1, jVal / maxJ);
            const pz = layer.zMm - Math.max(layer.thicknessMm * 0.5, 0.004) - 0.035;
            // Warm gold/white glow for intense current streams
            pData.push(
              px,
              py,
              pz,
              1.0,
              0.92 - jNorm * 0.25,
              0.68 - jNorm * 0.45,
              0.95,
              layer.zMm,
              (5.2 + jNorm * 4.5) * dpr
            );
          }
        }

        if (pData.length > 0) {
          gl.depthMask(false);
          gl.useProgram(st.partProg);
          gl.uniformMatrix4fv(gl.getUniformLocation(st.partProg, "uMvp"), false, mvp);
          gl.uniform1f(gl.getUniformLocation(st.partProg, "uMidZ"), lp.sceneMetrics.midZ);
          gl.uniform1f(gl.getUniformLocation(st.partProg, "uExplode"), lp.explodeFactor);

          gl.bindBuffer(gl.ARRAY_BUFFER, st.partBuf);
          gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pData), gl.DYNAMIC_DRAW);
          const stride = 9 * 4;
          const pLocs: number[] = [];
          const bindP = (name: string, size: number, offsetFloats: number) => {
            const loc = gl.getAttribLocation(st.partProg, name);
            if (loc >= 0) {
              pLocs.push(loc);
              gl.enableVertexAttribArray(loc);
              gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offsetFloats * 4);
            }
          };
          bindP("aPos", 3, 0);
          bindP("aColor", 4, 3);
          bindP("aLayerZ", 1, 7);
          bindP("aSize", 1, 8);
          gl.drawArrays(gl.POINTS, 0, pData.length / 9);
          for (const loc of pLocs) gl.disableVertexAttribArray(loc);
          gl.depthMask(true);
        }
      }

      // 4. Crisp 2D Canvas Overlay: Terminal badges, overloaded via callouts, selected hotspot ring & XYZ Axis Gizmo
      if (overlay) {
        const ctx = overlay.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, cssW, cssH);

          const toWorldZ = (rawZ: number, layerZ: number) =>
            -(rawZ - lp.sceneMetrics.midZ) - (layerZ - lp.sceneMetrics.midZ) * (lp.explodeFactor - 1.0);

          // Terminal labels (VRM / Sink)
          ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.textBaseline = "middle";
          for (const term of lp.result.terminals) {
            const layer = lp.result.layers[term.primaryLayer];
            if (!layer) continue;
            const dir = term.primaryLayer === 0 ? -1 : 1;
            const wz = toWorldZ(layer.zMm + dir * 2.1, layer.zMm);
            const pt = projectPoint(
              mvp,
              term.centerXMm - lp.sceneMetrics.cx,
              term.centerYMm - lp.sceneMetrics.cy,
              wz,
              cssW,
              cssH
            );
            if (!pt.visible) continue;

            const text =
              term.role === "vrm"
                ? `${term.refdes} ${term.targetVoltageV.toFixed(2)}V`
                : `${term.refdes} -${term.irDropMv.toFixed(1)}mV`;
            const tw = ctx.measureText(text).width + 10;
            const bx = Math.max(10, Math.min(cssW - 78 - tw, pt.sx - tw / 2));
            const by = Math.max(40, Math.min(cssH - 54, pt.sy - 9));

            ctx.fillStyle =
              term.role === "vrm"
                ? "rgba(6, 78, 59, 0.88)"
                : term.status === "fail"
                  ? "rgba(127, 29, 29, 0.90)"
                  : "rgba(30, 41, 59, 0.86)";
            ctx.strokeStyle =
              term.role === "vrm"
                ? "rgba(52, 211, 153, 0.9)"
                : term.status === "fail"
                  ? "rgba(248, 113, 113, 0.95)"
                  : "rgba(251, 191, 36, 0.85)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(bx, by, tw, 18, 4);
            ctx.fill();
            ctx.stroke();

            ctx.fillStyle = "#f8fafc";
            ctx.fillText(text, bx + 5, pt.sy + 0.5);
          }

          // Pulse ring on selected hotspot or top overloaded vias
          const pulse = 0.5 + 0.5 * Math.sin(now * 0.006);
          const highlightTargets: Array<{ x: number; y: number; z: number; lz: number; label: string; color: string }> =
            [];

          if (lp.selectedHotspotId) {
            const hs = lp.result.hotspots.find((h) => h.id === lp.selectedHotspotId);
            if (hs) {
              highlightTargets.push({
                x: hs.xMm,
                y: hs.yMm,
                z: hs.zMm,
                lz: hs.zMm,
                label: hs.label,
                color: "#fb7185"
              });
            }
          }
          if (lp.selectedViaId) {
            const v = lp.result.vias.find((item) => item.id === lp.selectedViaId);
            if (v) {
              highlightTargets.push({
                x: v.xMm,
                y: v.yMm,
                z: v.zStartMm,
                lz: v.zStartMm,
                label: `${v.id}: ${v.currentA.toFixed(2)}A (${v.utilizationPct.toFixed(0)}%)`,
                color: "#38bdf8"
              });
            }
          }

          for (const tgt of highlightTargets) {
            const wz = toWorldZ(tgt.z, tgt.lz);
            const pt = projectPoint(
              mvp,
              tgt.x - lp.sceneMetrics.cx,
              tgt.y - lp.sceneMetrics.cy,
              wz,
              cssW,
              cssH
            );
            if (!pt.visible) continue;
            ctx.strokeStyle = tgt.color;
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(pt.sx, pt.sy, 10 + pulse * 7, 0, Math.PI * 2);
            ctx.stroke();
          }

          // Layer Z labels on left edge of active copper when exploded (collision-avoided screen Y sorting)
          if (lp.explodeFactor > 1.8) {
            const leftX = lp.result.originXMm - lp.sceneMetrics.cx - lp.sceneMetrics.span * 0.06;
            const midY = 0;
            ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
            const projectedLabels: Array<{
              sx: number;
              sy: number;
              label: string;
              active: boolean;
            }> = [];
            for (const l of lp.result.layers) {
              if (lp.visibleLayers[l.layerIndex] === false) continue;
              const wz = toWorldZ(l.zMm, l.zMm);
              const pt = projectPoint(mvp, leftX, midY, wz, cssW, cssH);
              if (!pt.visible) continue;
              projectedLabels.push({
                sx: pt.sx,
                sy: pt.sy,
                label: `L${l.layerIndex + 1} ${l.layerName}`,
                active: l.activeCells > 0
              });
            }
            projectedLabels.sort((a, b) => a.sy - b.sy);
            let lastY = -9999;
            for (const item of projectedLabels) {
              const drawY = Math.max(item.sy, lastY + 17);
              lastY = drawY;
              ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
              const tw = ctx.measureText(item.label).width + 8;
              const bx = Math.max(8, item.sx - tw);
              ctx.beginPath();
              ctx.roundRect(bx, drawY - 8, tw, 16, 3);
              ctx.fill();
              ctx.fillStyle = item.active ? "#e2e8f0" : "#64748b";
              ctx.fillText(item.label, bx + 4, drawY + 0.5);
            }
          }

          // Bottom-right mini XYZ orientation axis gizmo (stays clear of left layer labels)
          const gx = cssW - 44;
          const gy = cssH - 46;
          const axisLen = 20;
          const axes: Array<{ vec: [number, number, number]; label: string; color: string }> = [
            { vec: [1, 0, 0], label: "X", color: "#ef4444" },
            { vec: [0, 1, 0], label: "Y", color: "#22c55e" },
            { vec: [0, 0, 1], label: "Z", color: "#3b82f6" }
          ];
          ctx.font = "700 10px ui-monospace, monospace";
          for (const ax of axes) {
            const rx = view[0] * ax.vec[0] + view[4] * ax.vec[1] + view[8] * ax.vec[2];
            const ry = view[1] * ax.vec[0] + view[5] * ax.vec[1] + view[9] * ax.vec[2];
            const ex = gx + rx * axisLen;
            const ey = gy - ry * axisLen;
            ctx.strokeStyle = ax.color;
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ctx.moveTo(gx, gy);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            ctx.fillStyle = ax.color;
            ctx.fillText(ax.label, ex + rx * 6 - 3, ey - ry * 6);
          }
        }
      }
    };

    rafId = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(rafId);
  }, []);

  // Mouse Orbit / Pan / Zoom & 3D Ray-Plane Picking
  const dragRef = useRef<{
    active: boolean;
    button: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  }>({ active: false, button: 0, lastX: 0, lastY: 0, moved: false });

  const pickAtClientPoint = useCallback(
    (clientX: number, clientY: number): DcIrProbeReading | null => {
      const container = containerRef.current;
      const mvpInfo = lastMvpRef.current;
      if (!container || !mvpInfo) return null;
      const rect = container.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;

      // 1. First check proximity to visible 3D vias (projected screen space)
      const toWorldZ = (rawZ: number, layerZ: number) =>
        -(rawZ - sceneMetrics.midZ) - (layerZ - sceneMetrics.midZ) * (explodeFactor - 1.0);

      if (showVias) {
        let bestVia: DcIrViaResult | null = null;
        let bestDist = 14;
        for (const v of result.vias) {
          const wz = toWorldZ(0.5 * (v.zStartMm + v.zEndMm), 0.5 * (v.zStartMm + v.zEndMm));
          const p = projectPoint(
            mvpInfo.mvp,
            v.xMm - sceneMetrics.cx,
            v.yMm - sceneMetrics.cy,
            wz,
            mvpInfo.width,
            mvpInfo.height
          );
          if (!p.visible) continue;
          const d = Math.hypot(p.sx - sx, p.sy - sy);
          if (d < bestDist) {
            bestDist = d;
            bestVia = v;
          }
        }
        if (bestVia) {
          return {
            kind: "via",
            layerName: `${bestVia.startLayerName}→${bestVia.endLayerName}`,
            xMm: bestVia.xMm,
            yMm: bestVia.yMm,
            voltageV: result.summary.nominalVoltageV - bestVia.voltageDropMv / 1000,
            dropMv: bestVia.voltageDropMv,
            jMag: bestVia.currentA,
            tempRiseC: bestVia.tempRiseC,
            via: bestVia
          };
        }
      }

      // 2. Ray-plane intersection against visible copper layers sorted front-to-back
      const cam = camRef.current;
      const target: [number, number, number] = [cam.panX, cam.panY, cam.panZ];
      const eye = mvpInfo.eye;

      // Build camera basis for exact perspective ray
      let fx = target[0] - eye[0];
      let fy = target[1] - eye[1];
      let fz = target[2] - eye[2];
      const fl = Math.hypot(fx, fy, fz) || 1;
      fx /= fl;
      fy /= fl;
      fz /= fl;
      // Right = normalize(forward x up)
      let rx = fy * 1 - fz * 0;
      let ry = fz * 0 - fx * 1;
      let rz = fx * 0 - fy * 0;
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl;
      ry /= rl;
      rz /= rl;
      // True up = right x forward
      const ux = ry * fz - rz * fy;
      const uy = rz * fx - rx * fz;
      const uz = rx * fy - ry * fx;

      const ndcX = (sx / mvpInfo.width) * 2 - 1;
      const ndcY = 1 - (sy / mvpInfo.height) * 2;
      const tanHalf = Math.tan((40 * Math.PI) / 360);
      const aspect = mvpInfo.width / mvpInfo.height;
      const dx = fx + rx * ndcX * tanHalf * aspect + ux * ndcY * tanHalf;
      const dy = fy + ry * ndcX * tanHalf * aspect + uy * ndcY * tanHalf;
      const dz = fz + rz * ndcX * tanHalf * aspect + uz * ndcY * tanHalf;
      if (Math.abs(dz) < 1e-6) return null;

      // Sort layers by camera ray distance t (closest visible copper wins)
      const candidates: Array<{ t: number; reading: DcIrProbeReading }> = [];
      for (const layer of decodedLayers) {
        if (visibleLayers[layer.layerIndex] === false || layer.activeCells === 0) continue;
        const planeZ = toWorldZ(layer.zMm, layer.zMm);
        const tRay = (planeZ - eye[2]) / dz;
        if (tRay <= 0) continue;
        const wx = eye[0] + dx * tRay + sceneMetrics.cx;
        const wy = eye[1] + dy * tRay + sceneMetrics.cy;
        const ix = Math.floor((wx - result.originXMm) / result.pitchMm);
        const iy = Math.floor((wy - result.originYMm) / result.pitchMm);
        if (ix < 0 || ix >= result.nx || iy < 0 || iy >= result.ny) continue;
        const idx = iy * result.nx + ix;
        if (layer.mask[idx] !== 1) continue;
        candidates.push({
          t: tRay,
          reading: {
            kind: "copper",
            layerName: layer.layerName,
            xMm: wx,
            yMm: wy,
            voltageV: sampleFieldBilinear(
              layer.paddedVoltage,
              result.nx,
              result.ny,
              result.originXMm,
              result.originYMm,
              result.pitchMm,
              wx,
              wy,
              layer.voltage[idx]
            ),
            dropMv: sampleFieldBilinear(
              layer.paddedDropMv,
              result.nx,
              result.ny,
              result.originXMm,
              result.originYMm,
              result.pitchMm,
              wx,
              wy,
              layer.dropMv[idx]
            ),
            jMag: sampleFieldBilinear(
              layer.paddedJMag,
              result.nx,
              result.ny,
              result.originXMm,
              result.originYMm,
              result.pitchMm,
              wx,
              wy,
              layer.jMag[idx]
            ),
            tempRiseC: sampleFieldBilinear(
              layer.paddedTempRise,
              result.nx,
              result.ny,
              result.originXMm,
              result.originYMm,
              result.pitchMm,
              wx,
              wy,
              layer.tempRise[idx]
            )
          }
        });
      }
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => a.t - b.t);
      return candidates[0].reading;
    },
    [decodedLayers, explodeFactor, result, sceneMetrics, showVias, visibleLayers]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      button: e.button,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const dr = dragRef.current;
    if (dr.active) {
      const dx = e.clientX - dr.lastX;
      const dy = e.clientY - dr.lastY;
      if (Math.hypot(dx, dy) > 2) dr.moved = true;
      dr.lastX = e.clientX;
      dr.lastY = e.clientY;

      const cam = camRef.current;
      if (dr.button === 2 || dr.button === 1 || e.shiftKey) {
        // Pan strictly in the camera's exact screen plane (1:1 pixel-to-world match with mat4LookAt)
        const viewH = Math.max(1, containerRef.current?.clientHeight ?? 600);
        const worldPerPx = (2 * cam.dist * Math.tan((40 * Math.PI) / 360)) / viewH;
        const cosY = Math.cos(cam.yaw);
        const sinY = Math.sin(cam.yaw);
        const cosP = Math.cos(cam.pitch);
        const sinP = Math.sin(cam.pitch);

        // Camera orthonormal basis matching mat4LookAt(eye, target, [0, 0, 1]):
        //   Right R = ( cosY,        sinY,       0    )
        //   Up    U = (-sinP * sinY, sinP * cosY, cosP)
        // Dragging right (+dx) shifts camera target along -R so model moves right (+R).
        // Dragging down  (+dy) shifts camera target along +U so model moves down  (-U).
        const rx = cosY;
        const ry = sinY;
        const ux = -sinP * sinY;
        const uy = sinP * cosY;
        const uz = cosP;

        cam.panX += (-dx * rx + dy * ux) * worldPerPx;
        cam.panY += (-dx * ry + dy * uy) * worldPerPx;
        cam.panZ += dy * uz * worldPerPx;
      } else {
        cam.yaw -= dx * 0.0075;
        cam.pitch = Math.max(-1.45, Math.min(1.52, cam.pitch + dy * 0.0075));
      }
      return;
    }

    setProbe(pickAtClientPoint(e.clientX, e.clientY));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const dr = dragRef.current;
    dr.active = false;
    if (!dr.moved && e.button === 0) {
      const hit = pickAtClientPoint(e.clientX, e.clientY);
      if (hit?.kind === "via" && hit.via) {
        onSelectVia(hit.via);
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const hit = pickAtClientPoint(e.clientX, e.clientY);
    if (!hit) return;
    if (hit.kind === "via" && hit.via) {
      onSelectVia(hit.via);
      onFocusPoint(hit.via.xMm, hit.via.yMm, hit.via.startLayerName);
    } else {
      onFocusPoint(hit.xMm, hit.yMm, hit.layerName);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.1 : 0.91;
    camRef.current.dist = Math.max(
      Math.max(0.8, Math.min(sceneMetrics.span * 0.12, 3.0)),
      Math.min(sceneMetrics.span * 5.0, camRef.current.dist * factor)
    );
  };

  const range = useMemo(
    () => getFieldRange(result, fieldMode, scaleMode, solverOptions),
    [result, fieldMode, scaleMode, solverOptions]
  );
  const colorbarBg = useMemo(
    () => buildColormapCssGradient(colormap, true, range.invertColormap),
    [colormap, range.invertColormap]
  );

  const ticks = useMemo(() => {
    const fracs = [1, 0.75, 0.5, 0.25, 0];
    return fracs.map((frac) => {
      const val = evalRangeTickValue(frac, range);
      const isLimit = Boolean(
        range.smartLimit &&
          ((range.invertColormap && frac === 0.25) || (!range.invertColormap && frac === 0.75))
      );
      return {
        text: fieldMode === "voltage_v" ? val.toFixed(3) : val.toFixed(1),
        isLimit
      };
    });
  }, [fieldMode, range]);

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative flex-1 min-h-[340px] w-full select-none overflow-hidden border border-border bg-[#0c111b]",
        SHADCN_PANEL_RADIUS
      )}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={() => {
        dragRef.current.active = false;
        setProbe(null);
      }}
      onDoubleClick={handleDoubleClick}
      onWheel={handleWheel}
      onContextMenu={(e) => e.preventDefault()}
    >
      {webglError ? (
        <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground">
          {webglError}
        </div>
      ) : (
        <>
          <canvas ref={canvasRef} className="block h-full w-full cursor-grab active:cursor-grabbing" />
          <canvas
            ref={overlayCanvasRef}
            className="pointer-events-none absolute inset-0 h-full w-full"
          />
        </>
      )}

      {/* Top-Left Camera Preset Controls */}
      <div className="absolute left-2.5 top-2.5 flex items-center gap-1 rounded-md border border-white/10 bg-slate-950/75 p-1 backdrop-blur-sm">
        <Button
          size="xs"
          variant="ghost"
          className="text-slate-200 hover:bg-white/10 hover:text-white"
          onClick={() => setPresetCamera("iso")}
        >
          {t("viewport.viewIso")}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="text-slate-200 hover:bg-white/10 hover:text-white"
          onClick={() => setPresetCamera("top")}
        >
          {t("viewport.viewTop")}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          className="text-slate-200 hover:bg-white/10 hover:text-white"
          onClick={() => setPresetCamera("front")}
        >
          {t("viewport.viewFront")}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          className="text-slate-200 hover:bg-white/10 hover:text-white"
          onClick={() => setPresetCamera("reset")}
          title={t("viewport.viewReset")}
        >
          <IconPlaceholder
            lucide="RotateCcw"
            hugeicons="RotateLeft01Icon"
            remixicon="RiRestartLine"
            className="size-3.5"
          />
        </Button>
      </div>

      {/* Right Scientific Colorbar Legend (Ansys Style) */}
      <div
        className={cn(
          "pointer-events-none absolute right-2.5 top-2.5 flex flex-col items-end gap-1.5 border border-white/10 bg-slate-950/80 px-2.5 py-2 text-[10px] text-slate-200 backdrop-blur-sm",
          SHADCN_CONTROL_RADIUS
        )}
      >
        <div className="flex items-center gap-1 font-mono font-semibold text-slate-100">
          <span className="text-[9px] font-normal text-slate-400">
            {scaleMode === "limit" ? t("viewport.scaleLimitShort") : t("viewport.scaleAutoShort")}
          </span>
          <span>{range.unit}</span>
        </div>
        <div className="flex items-stretch gap-2">
          <div className="flex h-36 flex-col justify-between text-right font-mono tabular-nums text-slate-300">
            {ticks.map((tk, i) => (
              <span key={i} className={cn(tk.isLimit && "font-semibold text-amber-300")}>
                {tk.text}
              </span>
            ))}
          </div>
          <div
            className="h-36 w-3 rounded-[3px] border border-white/20"
            style={{ background: colorbarBg }}
          />
        </div>
      </div>

      {/* Bottom-Center Live Physics Probe HUD */}
      <div className="pointer-events-none absolute bottom-2.5 left-1/2 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-md border border-white/10 bg-slate-950/85 px-3 py-1.5 text-[11px] text-slate-200 backdrop-blur-sm">
        {probe ? (
          <>
            <Badge
              variant="secondary"
              className="bg-sky-500/20 text-sky-200 border-sky-400/30 font-mono text-[10px]"
            >
              {probe.kind === "via" ? probe.via?.id : probe.layerName}
            </Badge>
            <span className="font-mono text-slate-400">
              ({probe.xMm.toFixed(1)}, {probe.yMm.toFixed(1)}) mm
            </span>
            {probe.kind === "via" && probe.via ? (
              <>
                <span className="font-mono font-semibold text-amber-300">
                  {probe.via.currentA.toFixed(2)} A ({probe.via.utilizationPct.toFixed(0)}% IPC)
                </span>
                <span className="font-mono text-slate-300">
                  ΔV {probe.via.voltageDropMv.toFixed(2)} mV · +{probe.via.tempRiseC.toFixed(1)}°C
                </span>
              </>
            ) : (
              <>
                <span className="font-mono text-emerald-300">{probe.voltageV.toFixed(4)} V</span>
                <span className="font-mono text-amber-300">-{probe.dropMv.toFixed(2)} mV</span>
                <span className="font-mono text-sky-300">{probe.jMag.toFixed(1)} A/mm²</span>
                <span className="font-mono text-rose-300">+{probe.tempRiseC.toFixed(1)}°C</span>
              </>
            )}
          </>
        ) : (
          <span className="text-slate-400">{t("viewport.hint3d")}</span>
        )}
      </div>
    </div>
  );
}

// Re-export helper types so consumers can share without extra imports
export type { DcIrHotspot, DcIrTerminalResult };
