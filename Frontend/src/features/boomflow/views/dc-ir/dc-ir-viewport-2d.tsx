import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { SHADCN_CONTROL_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import type {
  DcIrSolveResult,
  DcIrSolverOptions,
  DcIrViaResult
} from "@/features/boomflow/generated";
import type { DcIrScaleMode } from "@/features/boomflow/stores/dc-ir-store";
import { cn } from "@/lib/utils";

import {
  buildColormapCssGradient,
  getColormapLutU8,
  sampleFieldBilinear,
  type DcIrColormapId,
  type DcIrFieldMode,
  type DecodedLayerField
} from "./dc-ir-colormaps";
import {
  evalRangeTickValue,
  getFieldRange,
  mapFieldValueToNorm,
  type DcIrProbeReading,
  type FieldRange
} from "./dc-ir-viewport-3d";

/**
 * Extract crisp vector Marching-Squares iso-contour segments `[x0,y0, x1,y1, ...]` in board mm
 * over the active padded field so contours stay laser-sharp at 14x zoom inside the vector clip.
 */
function buildVectorContourSegments(
  layer: DecodedLayerField,
  fieldMode: DcIrFieldMode,
  range: FieldRange,
  nx: number,
  ny: number,
  originXMm: number,
  originYMm: number,
  pitchMm: number
): Float32Array {
  if (layer.activeCells === 0 || nx < 2 || ny < 2) return new Float32Array(0);
  const arr =
    fieldMode === "voltage_v"
      ? layer.paddedVoltage
      : fieldMode === "j_mag"
        ? layer.paddedJMag
        : fieldMode === "temp_rise"
          ? layer.paddedTempRise
          : layer.paddedDropMv;
  if (arr.length < nx * ny) return new Float32Array(0);

  const levels = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.75, 0.85, 0.93];
  const segs: number[] = [];

  for (let iy = 0; iy < ny - 1; iy++) {
    const r0 = iy * nx;
    const r1 = (iy + 1) * nx;
    const y0 = originYMm + (iy + 0.5) * pitchMm;
    const y1 = y0 + pitchMm;

    for (let ix = 0; ix < nx - 1; ix++) {
      const i00 = r0 + ix;
      const i10 = i00 + 1;
      const i11 = r1 + ix + 1;
      const i01 = r1 + ix;

      if (
        layer.paddedActive[i00] === 0 &&
        layer.paddedActive[i10] === 0 &&
        layer.paddedActive[i11] === 0 &&
        layer.paddedActive[i01] === 0
      ) {
        continue;
      }

      const v00 = mapFieldValueToNorm(arr[i00], range);
      const v10 = mapFieldValueToNorm(arr[i10], range);
      const v11 = mapFieldValueToNorm(arr[i11], range);
      const v01 = mapFieldValueToNorm(arr[i01], range);
      if (
        !Number.isFinite(v00) ||
        !Number.isFinite(v10) ||
        !Number.isFinite(v11) ||
        !Number.isFinite(v01)
      ) {
        continue;
      }

      const cMin = Math.min(v00, v10, v11, v01);
      const cMax = Math.max(v00, v10, v11, v01);
      const x0 = originXMm + (ix + 0.5) * pitchMm;
      const x1 = x0 + pitchMm;

      for (const lvl of levels) {
        if (lvl <= cMin || lvl >= cMax) continue;
        const pts: Array<[number, number]> = [];
        // Bottom edge (00 -> 10)
        if ((v00 < lvl) !== (v10 < lvl)) {
          const t = (lvl - v00) / (v10 - v00);
          pts.push([x0 + t * pitchMm, y0]);
        }
        // Right edge (10 -> 11)
        if ((v10 < lvl) !== (v11 < lvl)) {
          const t = (lvl - v10) / (v11 - v10);
          pts.push([x1, y0 + t * pitchMm]);
        }
        // Top edge (11 -> 01)
        if ((v11 < lvl) !== (v01 < lvl)) {
          const t = (lvl - v11) / (v01 - v11);
          pts.push([x1 - t * pitchMm, y1]);
        }
        // Left edge (01 -> 00)
        if ((v01 < lvl) !== (v00 < lvl)) {
          const t = (lvl - v01) / (v00 - v01);
          pts.push([x0, y1 - t * pitchMm]);
        }
        if (pts.length >= 2) {
          segs.push(pts[0][0], pts[0][1], pts[1][0], pts[1][1]);
          if (pts.length === 4) {
            segs.push(pts[2][0], pts[2][1], pts[3][0], pts[3][1]);
          }
        }
      }
    }
  }
  return new Float32Array(segs);
}

interface DcIrViewport2dProps {
  result: DcIrSolveResult;
  decodedLayers: DecodedLayerField[];
  activeLayerIndex: number;
  fieldMode: DcIrFieldMode;
  scaleMode: DcIrScaleMode;
  solverOptions: DcIrSolverOptions;
  colormap: DcIrColormapId;
  showStreamlines: boolean;
  showVias: boolean;
  showContours: boolean;
  selectedViaId: string | null;
  selectedHotspotId: string | null;
  onSelectVia: (via: DcIrViaResult) => void;
  onFocusPoint: (xMm: number, yMm: number, layerName: string) => void;
}

export function DcIrViewport2d({
  result,
  decodedLayers,
  activeLayerIndex,
  fieldMode,
  scaleMode,
  solverOptions,
  colormap,
  showStreamlines,
  showVias,
  showContours,
  selectedViaId,
  selectedHotspotId,
  onSelectVia,
  onFocusPoint
}: DcIrViewport2dProps) {
  const { t } = useTranslation("dc-ir");
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const copperCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [probe, setProbe] = useState<DcIrProbeReading | null>(null);

  const layer = useMemo(
    () =>
      decodedLayers.find((l) => l.layerIndex === activeLayerIndex) ??
      decodedLayers.find((l) => l.activeCells > 0) ??
      decodedLayers[0],
    [activeLayerIndex, decodedLayers]
  );

  const range = useMemo(
    () => getFieldRange(result, fieldMode, scaleMode, solverOptions),
    [result, fieldMode, scaleMode, solverOptions]
  );

  const hasVectorGeom = Boolean(
    layer &&
      (layer.vectorShapes.length > 0 ||
        layer.vectorTraces.length > 0 ||
        layer.pinRects.length > 0)
  );

  // Pre-render smooth boundary-padded offscreen heatmap bitmap (clipped strictly to true CAD vectors at draw time!)
  const heatmapCanvas = useMemo(() => {
    if (!layer) return null;
    const { nx, ny } = result;
    const off = document.createElement("canvas");
    off.width = nx;
    off.height = ny;
    const ctx = off.getContext("2d");
    if (!ctx) return null;
    const img = ctx.createImageData(nx, ny);
    const data = img.data;
    const lut = getColormapLutU8(colormap);

    const paddedArr =
      fieldMode === "voltage_v"
        ? layer.paddedVoltage
        : fieldMode === "j_mag"
          ? layer.paddedJMag
          : fieldMode === "temp_rise"
            ? layer.paddedTempRise
            : layer.paddedDropMv;

    for (let iy = 0; iy < ny; iy++) {
      // Flip Y so PCB +Y points upward on screen
      const dstY = ny - 1 - iy;
      const srcRow = iy * nx;
      const dstRow = dstY * nx;
      for (let ix = 0; ix < nx; ix++) {
        const sIdx = srcRow + ix;
        const dOff = (dstRow + ix) * 4;
        const isActivePadded = layer.paddedActive[sIdx] === 1;

        if (!hasVectorGeom) {
          // Legacy fallback when no vector shapes exist
          const m = layer.mask[sIdx];
          if (m === 0) continue;
          if (m === 2) {
            data[dOff] = 100;
            data[dOff + 1] = 112;
            data[dOff + 2] = 128;
            data[dOff + 3] = 190;
            continue;
          }
        }

        if (!isActivePadded) {
          // Disconnected island (or far empty space clipped out by exact CAD mask)
          data[dOff] = 96;
          data[dOff + 1] = 108;
          data[dOff + 2] = 124;
          data[dOff + 3] = 205;
          continue;
        }

        const tNorm = mapFieldValueToNorm(paddedArr[sIdx], range);
        const lutIdx = Math.round((range.invertColormap ? 1 - tNorm : tNorm) * 255) * 3;
        data[dOff] = lut[lutIdx];
        data[dOff + 1] = lut[lutIdx + 1];
        data[dOff + 2] = lut[lutIdx + 2];
        data[dOff + 3] = 248;
      }
    }
    ctx.putImageData(img, 0, 0);
    return off;
  }, [colormap, fieldMode, hasVectorGeom, layer, range, result]);

  // Crisp vector iso-contour polylines (Marching Squares)
  const contourSegments = useMemo(() => {
    if (!layer || !showContours) return new Float32Array(0);
    return buildVectorContourSegments(
      layer,
      fieldMode,
      range,
      result.nx,
      result.ny,
      result.originXMm,
      result.originYMm,
      result.pitchMm
    );
  }, [fieldMode, layer, range, result.nx, result.ny, result.originXMm, result.originYMm, result.pitchMm, showContours]);

  // 2D Pan/Zoom view transform
  const viewRef = useRef({ zoom: 1, panX: 0, panY: 0 });
  const boardSig = `${result.designName}:${result.netName}`;
  useEffect(() => {
    viewRef.current = { zoom: 1, panX: 0, panY: 0 };
  }, [boardSig]);

  const computeBaseFit = useCallback(
    (cssW: number, cssH: number) => {
      // Fit view tightly to active net copper extent so local high-density rails fill the 2D canvas
      const nx0 = result.originXMm;
      const ny0 = result.originYMm;
      const nx1 = result.originXMm + result.nx * result.pitchMm;
      const ny1 = result.originYMm + result.ny * result.pitchMm;
      const bw = Math.max(nx1 - nx0, 1);
      const bh = Math.max(ny1 - ny0, 1);
      const pad = 42;
      const scale = Math.min((cssW - pad * 2) / bw, (cssH - pad * 2) / bh) * viewRef.current.zoom;
      const cx = (nx0 + nx1) * 0.5;
      const cy = (ny0 + ny1) * 0.5;
      const ox = cssW * 0.5 + viewRef.current.panX;
      const oy = cssH * 0.5 + viewRef.current.panY;
      return {
        scale,
        toScreen: (xMm: number, yMm: number): [number, number] => [
          ox + (xMm - cx) * scale,
          oy - (yMm - cy) * scale
        ],
        toWorld: (sx: number, sy: number): [number, number] => [
          cx + (sx - ox) / scale,
          cy - (sy - oy) / scale
        ]
      };
    },
    [result.nx, result.ny, result.originXMm, result.originYMm, result.pitchMm]
  );

  // Continuous 2D animation loop (streamline particles + pulse highlight)
  const liveRef = useRef({
    layer,
    hasVectorGeom,
    heatmapCanvas,
    contourSegments,
    result,
    showStreamlines,
    showVias,
    showContours,
    selectedViaId,
    selectedHotspotId,
    computeBaseFit
  });
  liveRef.current = {
    layer,
    hasVectorGeom,
    heatmapCanvas,
    contourSegments,
    result,
    showStreamlines,
    showVias,
    showContours,
    selectedViaId,
    selectedHotspotId,
    computeBaseFit
  };

  useEffect(() => {
    let rafId = 0;
    const startTs = performance.now();

    const render = (now: number) => {
      rafId = requestAnimationFrame(render);
      const canvas = canvasRef.current;
      const container = containerRef.current;
      const lr = liveRef.current;
      if (!canvas || !container || !lr.layer) return;

      const rect = container.getBoundingClientRect();
      const cssW = Math.max(1, Math.floor(rect.width));
      const cssH = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
        canvas.width = Math.floor(cssW * dpr);
        canvas.height = Math.floor(cssH * dpr);
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Dark technical CAD background
      ctx.fillStyle = "#0b1019";
      ctx.fillRect(0, 0, cssW, cssH);

      const { scale, toScreen } = lr.computeBaseFit(cssW, cssH);
      const [bx0, by0, bx1, by1] = lr.result.boardBboxMm;
      const [sBx0, sBy1] = toScreen(bx0, by1);
      const [sBx1, sBy0] = toScreen(bx1, by0);

      // Subtle engineering grid
      ctx.strokeStyle = "rgba(148, 163, 184, 0.08)";
      ctx.lineWidth = 1;
      const gridStepMm = scale > 12 ? 2 : scale > 5 ? 5 : 10;
      const gxStart = Math.floor(bx0 / gridStepMm) * gridStepMm;
      for (let gx = gxStart; gx <= bx1; gx += gridStepMm) {
        const [sx] = toScreen(gx, by0);
        ctx.beginPath();
        ctx.moveTo(sx, sBy1);
        ctx.lineTo(sx, sBy0);
        ctx.stroke();
      }
      const gyStart = Math.floor(by0 / gridStepMm) * gridStepMm;
      for (let gy = gyStart; gy <= by1; gy += gridStepMm) {
        const [, sy] = toScreen(bx0, gy);
        ctx.beginPath();
        ctx.moveTo(sBx0, sy);
        ctx.lineTo(sBx1, sy);
        ctx.stroke();
      }

      // Board outline box
      ctx.fillStyle = "rgba(15, 23, 42, 0.65)";
      ctx.fillRect(sBx0, sBy1, sBx1 - sBx0, sBy0 - sBy1);
      ctx.strokeStyle = "rgba(96, 165, 250, 0.45)";
      ctx.lineWidth = 1.25;
      ctx.strokeRect(sBx0, sBy1, sBx1 - sBx0, sBy0 - sBy1);

      // True-Vector CAD Copper Mask + Smooth Bilinear Heatmap + Crisp Vector Contours
      if (lr.heatmapCanvas) {
        const [gx0, gy1] = toScreen(
          lr.result.originXMm,
          lr.result.originYMm + lr.result.ny * lr.result.pitchMm
        );
        const [gx1, gy0] = toScreen(
          lr.result.originXMm + lr.result.nx * lr.result.pitchMm,
          lr.result.originYMm
        );

        if (lr.hasVectorGeom) {
          let off = copperCanvasRef.current;
          if (!off) {
            off = document.createElement("canvas");
            copperCanvasRef.current = off;
          }
          const pxW = canvas.width;
          const pxH = canvas.height;
          if (off.width !== pxW || off.height !== pxH) {
            off.width = pxW;
            off.height = pxH;
          }
          const offCtx = off.getContext("2d");
          if (offCtx) {
            offCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
            offCtx.globalCompositeOperation = "source-over";
            offCtx.clearRect(0, 0, cssW, cssH);
            offCtx.fillStyle = "#ffffff";
            offCtx.strokeStyle = "#ffffff";

            // 1. Paint exact CAD union mask: each polygon uses "evenodd" individually so
            //    circular antipad holes cut cleanly while overlapping shapes union seamlessly.
            for (const shp of lr.layer.vectorShapes) {
              if (shp.outer.length < 3) continue;
              offCtx.beginPath();
              for (let i = 0; i < shp.outer.length; i++) {
                const [sx, sy] = toScreen(shp.outer[i][0], shp.outer[i][1]);
                if (i === 0) offCtx.moveTo(sx, sy);
                else offCtx.lineTo(sx, sy);
              }
              offCtx.closePath();
              for (const hole of shp.holes) {
                if (hole.length < 3) continue;
                for (let i = 0; i < hole.length; i++) {
                  const [sx, sy] = toScreen(hole[i][0], hole[i][1]);
                  if (i === 0) offCtx.moveTo(sx, sy);
                  else offCtx.lineTo(sx, sy);
                }
                offCtx.closePath();
              }
              offCtx.fill("evenodd");
            }

            // Rounded-endcap CAD traces
            offCtx.lineCap = "round";
            for (const tr of lr.layer.vectorTraces) {
              const [sx1, sy1] = toScreen(tr.x1, tr.y1);
              const [sx2, sy2] = toScreen(tr.x2, tr.y2);
              offCtx.lineWidth = Math.max(1.4, tr.widthMm * scale);
              offCtx.beginPath();
              offCtx.moveTo(sx1, sy1);
              offCtx.lineTo(sx2, sy2);
              offCtx.stroke();
            }

            // Pin pads
            const pr = lr.layer.pinRects;
            for (let i = 0; i + 3 < pr.length; i += 4) {
              const [sx, sy] = toScreen(pr[i], pr[i + 1]);
              const rw = Math.max(1.5, pr[i + 2] * scale);
              const rh = Math.max(1.5, pr[i + 3] * scale);
              offCtx.fillRect(sx - rw * 0.5, sy - rh * 0.5, rw, rh);
            }

            // Connected via pads touching this layer
            for (const v of lr.result.vias) {
              if (lr.layer.layerIndex < v.startLayer || lr.layer.layerIndex > v.endLayer) continue;
              const [sx, sy] = toScreen(v.xMm, v.yMm);
              const padR = Math.max(2.2, v.padMm * 0.5 * scale);
              offCtx.beginPath();
              offCtx.arc(sx, sy, padR, 0, Math.PI * 2);
              offCtx.fill();
            }

            // 2. Shade strictly inside the crisp CAD copper mask using smooth bilinear heatmap
            offCtx.globalCompositeOperation = "source-in";
            offCtx.imageSmoothingEnabled = true;
            offCtx.imageSmoothingQuality = "high";
            offCtx.drawImage(lr.heatmapCanvas, gx0, gy1, gx1 - gx0, gy0 - gy1);

            // 3. Draw razor-sharp vector iso-contour lines clipped strictly inside the copper
            if (lr.showContours && lr.contourSegments.length >= 4) {
              offCtx.globalCompositeOperation = "source-atop";
              offCtx.strokeStyle = "rgba(15, 23, 42, 0.44)";
              offCtx.lineWidth = 1.05;
              offCtx.beginPath();
              const cs = lr.contourSegments;
              for (let i = 0; i + 3 < cs.length; i += 4) {
                const [ax, ay] = toScreen(cs[i], cs[i + 1]);
                const [bx, by] = toScreen(cs[i + 2], cs[i + 3]);
                offCtx.moveTo(ax, ay);
                offCtx.lineTo(bx, by);
              }
              offCtx.stroke();
            }

            offCtx.globalCompositeOperation = "source-over";
            ctx.drawImage(off, 0, 0, cssW, cssH);

            // 4. Crisp CAD vector perimeter & circular antipad hole edge strokes
            ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
            ctx.lineWidth = 0.9;
            ctx.beginPath();
            for (const shp of lr.layer.vectorShapes) {
              if (shp.outer.length >= 3) {
                for (let i = 0; i < shp.outer.length; i++) {
                  const [sx, sy] = toScreen(shp.outer[i][0], shp.outer[i][1]);
                  if (i === 0) ctx.moveTo(sx, sy);
                  else ctx.lineTo(sx, sy);
                }
                ctx.closePath();
              }
              for (const hole of shp.holes) {
                if (hole.length < 3) continue;
                for (let i = 0; i < hole.length; i++) {
                  const [sx, sy] = toScreen(hole[i][0], hole[i][1]);
                  if (i === 0) ctx.moveTo(sx, sy);
                  else ctx.lineTo(sx, sy);
                }
                ctx.closePath();
              }
            }
            ctx.stroke();
          }
        } else {
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(lr.heatmapCanvas, gx0, gy1, gx1 - gx0, gy0 - gy1);
        }
      }

      // Animated streamlines & directional current arrows
      if (lr.showStreamlines) {
        const elapsed = Math.max(0, (now - startTs) * 0.001);
        for (let si = 0; si < lr.result.streamlines.length; si++) {
          const sl = lr.result.streamlines[si];
          if (sl.layerIndex !== lr.layer.layerIndex || sl.points.length < 3) continue;
          ctx.strokeStyle = "rgba(248, 250, 252, 0.35)";
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          for (let i = 0; i < sl.points.length; i++) {
            const [sx, sy] = toScreen(sl.points[i].xMm, sl.points[i].yMm);
            if (i === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          }
          ctx.stroke();

          // Glowing traveling pulse dot
          for (let k = 0; k < 2; k++) {
            const rawPhase = (elapsed * 0.45 + si * 0.17 + k * 0.5) % 1.0;
            const phase = rawPhase < 0 ? rawPhase + 1.0 : rawPhase;
            const fi = phase * (sl.points.length - 1);
            const i0 = Math.max(0, Math.min(sl.points.length - 1, Math.floor(fi)));
            const i1 = Math.min(sl.points.length - 1, i0 + 1);
            const frac = fi - i0;
            const p0 = sl.points[i0];
            const p1 = sl.points[i1];
            if (!p0 || !p1) continue;
            const px = p0.xMm + (p1.xMm - p0.xMm) * frac;
            const py = p0.yMm + (p1.yMm - p0.yMm) * frac;
            const [sx, sy] = toScreen(px, py);
            ctx.fillStyle = "rgba(255, 251, 210, 0.95)";
            ctx.beginPath();
            ctx.arc(sx, sy, 2.3, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // Vias touching this layer (exact inner drill diameter + plated barrel ring inside real copper pad)
      if (lr.showVias) {
        for (const v of lr.result.vias) {
          if (lr.layer.layerIndex < v.startLayer || lr.layer.layerIndex > v.endLayer) continue;
          const [sx, sy] = toScreen(v.xMm, v.yMm);
          const padR = Math.max(2.0, (v.padMm * 0.5) * scale);
          const drillR = Math.max(1.3, (v.drillMm * 0.5) * scale);
          const isSel = v.id === lr.selectedViaId;

          // Subtle copper annular pad outer rim
          ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.arc(sx, sy, padR, 0, Math.PI * 2);
          ctx.stroke();

          // Plated barrel ring at exact inner drill diameter (colored by IPC-2152 load)
          ctx.fillStyle =
            v.status === "fail"
              ? "#ef4444"
              : v.status === "warn"
                ? "#f59e0b"
                : "#38bdf8";
          ctx.beginPath();
          ctx.arc(sx, sy, drillR, 0, Math.PI * 2);
          ctx.fill();

          // Dark hollow drill bore inside plated barrel wall
          ctx.fillStyle = "#0b1019";
          ctx.beginPath();
          ctx.arc(sx, sy, Math.max(0.8, drillR * 0.62), 0, Math.PI * 2);
          ctx.fill();

          if (isSel) {
            ctx.strokeStyle = "#ffffff";
            ctx.lineWidth = 2.0;
            ctx.beginPath();
            ctx.arc(sx, sy, padR + 2.5, 0, Math.PI * 2);
            ctx.stroke();
          }

          if (scale >= 10 || v.status === "fail" || isSel) {
            ctx.font = "600 9px ui-monospace, monospace";
            ctx.fillStyle = "#ffffff";
            ctx.fillText(`${v.id} ${v.currentA.toFixed(1)}A`, sx + padR + 3, sy + 3);
          }
        }
      }

      // Terminals on this layer
      ctx.font = "600 10px ui-monospace, monospace";
      ctx.textBaseline = "middle";
      for (const term of lr.result.terminals) {
        if (term.primaryLayer !== lr.layer.layerIndex) continue;
        const [sx, sy] = toScreen(term.centerXMm, term.centerYMm);
        const text =
          term.role === "vrm"
            ? `${term.refdes} (${term.targetVoltageV.toFixed(2)}V)`
            : `${term.refdes} (-${term.irDropMv.toFixed(1)}mV)`;
        const tw = ctx.measureText(text).width + 10;
        ctx.fillStyle =
          term.role === "vrm" ? "rgba(6, 78, 59, 0.9)" : "rgba(15, 23, 42, 0.88)";
        ctx.strokeStyle =
          term.role === "vrm"
            ? "#34d399"
            : term.status === "fail"
              ? "#f87171"
              : "#fbbf24";
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(sx - tw / 2, sy - 9, tw, 18, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#f8fafc";
        ctx.fillText(text, sx - tw / 2 + 5, sy + 0.5);
      }

      // Pulsing ring for selected hotspot
      if (lr.selectedHotspotId) {
        const hs = lr.result.hotspots.find((h) => h.id === lr.selectedHotspotId);
        if (hs && hs.layerIndex === lr.layer.layerIndex) {
          const [sx, sy] = toScreen(hs.xMm, hs.yMm);
          const pulse = 0.5 + 0.5 * Math.sin(now * 0.007);
          ctx.strokeStyle = "#fb7185";
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(sx, sy, 10 + pulse * 8, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const dragRef = useRef({ active: false, lastX: 0, lastY: 0, moved: false });

  const pickAt = useCallback(
    (clientX: number, clientY: number): DcIrProbeReading | null => {
      const container = containerRef.current;
      if (!container || !layer) return null;
      const rect = container.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const { toScreen, toWorld } = computeBaseFit(rect.width, rect.height);

      if (showVias) {
        for (const v of result.vias) {
          if (layer.layerIndex < v.startLayer || layer.layerIndex > v.endLayer) continue;
          const [vx, vy] = toScreen(v.xMm, v.yMm);
          if (Math.hypot(vx - sx, vy - sy) <= 10) {
            return {
              kind: "via",
              layerName: `${v.startLayerName}→${v.endLayerName}`,
              xMm: v.xMm,
              yMm: v.yMm,
              voltageV: result.summary.nominalVoltageV - v.voltageDropMv / 1000,
              dropMv: v.voltageDropMv,
              jMag: v.currentA,
              tempRiseC: v.tempRiseC,
              via: v
            };
          }
        }
      }

      const [wx, wy] = toWorld(sx, sy);
      const ix = Math.floor((wx - result.originXMm) / result.pitchMm);
      const iy = Math.floor((wy - result.originYMm) / result.pitchMm);
      if (ix < 0 || ix >= result.nx || iy < 0 || iy >= result.ny) return null;
      const idx = iy * result.nx + ix;
      if (layer.mask[idx] !== 1) return null;
      return {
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
      };
    },
    [computeBaseFit, layer, result, showVias]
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
        "relative flex-1 min-h-[340px] w-full select-none overflow-hidden border border-border bg-[#0b1019]",
        SHADCN_PANEL_RADIUS
      )}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { active: true, lastX: e.clientX, lastY: e.clientY, moved: false };
      }}
      onPointerMove={(e) => {
        const dr = dragRef.current;
        if (dr.active) {
          const dx = e.clientX - dr.lastX;
          const dy = e.clientY - dr.lastY;
          if (Math.hypot(dx, dy) > 2) dr.moved = true;
          dr.lastX = e.clientX;
          dr.lastY = e.clientY;
          viewRef.current.panX += dx;
          viewRef.current.panY += dy;
          return;
        }
        setProbe(pickAt(e.clientX, e.clientY));
      }}
      onPointerUp={(e) => {
        const dr = dragRef.current;
        dr.active = false;
        if (!dr.moved) {
          const hit = pickAt(e.clientX, e.clientY);
          if (hit?.kind === "via" && hit.via) {
            onSelectVia(hit.via);
          }
        }
      }}
      onPointerLeave={() => {
        dragRef.current.active = false;
        setProbe(null);
      }}
      onDoubleClick={(e) => {
        const hit = pickAt(e.clientX, e.clientY);
        if (!hit) return;
        if (hit.kind === "via" && hit.via) {
          onFocusPoint(hit.via.xMm, hit.via.yMm, hit.via.startLayerName);
        } else {
          onFocusPoint(hit.xMm, hit.yMm, hit.layerName);
        }
      }}
      onWheel={(e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.9 : 1.12;
        viewRef.current.zoom = Math.max(0.4, Math.min(14, viewRef.current.zoom * factor));
      }}
    >
      <canvas ref={canvasRef} className="block h-full w-full cursor-crosshair" />

      {/* Top-Left Layer Badge & Reset */}
      <div className="absolute left-2.5 top-2.5 flex items-center gap-1 rounded-md border border-white/10 bg-slate-950/75 p-1 backdrop-blur-sm">
        <Badge variant="secondary" className="bg-sky-500/20 text-sky-200 border-sky-400/30 font-mono text-[10px]">
          {layer ? `L${layer.layerIndex + 1} ${layer.layerName}` : "-"}
        </Badge>
        <Button
          size="icon-xs"
          variant="ghost"
          className="text-slate-200 hover:bg-white/10 hover:text-white"
          onClick={() => {
            viewRef.current = { zoom: 1, panX: 0, panY: 0 };
          }}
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

      {/* Right Scientific Colorbar */}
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
          <div className="h-36 w-3 rounded-[3px] border border-white/20" style={{ background: colorbarBg }} />
        </div>
      </div>

      {/* Bottom Probe HUD */}
      <div className="pointer-events-none absolute bottom-2.5 left-1/2 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-md border border-white/10 bg-slate-950/85 px-3 py-1.5 text-[11px] text-slate-200 backdrop-blur-sm">
        {probe ? (
          <>
            <Badge variant="secondary" className="bg-sky-500/20 text-sky-200 border-sky-400/30 font-mono text-[10px]">
              {probe.kind === "via" ? probe.via?.id : probe.layerName}
            </Badge>
            <span className="font-mono text-slate-400">
              ({probe.xMm.toFixed(1)}, {probe.yMm.toFixed(1)}) mm
            </span>
            {probe.kind === "via" && probe.via ? (
              <span className="font-mono font-semibold text-amber-300">
                {probe.via.currentA.toFixed(2)} A ({probe.via.utilizationPct.toFixed(0)}% IPC)
              </span>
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
          <span className="text-slate-400">{t("viewport.hint2d")}</span>
        )}
      </div>
    </div>
  );
}
