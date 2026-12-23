import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState
} from "react";

import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { SHADCN_CONTROL_RADIUS, SHADCN_PANEL_RADIUS } from "@/features/boomflow/constants";
import { cn } from "@/lib/utils";

import {
  fmtIbomDim,
  resolveIbomPalette,
  type BatchedTrackLayer,
  type CompiledDrawing,
  type CompiledFootprint,
  type CompiledIbomBoard,
  type CompiledPad,
  type IbomBoardTheme,
  type IbomLayerVisibility,
  type IbomPalette,
  type IbomSide,
  type IbomTrack,
  type IbomViewSide
} from "./ibom-model";

export interface IbomCanvasHandle {
  fitView: () => void;
  zoomBy: (factor: number) => void;
  focusRefdes: (refs: string[]) => void;
}

interface IbomCanvasProps {
  board: CompiledIbomBoard | null;
  loading: boolean;
  loadingLabel?: string;
  errorText: string | null;
  viewSide: IbomViewSide;
  mirrorBack: boolean;
  rotationDeg: number;
  unit: "mm" | "mil";
  isDark: boolean;
  boardTheme: IbomBoardTheme;
  layerVis: IbomLayerVisibility;
  highlightedRefs: Set<string>;
  hoveredRefs: Set<string>;
  placedRefs: Set<string>;
  activeNet: string | null;
  onSelectRefdes: (ref: string | null, opts?: { net?: string | null; doubleClick?: boolean }) => void;
  onSelectNet: (net: string | null) => void;
  onHoverRefdes: (ref: string | null) => void;
}

interface CameraState {
  cx: number;
  cy: number;
  scale: number;
}

interface HoverHud {
  side: IbomSide;
  ref?: string;
  val?: string;
  footprint?: string;
  pin?: string;
  net?: string;
  screenX: number;
  screenY: number;
  paneW: number;
  paneH: number;
}

const DEG2RAD = Math.PI / 180;

let scratchCopperCanvas: HTMLCanvasElement | null = null;
let scratchMaskCanvas: HTMLCanvasElement | null = null;

function ensureScratchCanvases(
  w: number,
  h: number
): {
  copper: HTMLCanvasElement;
  cCtx: CanvasRenderingContext2D;
  mask: HTMLCanvasElement;
  mCtx: CanvasRenderingContext2D;
} | null {
  if (typeof document === "undefined" || w <= 0 || h <= 0) return null;
  if (!scratchCopperCanvas) scratchCopperCanvas = document.createElement("canvas");
  if (!scratchMaskCanvas) scratchMaskCanvas = document.createElement("canvas");
  if (scratchCopperCanvas.width !== w || scratchCopperCanvas.height !== h) {
    scratchCopperCanvas.width = w;
    scratchCopperCanvas.height = h;
  }
  if (scratchMaskCanvas.width !== w || scratchMaskCanvas.height !== h) {
    scratchMaskCanvas.width = w;
    scratchMaskCanvas.height = h;
  }
  const cCtx = scratchCopperCanvas.getContext("2d");
  const mCtx = scratchMaskCanvas.getContext("2d");
  if (!cCtx || !mCtx) return null;
  return { copper: scratchCopperCanvas, cCtx, mask: scratchMaskCanvas, mCtx };
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawPadShape(ctx: CanvasRenderingContext2D, pad: CompiledPad) {
  const [w, h] = pad.size;
  if (pad.path2d) {
    ctx.fill(pad.path2d, "evenodd");
    return;
  }
  const shape = (pad.shape || "rect").toLowerCase();
  if (shape === "circle") {
    const r = Math.max(w, h) * 0.5;
    if (r > 0.001) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }
  if (shape === "oval") {
    const r = Math.min(w, h) * 0.5;
    drawRoundedRectPath(ctx, -w / 2, -h / 2, w, h, r);
    ctx.fill();
    return;
  }
  if (shape === "roundrect") {
    const r = pad.radius ?? Math.min(w, h) * 0.25;
    drawRoundedRectPath(ctx, -w / 2, -h / 2, w, h, r);
    ctx.fill();
    return;
  }
  if (shape === "polygon" && pad.polygons && pad.polygons.length > 0) {
    ctx.beginPath();
    for (const poly of pad.polygons) {
      if (poly.length < 2) continue;
      ctx.moveTo(poly[0][0], poly[0][1]);
      for (let i = 1; i < poly.length; i++) {
        ctx.lineTo(poly[i][0], poly[i][1]);
      }
      ctx.closePath();
    }
    ctx.fill("evenodd");
    return;
  }
  if (w > 0.001 && h > 0.001) {
    ctx.fillRect(-w / 2, -h / 2, w, h);
  }
}

function strokePadOutline(ctx: CanvasRenderingContext2D, pad: CompiledPad, lineWidth: number) {
  ctx.lineWidth = lineWidth;
  if (pad.path2d) {
    ctx.stroke(pad.path2d);
    return;
  }
  const [w, h] = pad.size;
  const shape = (pad.shape || "rect").toLowerCase();
  if (shape === "circle") {
    const r = Math.max(w, h) * 0.5;
    if (r > 0.001) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    return;
  }
  if (shape === "oval" || shape === "roundrect") {
    const r = shape === "oval" ? Math.min(w, h) * 0.5 : (pad.radius ?? Math.min(w, h) * 0.25);
    drawRoundedRectPath(ctx, -w / 2, -h / 2, w, h, r);
    ctx.stroke();
    return;
  }
  if (w > 0.001 && h > 0.001) {
    ctx.strokeRect(-w / 2, -h / 2, w, h);
  }
}

function drawPadDrill(ctx: CanvasRenderingContext2D, pad: CompiledPad, drillColor: string) {
  if (!pad.drillsize) return;
  const [dw, dh] = pad.drillsize;
  if (dw <= 0.001 && dh <= 0.001) return;
  const ox = pad.offset?.[0] ?? 0;
  const oy = pad.offset?.[1] ?? 0;
  ctx.fillStyle = drillColor;
  if (pad.drillshape === "oblong" && dw > 0.001 && dh > 0.001) {
    drawRoundedRectPath(ctx, ox - dw / 2, oy - dh / 2, dw, dh, Math.min(dw, dh) / 2);
    ctx.fill();
  } else {
    const r = Math.max(dw, dh) * 0.5;
    if (r > 0.001) {
      ctx.beginPath();
      ctx.arc(ox, oy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawDrawingItem(
  ctx: CanvasRenderingContext2D,
  d: CompiledDrawing,
  color: string,
  minStrokeMm: number
) {
  if (d.path2d) {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (d.filled) {
      ctx.fill(d.path2d, d.fillrule === "nonzero" ? "nonzero" : "evenodd");
    } else {
      ctx.lineWidth = Math.max(minStrokeMm, d.thickness ?? d.width ?? 0.12);
      ctx.stroke(d.path2d);
    }
    return;
  }

  if (d.text && d.pos) {
    const h = Math.max(0.25, d.height || 0.9);
    ctx.save();
    ctx.translate(d.pos[0], d.pos[1]);
    ctx.rotate(-(d.angle || 0) * DEG2RAD);
    if (d.attr?.includes("mirrored")) {
      ctx.scale(-1, 1);
    }
    ctx.fillStyle = color;
    ctx.font = `600 ${h.toFixed(3)}px ui-monospace, SFMono-Regular, Consolas, monospace`;
    const jx = d.justify?.[0] ?? 0;
    ctx.textAlign = jx < 0 ? "left" : jx > 0 ? "right" : "center";
    ctx.textBaseline = "bottom";
    ctx.fillText(d.text, 0, 0);
    ctx.restore();
    return;
  }

  const lw = Math.max(minStrokeMm, d.width || 0.12);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (d.type) {
    case "segment": {
      if (!d.start || !d.end) return;
      ctx.beginPath();
      ctx.moveTo(d.start[0], d.start[1]);
      ctx.lineTo(d.end[0], d.end[1]);
      ctx.stroke();
      break;
    }
    case "circle": {
      if (!d.start || !d.radius) return;
      ctx.beginPath();
      ctx.arc(d.start[0], d.start[1], d.radius, 0, Math.PI * 2);
      if (d.filled) ctx.fill();
      else ctx.stroke();
      break;
    }
    case "arc": {
      if (!d.start || !d.radius) return;
      const sa = (d.startangle ?? 0) * DEG2RAD;
      const ea = (d.endangle ?? 360) * DEG2RAD;
      ctx.beginPath();
      ctx.arc(d.start[0], d.start[1], d.radius, sa, ea, false);
      ctx.stroke();
      break;
    }
    case "rect": {
      if (!d.start || !d.end) return;
      const x = Math.min(d.start[0], d.end[0]);
      const y = Math.min(d.start[1], d.end[1]);
      const w = Math.abs(d.end[0] - d.start[0]);
      const h = Math.abs(d.end[1] - d.start[1]);
      if (d.filled) ctx.fillRect(x, y, w, h);
      else ctx.strokeRect(x, y, w, h);
      break;
    }
    case "polygon": {
      if (!d.polygons || d.polygons.length === 0) return;
      ctx.beginPath();
      for (const poly of d.polygons) {
        if (poly.length < 2) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
        ctx.closePath();
      }
      if (d.filled) ctx.fill("evenodd");
      else ctx.stroke();
      break;
    }
  }
}

function drawTrackItem(
  ctx: CanvasRenderingContext2D,
  t: IbomTrack,
  color: string,
  drillColor: string,
  minStrokeMm: number,
  untentedViaColor?: string
) {
  const lw = Math.max(minStrokeMm, t.width || 0.15);
  if (t.center && t.radius) {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(
      t.center[0],
      t.center[1],
      t.radius,
      (t.startangle ?? 0) * DEG2RAD,
      (t.endangle ?? 360) * DEG2RAD,
      false
    );
    ctx.stroke();
    return;
  }
  if (!t.start || !t.end) return;
  const isVia =
    Math.abs(t.start[0] - t.end[0]) < 1e-4 && Math.abs(t.start[1] - t.end[1]) < 1e-4;
  if (isVia) {
    const r = Math.max(minStrokeMm, lw * 0.5);
    ctx.fillStyle = t.sm && untentedViaColor ? untentedViaColor : color;
    ctx.beginPath();
    ctx.arc(t.start[0], t.start[1], r, 0, Math.PI * 2);
    ctx.fill();
    if (t.drillsize && t.drillsize > 0.001) {
      ctx.fillStyle = drillColor;
      ctx.beginPath();
      ctx.arc(t.start[0], t.start[1], t.drillsize * 0.5, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(t.start[0], t.start[1]);
  ctx.lineTo(t.end[0], t.end[1]);
  ctx.stroke();
}

function drawBatchedTracks(
  ctx: CanvasRenderingContext2D,
  batched: BatchedTrackLayer,
  color: string,
  drillColor: string,
  minStrokeMm: number,
  untentedViaColor?: string
) {
  ctx.strokeStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const bucket of batched.widthBuckets) {
    ctx.lineWidth = Math.max(minStrokeMm, bucket.width);
    ctx.stroke(bucket.path);
  }
  if (untentedViaColor) {
    if (batched.tentedViaPads) {
      ctx.fillStyle = color;
      ctx.fill(batched.tentedViaPads);
    }
    if (batched.untentedViaPads) {
      ctx.fillStyle = untentedViaColor;
      ctx.fill(batched.untentedViaPads);
    }
  } else if (batched.allViaPads) {
    ctx.fillStyle = color;
    ctx.fill(batched.allViaPads);
  }
  if (batched.viaDrills) {
    ctx.fillStyle = drillColor;
    ctx.fill(batched.viaDrills);
  }
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function drawGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cam: CameraState,
  unit: "mm" | "mil",
  gridColor: string
) {
  const unitMm = unit === "mil" ? 0.0254 : 1;
  const rawStep = 48 / (cam.scale * unitMm);
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, rawStep))));
  const norm = rawStep / mag;
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
  const stepMm = nice * mag * unitMm;
  const stepPx = stepMm * cam.scale;
  if (stepPx < 14 || !Number.isFinite(stepPx)) return;

  const lMinX = cam.cx - w / (2 * cam.scale);
  const lMaxX = cam.cx + w / (2 * cam.scale);
  const lMinY = cam.cy - h / (2 * cam.scale);
  const lMaxY = cam.cy + h / (2 * cam.scale);

  const startX = Math.floor(lMinX / stepMm) * stepMm;
  const startY = Math.floor(lMinY / stepMm) * stepMm;

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = startX; x <= lMaxX; x += stepMm) {
    const sx = Math.round(w / 2 + (x - cam.cx) * cam.scale) + 0.5;
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, h);
  }
  for (let y = startY; y <= lMaxY; y += stepMm) {
    const sy = Math.round(h / 2 + (y - cam.cy) * cam.scale) + 0.5;
    ctx.moveTo(0, sy);
    ctx.lineTo(w, sy);
  }
  ctx.stroke();
}

function renderSideCanvas(
  ctx: CanvasRenderingContext2D,
  viewW: number,
  viewH: number,
  dpr: number,
  board: CompiledIbomBoard,
  side: IbomSide,
  mirrorBack: boolean,
  rotationDeg: number,
  cam: CameraState,
  unit: "mm" | "mil",
  pal: IbomPalette,
  layerVis: IbomLayerVisibility,
  highlightedRefs: Set<string>,
  hoveredRefs: Set<string>,
  placedRefs: Set<string>,
  activeNet: string | null,
  localHoverRef: string | null
) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = pal.canvasBg;
  ctx.fillRect(0, 0, viewW, viewH);

  drawGrid(ctx, viewW, viewH, cam, unit, pal.grid);

  const bcx = (board.bbox.minx + board.bbox.maxx) * 0.5;
  const bcy = (board.bbox.miny + board.bbox.maxy) * 0.5;
  const flipSign = side === "B" && mirrorBack ? -1 : 1;
  const rotRad = rotationDeg * DEG2RAD;
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);

  const worldToScreen = (wx: number, wy: number): [number, number] => {
    const dx = (wx - bcx) * flipSign;
    const dy = wy - bcy;
    const lx = dx * cosR - dy * sinR;
    const ly = dx * sinR + dy * cosR;
    return [viewW * 0.5 + (lx - cam.cx) * cam.scale, viewH * 0.5 + (ly - cam.cy) * cam.scale];
  };

  const hasSpotlight =
    layerVis.dimOthers &&
    (highlightedRefs.size > 0 || Boolean(activeNet));
  const bgAlpha = hasSpotlight ? 0.34 : 1.0;
  const minStrokeMm = 0.8 / Math.max(0.5, cam.scale);

  ctx.save();
  ctx.translate(viewW * 0.5 - cam.cx * cam.scale, viewH * 0.5 - cam.cy * cam.scale);
  ctx.scale(cam.scale, cam.scale);
  ctx.rotate(rotRad);
  ctx.scale(flipSign, 1);
  ctx.translate(-bcx, -bcy);

  // 1. PCB Substrate backdrop (clipped to true board outline & cutouts without expensive shadowBlur)
  ctx.save();
  ctx.fillStyle = pal.boardFill;
  if (board.boardOutlinePath) {
    ctx.fill(board.boardOutlinePath, "evenodd");
    ctx.strokeStyle = "rgba(0, 0, 0, 0.14)";
    ctx.lineWidth = Math.max(minStrokeMm * 2, 0.18);
    ctx.stroke(board.boardOutlinePath);
  } else {
    ctx.fillRect(
      board.bbox.minx,
      board.bbox.miny,
      board.bbox.maxx - board.bbox.minx,
      board.bbox.maxy - board.bbox.miny
    );
  }
  ctx.restore();

  // 2. Copper Zones
  if (layerVis.zones) {
    const zones = board.zones[side];
    for (const z of zones) {
      const isNetHl = Boolean(activeNet && z.net === activeNet);
      ctx.save();
      ctx.globalAlpha = isNetHl ? 1.0 : bgAlpha;
      ctx.fillStyle = isNetHl ? pal.netHighlightZone : pal.zone;
      if (z.path2d) {
        ctx.fill(z.path2d, z.fillrule === "nonzero" ? "nonzero" : "evenodd");
      } else if (z.polygons && z.polygons.length > 0) {
        ctx.beginPath();
        for (const poly of z.polygons) {
          if (poly.length < 2) continue;
          ctx.moveTo(poly[0][0], poly[0][1]);
          for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0], poly[i][1]);
          ctx.closePath();
        }
        ctx.fill(z.fillrule === "nonzero" ? "nonzero" : "evenodd");
      }
      ctx.restore();
    }
  }

  // 3. Copper Tracks & Vias (pre-batched by width for 60fps rendering)
  const batchedTracks = board.batchedTracks[side];
  if (layerVis.tracks) {
    ctx.save();
    ctx.globalAlpha = bgAlpha;
    drawBatchedTracks(
      ctx,
      batchedTracks,
      pal.track,
      pal.drill,
      minStrokeMm,
      layerVis.soldermask ? pal.exposedCopper : undefined
    );
    ctx.restore();

    if (activeNet) {
      const netTracks = batchedTracks.byNet.get(activeNet);
      if (netTracks && netTracks.length > 0) {
        for (const t of netTracks) {
          drawTrackItem(ctx, t, pal.netHighlight, pal.drill, minStrokeMm * 1.25);
        }
      }
    }
  }

  // 3.5. Solder Mask Openings & Exposed Copper (e.g. board-edge exposed copper ring)
  const smDrawings = board.drawings.soldermask[side];
  if (layerVis.soldermask && smDrawings.length > 0) {
    // Bare FR4 tint where solder mask is removed
    ctx.save();
    ctx.globalAlpha = bgAlpha;
    for (const d of smDrawings) {
      drawDrawingItem(ctx, d, pal.maskOpeningBg, minStrokeMm);
    }
    ctx.restore();

    // Composite exposed copper (zones + tracks + vias) clipped to union of solder mask openings
    const pxW = Math.round(viewW * dpr);
    const pxH = Math.round(viewH * dpr);
    const scratch = ensureScratchCanvases(pxW, pxH);
    if (scratch) {
      const { copper, cCtx, mask, mCtx } = scratch;
      const applyWorld = (target: CanvasRenderingContext2D) => {
        target.setTransform(dpr, 0, 0, dpr, 0, 0);
        target.translate(viewW * 0.5 - cam.cx * cam.scale, viewH * 0.5 - cam.cy * cam.scale);
        target.scale(cam.scale, cam.scale);
        target.rotate(rotRad);
        target.scale(flipSign, 1);
        target.translate(-bcx, -bcy);
      };

      // Step A: draw union of all solder mask openings (each shape preserves its own evenodd voids)
      mCtx.save();
      mCtx.setTransform(1, 0, 0, 1, 0, 0);
      mCtx.globalCompositeOperation = "source-over";
      mCtx.globalAlpha = 1;
      mCtx.clearRect(0, 0, pxW, pxH);
      applyWorld(mCtx);
      for (const d of smDrawings) {
        drawDrawingItem(mCtx, d, "#ffffff", minStrokeMm);
      }
      mCtx.restore();

      // Step B: draw exposed copper pours + traces + via rings/drills, then mask with destination-in
      cCtx.save();
      cCtx.setTransform(1, 0, 0, 1, 0, 0);
      cCtx.globalCompositeOperation = "source-over";
      cCtx.globalAlpha = 1;
      cCtx.clearRect(0, 0, pxW, pxH);
      applyWorld(cCtx);
      if (layerVis.zones) {
        for (const z of board.zones[side]) {
          const isNetHl = Boolean(activeNet && z.net === activeNet);
          cCtx.fillStyle = isNetHl ? pal.netHighlight : pal.exposedCopper;
          if (z.path2d) {
            cCtx.fill(z.path2d, z.fillrule === "nonzero" ? "nonzero" : "evenodd");
          } else if (z.polygons && z.polygons.length > 0) {
            cCtx.beginPath();
            for (const poly of z.polygons) {
              if (poly.length < 2) continue;
              cCtx.moveTo(poly[0][0], poly[0][1]);
              for (let i = 1; i < poly.length; i++) cCtx.lineTo(poly[i][0], poly[i][1]);
              cCtx.closePath();
            }
            cCtx.fill(z.fillrule === "nonzero" ? "nonzero" : "evenodd");
          }
        }
      }
      if (layerVis.tracks) {
        drawBatchedTracks(cCtx, batchedTracks, pal.exposedCopper, pal.drill, minStrokeMm);
        if (activeNet) {
          const netTracks = batchedTracks.byNet.get(activeNet);
          if (netTracks && netTracks.length > 0) {
            for (const t of netTracks) {
              drawTrackItem(cCtx, t, pal.netHighlight, pal.drill, minStrokeMm * 1.25);
            }
          }
        }
      }
      cCtx.setTransform(1, 0, 0, 1, 0, 0);
      cCtx.globalCompositeOperation = "destination-in";
      cCtx.drawImage(mask, 0, 0);
      cCtx.restore();

      // Step C: blit masked exposed copper onto main canvas
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = bgAlpha;
      ctx.drawImage(copper, 0, 0);
      ctx.restore();
    }
  }

  // 4. Fabrication / Assembly layer
  if (layerVis.fabrication) {
    ctx.save();
    ctx.globalAlpha = bgAlpha;
    for (const d of board.drawings.fabrication[side]) {
      if (d.isRef && !layerVis.refDes) continue;
      if (d.isVal && !layerVis.values) continue;
      drawDrawingItem(ctx, d, pal.fab, minStrokeMm);
    }
    ctx.restore();
  }

  // 5. Silkscreen layer (board logos, text shapes with voids, package outlines & RefDes)
  if (layerVis.silkscreen) {
    ctx.save();
    ctx.globalAlpha = bgAlpha;
    for (const d of board.drawings.silkscreen[side]) {
      if (d.isRef && !layerVis.refDes) continue;
      if (d.isVal && !layerVis.values) continue;
      drawDrawingItem(ctx, d, pal.silk, minStrokeMm);
    }
    ctx.restore();
  }

  // 6. Placed tint & Default/Highlighted Footprint BBoxes + Pads
  const highlightedFpsOnSide: CompiledFootprint[] = [];
  const hoveredFpsOnSide: CompiledFootprint[] = [];

  for (const fp of board.footprints) {
    const isHl = highlightedRefs.has(fp.ref);
    const isHov = hoveredRefs.has(fp.ref) || localHoverRef === fp.ref;
    const isPlaced = placedRefs.has(fp.ref);
    const isOnSide = fp.layer === side;

    if (isOnSide && (isHl || isHov)) {
      if (isHl) highlightedFpsOnSide.push(fp);
      if (isHov) hoveredFpsOnSide.push(fp);
    }

    // Subtle placed overlay on footprint bbox
    if (isOnSide && isPlaced && !isHl && layerVis.showBbox) {
      ctx.save();
      ctx.translate(fp.bbox.pos[0], fp.bbox.pos[1]);
      ctx.rotate(-(fp.bbox.angle || 0) * DEG2RAD);
      ctx.fillStyle = pal.placedTint;
      ctx.fillRect(fp.bbox.relpos[0], fp.bbox.relpos[1], fp.bbox.size[0], fp.bbox.size[1]);
      ctx.restore();
    }

    if (!layerVis.pads) continue;

    for (const pad of fp.pads) {
      if (!pad.layers.includes(side)) continue;
      const isNetPad = Boolean(activeNet && pad.net === activeNet);
      const padBright = isHl || isHov || isNetPad;

      ctx.save();
      ctx.globalAlpha = padBright ? 1.0 : bgAlpha;
      ctx.translate(pad.pos[0], pad.pos[1]);
      ctx.rotate(-(pad.angle || 0) * DEG2RAD);

      if (isHl) {
        ctx.fillStyle = pal.highlightPad;
      } else if (isNetPad) {
        ctx.fillStyle = pal.netHighlight;
      } else if (isHov) {
        ctx.fillStyle = pal.hoverStroke;
      } else {
        ctx.fillStyle = pad.type === "th" ? pal.padTh : pal.padSmd;
      }
      drawPadShape(ctx, pad);

      if (layerVis.highlightPin1 && pad.pin1) {
        ctx.strokeStyle = pal.padPin1Stroke;
        strokePadOutline(ctx, pad, Math.max(minStrokeMm * 1.5, 0.08));
      }

      drawPadDrill(ctx, pad, pal.drill);
      ctx.restore();
    }
  }

  // Draw highlighted footprint bboxes cleanly above pads
  if (layerVis.showBbox) {
    for (const fp of highlightedFpsOnSide) {
      ctx.save();
      ctx.translate(fp.bbox.pos[0], fp.bbox.pos[1]);
      ctx.rotate(-(fp.bbox.angle || 0) * DEG2RAD);
      ctx.fillStyle = pal.highlightFill;
      ctx.strokeStyle = pal.highlightStroke;
      ctx.lineWidth = Math.max(minStrokeMm * 2.2, 0.14);
      ctx.fillRect(fp.bbox.relpos[0], fp.bbox.relpos[1], fp.bbox.size[0], fp.bbox.size[1]);
      ctx.strokeRect(fp.bbox.relpos[0], fp.bbox.relpos[1], fp.bbox.size[0], fp.bbox.size[1]);
      ctx.restore();
    }
    for (const fp of hoveredFpsOnSide) {
      if (highlightedRefs.has(fp.ref)) continue;
      ctx.save();
      ctx.translate(fp.bbox.pos[0], fp.bbox.pos[1]);
      ctx.rotate(-(fp.bbox.angle || 0) * DEG2RAD);
      ctx.strokeStyle = pal.hoverStroke;
      ctx.lineWidth = Math.max(minStrokeMm * 2, 0.12);
      ctx.setLineDash([minStrokeMm * 4, minStrokeMm * 2.5]);
      ctx.strokeRect(fp.bbox.relpos[0], fp.bbox.relpos[1], fp.bbox.size[0], fp.bbox.size[1]);
      ctx.restore();
    }
  }

  // 7. Board Outline & Cutouts
  if (layerVis.edges) {
    for (const edge of board.edges) {
      drawDrawingItem(ctx, edge, pal.edge, Math.max(minStrokeMm * 1.4, 0.12));
    }
  }

  ctx.restore();

  // 8. Upright Screen-Space RefDes Callout Badges with collision avoidance
  const badgeFps = highlightedFpsOnSide.slice(0, 60);
  if (badgeFps.length > 0) {
    ctx.save();
    ctx.font = "700 11px ui-monospace, SFMono-Regular, Consolas, monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const placedBadges: Array<[number, number, number, number]> = [];
    const collides = (x0: number, y0: number, x1: number, y1: number) =>
      placedBadges.some(([a0, b0, a1, b1]) => x0 < a1 + 3 && x1 + 3 > a0 && y0 < b1 + 3 && y1 + 3 > b0);
    for (const fp of badgeFps) {
      const [sx, sy] = worldToScreen(
        (fp.worldBb[0] + fp.worldBb[2]) * 0.5,
        (fp.worldBb[1] + fp.worldBb[3]) * 0.5
      );
      if (sx < -40 || sy < -30 || sx > viewW + 40 || sy > viewH + 30) continue;
      const label = fp.ref;
      const tw = ctx.measureText(label).width;
      const bw = tw + 10;
      const bh = 18;
      const bx = sx - bw / 2;
      let by = sy - bh - 8;
      let attachY = by + bh;
      if (badgeFps.length > 1 && collides(bx, by, bx + bw, by + bh)) {
        const altY = sy + 8;
        if (!collides(bx, altY, bx + bw, altY + bh)) {
          by = altY;
          attachY = altY;
        } else {
          continue;
        }
      }
      placedBadges.push([bx, by, bx + bw, by + bh]);
      // Leader pin dot
      ctx.fillStyle = pal.highlightStroke;
      ctx.beginPath();
      ctx.arc(sx, sy, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx, attachY);
      ctx.strokeStyle = pal.highlightStroke;
      ctx.lineWidth = 1.2;
      ctx.stroke();

      drawRoundedRectPath(ctx, bx, by, bw, bh, 4);
      ctx.fillStyle = pal.badgeBg;
      ctx.fill();
      ctx.strokeStyle = pal.highlightStroke;
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.fillStyle = pal.badgeText;
      ctx.fillText(label, sx, by + bh / 2 + 0.5);
    }
    ctx.restore();
  }
}

export const IbomCanvas = memo(forwardRef<IbomCanvasHandle, IbomCanvasProps>(function IbomCanvas(
  {
    board,
    loading,
    loadingLabel,
    errorText,
    viewSide,
    mirrorBack,
    rotationDeg,
    unit,
    isDark,
    boardTheme,
    layerVis,
    highlightedRefs,
    hoveredRefs,
    placedRefs,
    activeNet,
    onSelectRefdes,
    onSelectNet,
    onHoverRefdes
  },
  ref
) {
  const frontHostRef = useRef<HTMLDivElement | null>(null);
  const backHostRef = useRef<HTMLDivElement | null>(null);
  const frontCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const backCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const camsRef = useRef<Record<IbomSide, CameraState>>({
    F: { cx: 0, cy: 0, scale: 5 },
    B: { cx: 0, cy: 0, scale: 5 }
  });
  const sizesRef = useRef<Record<IbomSide, { w: number; h: number }>>({
    F: { w: 400, h: 300 },
    B: { w: 400, h: 300 }
  });
  const dragRef = useRef<{
    side: IbomSide;
    startX: number;
    startY: number;
    startCx: number;
    startCy: number;
    moved: boolean;
  } | null>(null);
  const rafRef = useRef<number | null>(null);
  const drawNowRef = useRef<() => void>(() => {});

  const [cursorInfo, setCursorInfo] = useState<{ x: number; y: number; side: IbomSide } | null>(null);
  const [zoomPct, setZoomPct] = useState(100);
  const [hoverHud, setHoverHud] = useState<HoverHud | null>(null);
  const localHoverRef = useRef<string | null>(null);

  const pal = resolveIbomPalette(boardTheme, isDark);

  const computeFitCamera = useCallback(
    (side: IbomSide): CameraState => {
      if (!board) return { cx: 0, cy: 0, scale: 5 };
      const host = side === "F" ? frontHostRef.current : backHostRef.current;
      if (host && host.clientWidth > 4 && host.clientHeight > 4) {
        sizesRef.current[side] = { w: host.clientWidth, h: host.clientHeight };
      }
      const sz = sizesRef.current[side];
      const w = Math.max(80, sz.w);
      const h = Math.max(80, sz.h);
      const bcx = (board.bbox.minx + board.bbox.maxx) * 0.5;
      const bcy = (board.bbox.miny + board.bbox.maxy) * 0.5;
      const flipSign = side === "B" && mirrorBack ? -1 : 1;
      const rad = rotationDeg * DEG2RAD;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);

      const corners: Array<[number, number]> = [
        [board.bbox.minx, board.bbox.miny],
        [board.bbox.maxx, board.bbox.miny],
        [board.bbox.maxx, board.bbox.maxy],
        [board.bbox.minx, board.bbox.maxy]
      ];
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [wx, wy] of corners) {
        const dx = (wx - bcx) * flipSign;
        const dy = wy - bcy;
        const lx = dx * cosR - dy * sinR;
        const ly = dx * sinR + dy * cosR;
        if (lx < minX) minX = lx;
        if (lx > maxX) maxX = lx;
        if (ly < minY) minY = ly;
        if (ly > maxY) maxY = ly;
      }
      const spanX = Math.max(1, maxX - minX);
      const spanY = Math.max(1, maxY - minY);
      const scale = Math.min((w * 0.88) / spanX, (h * 0.88) / spanY);
      return {
        cx: (minX + maxX) * 0.5,
        cy: (minY + maxY) * 0.5,
        scale: Math.max(0.2, Math.min(200, scale))
      };
    },
    [board, mirrorBack, rotationDeg]
  );

  const drawNow = useCallback(() => {
    if (!board) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    const paintOne = (side: IbomSide, host: HTMLDivElement | null, canvas: HTMLCanvasElement | null) => {
      if (!canvas) return;
      if (host && host.clientWidth > 4 && host.clientHeight > 4) {
        sizesRef.current[side] = { w: host.clientWidth, h: host.clientHeight };
      }
      const { w, h } = sizesRef.current[side];
      if (w <= 4 || h <= 4) return;
      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      renderSideCanvas(
        ctx,
        w,
        h,
        dpr,
        board,
        side,
        mirrorBack,
        rotationDeg,
        camsRef.current[side],
        unit,
        pal,
        layerVis,
        highlightedRefs,
        hoveredRefs,
        placedRefs,
        activeNet,
        localHoverRef.current
      );
    };

    if (viewSide === "F" || viewSide === "FB") {
      paintOne("F", frontHostRef.current, frontCanvasRef.current);
    }
    if (viewSide === "B" || viewSide === "FB") {
      paintOne("B", backHostRef.current, backCanvasRef.current);
    }
  }, [
    board,
    viewSide,
    mirrorBack,
    rotationDeg,
    unit,
    pal,
    layerVis,
    highlightedRefs,
    hoveredRefs,
    placedRefs,
    activeNet
  ]);

  useEffect(() => {
    drawNowRef.current = drawNow;
  }, [drawNow]);

  const scheduleDraw = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      drawNowRef.current();
    });
  }, []);

  const fitAll = useCallback(() => {
    camsRef.current.F = computeFitCamera("F");
    camsRef.current.B = computeFitCamera("B");
    const primary: IbomSide = viewSide === "B" ? "B" : "F";
    setZoomPct(Math.round((camsRef.current[primary].scale / 5) * 100));
    scheduleDraw();
  }, [computeFitCamera, viewSide, scheduleDraw]);

  useImperativeHandle(
    ref,
    () => ({
      fitView: () => fitAll(),
      zoomBy: (factor: number) => {
        for (const side of ["F", "B"] as IbomSide[]) {
          camsRef.current[side].scale = Math.max(
            0.2,
            Math.min(240, camsRef.current[side].scale * factor)
          );
        }
        const primary: IbomSide = viewSide === "B" ? "B" : "F";
        setZoomPct(Math.round((camsRef.current[primary].scale / 5) * 100));
        scheduleDraw();
      },
      focusRefdes: (refs: string[]) => {
        if (!board || refs.length === 0) return;
        const bcx = (board.bbox.minx + board.bbox.maxx) * 0.5;
        const bcy = (board.bbox.miny + board.bbox.maxy) * 0.5;
        const rad = rotationDeg * DEG2RAD;
        const cosR = Math.cos(rad);
        const sinR = Math.sin(rad);

        for (const side of ["F", "B"] as IbomSide[]) {
          const fps = refs
            .map((r) => board.fpByRef.get(r))
            .filter((fp): fp is CompiledFootprint => Boolean(fp && fp.layer === side));
          if (fps.length === 0) continue;

          const flipSign = side === "B" && mirrorBack ? -1 : 1;
          let minX = Infinity;
          let maxX = -Infinity;
          let minY = Infinity;
          let maxY = -Infinity;
          for (const fp of fps) {
            const pts: Array<[number, number]> = [
              [fp.worldBb[0], fp.worldBb[1]],
              [fp.worldBb[2], fp.worldBb[1]],
              [fp.worldBb[2], fp.worldBb[3]],
              [fp.worldBb[0], fp.worldBb[3]]
            ];
            for (const [wx, wy] of pts) {
              const dx = (wx - bcx) * flipSign;
              const dy = wy - bcy;
              const lx = dx * cosR - dy * sinR;
              const ly = dx * sinR + dy * cosR;
              if (lx < minX) minX = lx;
              if (lx > maxX) maxX = lx;
              if (ly < minY) minY = ly;
              if (ly > maxY) maxY = ly;
            }
          }
          const sz = sizesRef.current[side];
          const spanX = Math.max(8, (maxX - minX) * 2.4);
          const spanY = Math.max(8, (maxY - minY) * 2.4);
          const fitScale = computeFitCamera(side).scale;
          const targetScale = Math.max(
            fitScale,
            Math.min(45, Math.min(sz.w / spanX, sz.h / spanY))
          );
          camsRef.current[side] = {
            cx: (minX + maxX) * 0.5,
            cy: (minY + maxY) * 0.5,
            scale: targetScale
          };
        }
        const primary: IbomSide = viewSide === "B" ? "B" : "F";
        setZoomPct(Math.round((camsRef.current[primary].scale / 5) * 100));
        scheduleDraw();
      }
    }),
    [board, mirrorBack, rotationDeg, viewSide, computeFitCamera, fitAll, scheduleDraw]
  );

  // Sync ResizeObserver for both canvas hosts
  useEffect(() => {
    const observers: ResizeObserver[] = [];
    const bindHost = (el: HTMLDivElement | null, side: IbomSide) => {
      if (!el) return;
      const sync = () => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        if (w > 4 && h > 4) {
          const prev = sizesRef.current[side];
          const wasEmpty = prev.w <= 4 || prev.h <= 4;
          if (!wasEmpty && prev.w === w && prev.h === h) return;
          sizesRef.current[side] = { w, h };
          if (wasEmpty) {
            camsRef.current[side] = computeFitCamera(side);
          }
          scheduleDraw();
        }
      };
      sync();
      const obs = new ResizeObserver(sync);
      obs.observe(el);
      observers.push(obs);
    };
    bindHost(frontHostRef.current, "F");
    bindHost(backHostRef.current, "B");
    return () => {
      for (const obs of observers) obs.disconnect();
    };
  }, [viewSide, computeFitCamera, scheduleDraw]);

  // Refit automatically when board, viewSide, or rotation changes
  useEffect(() => {
    if (!board) return;
    const id = window.requestAnimationFrame(() => fitAll());
    return () => window.cancelAnimationFrame(id);
  }, [board, viewSide, rotationDeg, mirrorBack, fitAll]);

  // Repaint on visual state changes
  useEffect(() => {
    drawNowRef.current = drawNow;
    scheduleDraw();
  }, [drawNow, scheduleDraw]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const screenToWorld = useCallback(
    (side: IbomSide, sx: number, sy: number): [number, number] => {
      if (!board) return [0, 0];
      const { w, h } = sizesRef.current[side];
      const cam = camsRef.current[side];
      const bcx = (board.bbox.minx + board.bbox.maxx) * 0.5;
      const bcy = (board.bbox.miny + board.bbox.maxy) * 0.5;
      const flipSign = side === "B" && mirrorBack ? -1 : 1;
      const rad = rotationDeg * DEG2RAD;
      const cosR = Math.cos(rad);
      const sinR = Math.sin(rad);

      const lx = cam.cx + (sx - w * 0.5) / cam.scale;
      const ly = cam.cy + (sy - h * 0.5) / cam.scale;
      const dx = lx * cosR + ly * sinR;
      const dy = -lx * sinR + ly * cosR;
      return [bcx + dx * flipSign, bcy + dy];
    },
    [board, mirrorBack, rotationDeg]
  );

  const hitTest = useCallback(
    (
      side: IbomSide,
      wx: number,
      wy: number
    ): { fp: CompiledFootprint | null; pad: CompiledPad | null; net: string | null } => {
      if (!board) return { fp: null, pad: null, net: null };
      const cam = camsRef.current[side];
      const tolMm = Math.max(0.15, 5 / Math.max(0.5, cam.scale));

      // 1. Pad hit (highest precision)
      if (layerVis.pads) {
        let bestDist = Infinity;
        let bestFp: CompiledFootprint | null = null;
        let bestPad: CompiledPad | null = null;
        for (const fp of board.footprints) {
          if (
            wx < fp.worldBb[0] - tolMm ||
            wx > fp.worldBb[2] + tolMm ||
            wy < fp.worldBb[1] - tolMm ||
            wy > fp.worldBb[3] + tolMm
          ) {
            continue;
          }
          for (const pad of fp.pads) {
            if (!pad.layers.includes(side)) continue;
            const d = Math.hypot(wx - pad.pos[0], wy - pad.pos[1]);
            if (d <= pad.hitRadius + tolMm && d < bestDist) {
              bestDist = d;
              bestFp = fp;
              bestPad = pad;
            }
          }
        }
        if (bestFp && bestPad) {
          return { fp: bestFp, pad: bestPad, net: bestPad.net || null };
        }
      }

      // 2. Footprint BBox hit (prefer smallest area component on this side)
      let bestArea = Infinity;
      let hitFp: CompiledFootprint | null = null;
      for (const fp of board.footprints) {
        if (fp.layer !== side) continue;
        const [x0, y0, x1, y1] = fp.worldBb;
        if (wx >= x0 - tolMm * 0.5 && wx <= x1 + tolMm * 0.5 && wy >= y0 - tolMm * 0.5 && wy <= y1 + tolMm * 0.5) {
          const area = Math.max(0.01, (x1 - x0) * (y1 - y0));
          if (area < bestArea) {
            bestArea = area;
            hitFp = fp;
          }
        }
      }
      if (hitFp) {
        return { fp: hitFp, pad: null, net: null };
      }

      // 3. Track / Via hit -> Net highlight
      if (layerVis.tracks) {
        let bestNet: string | null = null;
        let bestDist = Infinity;
        for (const t of board.tracks[side]) {
          if (!t.net) continue;
          const r = Math.max(0.1, (t.width || 0.15) * 0.5) + tolMm;
          let d = Infinity;
          if (t.start && t.end) {
            d = distToSegment(wx, wy, t.start[0], t.start[1], t.end[0], t.end[1]);
          } else if (t.center && t.radius) {
            d = Math.abs(Math.hypot(wx - t.center[0], wy - t.center[1]) - t.radius);
          }
          if (d <= r && d < bestDist) {
            bestDist = d;
            bestNet = t.net;
          }
        }
        if (bestNet) {
          return { fp: null, pad: null, net: bestNet };
        }
      }

      return { fp: null, pad: null, net: null };
    },
    [board, layerVis.pads, layerVis.tracks]
  );

  const handleWheel = useCallback(
    (side: IbomSide, e: React.WheelEvent<HTMLCanvasElement>) => {
      if (!board) return;
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const cam = camsRef.current[side];
      const { w, h } = sizesRef.current[side];
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const nextScale = Math.max(0.2, Math.min(240, cam.scale * factor));
      const lx = cam.cx + (sx - w * 0.5) / cam.scale;
      const ly = cam.cy + (sy - h * 0.5) / cam.scale;
      cam.cx = lx - (sx - w * 0.5) / nextScale;
      cam.cy = ly - (sy - h * 0.5) / nextScale;
      cam.scale = nextScale;
      setZoomPct(Math.round((nextScale / 5) * 100));
      scheduleDraw();
    },
    [board, scheduleDraw]
  );

  const handlePointerDown = useCallback(
    (side: IbomSide, e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!board || (e.button !== 0 && e.button !== 1)) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const cam = camsRef.current[side];
      dragRef.current = {
        side,
        startX: e.clientX,
        startY: e.clientY,
        startCx: cam.cx,
        startCy: cam.cy,
        moved: false
      };
    },
    [board]
  );

  const handlePointerMove = useCallback(
    (side: IbomSide, e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!board) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      const drag = dragRef.current;
      if (drag && drag.side === side) {
        const dxPx = e.clientX - drag.startX;
        const dyPx = e.clientY - drag.startY;
        if (Math.hypot(dxPx, dyPx) > 3) {
          drag.moved = true;
        }
        if (drag.moved) {
          const cam = camsRef.current[side];
          cam.cx = drag.startCx - dxPx / cam.scale;
          cam.cy = drag.startCy - dyPx / cam.scale;
          setHoverHud(null);
          scheduleDraw();
          return;
        }
      }

      const [wx, wy] = screenToWorld(side, sx, sy);
      setCursorInfo({ x: wx, y: -wy, side });

      const hit = hitTest(side, wx, wy);
      const nextRef = hit.fp?.ref ?? null;
      if (localHoverRef.current !== nextRef) {
        localHoverRef.current = nextRef;
        onHoverRefdes(nextRef);
        scheduleDraw();
      }
      if (hit.fp || hit.net) {
        const comp = hit.fp ? board.compByRef.get(hit.fp.ref) : null;
        const paneSz = sizesRef.current[side];
        setHoverHud({
          side,
          ref: hit.fp?.ref,
          val: comp?.val,
          footprint: comp?.footprint,
          pin: hit.pad?.pin,
          net: hit.net || hit.pad?.net || undefined,
          screenX: sx,
          screenY: sy,
          paneW: paneSz.w,
          paneH: paneSz.h
        });
      } else {
        setHoverHud(null);
      }
    },
    [board, screenToWorld, hitTest, onHoverRefdes, scheduleDraw]
  );

  const handlePointerUp = useCallback(
    (side: IbomSide, e: React.PointerEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (!board || !drag || drag.moved) return;

      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const [wx, wy] = screenToWorld(side, sx, sy);
      const hit = hitTest(side, wx, wy);

      if (hit.fp) {
        onSelectRefdes(hit.fp.ref, { net: hit.net || null });
      } else if (hit.net) {
        onSelectNet(hit.net);
      } else {
        onSelectRefdes(null, { net: null });
      }
    },
    [board, screenToWorld, hitTest, onSelectRefdes, onSelectNet]
  );

  const handleDoubleClick = useCallback(
    (side: IbomSide, e: React.MouseEvent<HTMLCanvasElement>) => {
      if (!board) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const [wx, wy] = screenToWorld(side, e.clientX - rect.left, e.clientY - rect.top);
      const hit = hitTest(side, wx, wy);
      if (hit.fp) {
        onSelectRefdes(hit.fp.ref, { net: hit.net || null, doubleClick: true });
      }
    },
    [board, screenToWorld, hitTest, onSelectRefdes]
  );

  const handlePointerLeave = useCallback(() => {
    setHoverHud(null);
    setCursorInfo(null);
    if (localHoverRef.current !== null) {
      localHoverRef.current = null;
      onHoverRefdes(null);
      scheduleDraw();
    }
  }, [onHoverRefdes, scheduleDraw]);

  const sidesToRender: IbomSide[] =
    viewSide === "FB" ? ["F", "B"] : viewSide === "B" ? ["B"] : ["F"];

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {/* Main single or dual split canvas area */}
      <div className="relative flex min-h-0 flex-1 divide-x divide-border">
        {sidesToRender.map((side) => (
          <div
            key={side}
            ref={side === "F" ? frontHostRef : backHostRef}
            className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
          >
            <canvas
              ref={side === "F" ? frontCanvasRef : backCanvasRef}
              className="block h-full w-full cursor-grab active:cursor-grabbing"
              onWheel={(e) => handleWheel(side, e)}
              onPointerDown={(e) => handlePointerDown(side, e)}
              onPointerMove={(e) => handlePointerMove(side, e)}
              onPointerUp={(e) => handlePointerUp(side, e)}
              onDoubleClick={(e) => handleDoubleClick(side, e)}
              onPointerLeave={handlePointerLeave}
            />
            <div
              className={cn(
                "pointer-events-none absolute top-2 left-2 flex items-center gap-1.5 border border-border/70 bg-card/85 px-2 py-0.5 font-mono text-[10px] font-medium backdrop-blur-xs",
                SHADCN_CONTROL_RADIUS
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  side === "F" ? "bg-emerald-500" : "bg-sky-500"
                )}
              />
              <span>
                {side === "F"
                  ? "TOP 正面 (F)"
                  : mirrorBack
                    ? "BOTTOM 背面镜像 (B)"
                    : "BOTTOM 背面 (B)"}
              </span>
            </div>

            {hoverHud && hoverHud.side === side && (
              <div
                className={cn(
                  "pointer-events-none absolute z-20 max-w-60 border border-border/80 bg-popover/95 px-2 py-1 text-[11px] shadow-md backdrop-blur-xs",
                  SHADCN_CONTROL_RADIUS
                )}
                style={{
                  left: Math.min(Math.max(8, hoverHud.screenX + 14), Math.max(8, hoverHud.paneW - 190)),
                  top: Math.min(Math.max(8, hoverHud.screenY + 14), Math.max(8, hoverHud.paneH - 70))
                }}
              >
                {hoverHud.ref && (
                  <div className="flex items-center gap-1.5 font-mono font-semibold text-foreground">
                    <span>{hoverHud.ref}</span>
                    {hoverHud.val && (
                      <span className="truncate font-normal text-muted-foreground">{hoverHud.val}</span>
                    )}
                  </div>
                )}
                {hoverHud.footprint && (
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    {hoverHud.footprint}
                  </div>
                )}
                {(hoverHud.pin || hoverHud.net) && (
                  <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[10px] text-sky-500">
                    {hoverHud.pin && <span>Pin {hoverHud.pin}</span>}
                    {hoverHud.net && <span className="truncate">Net: {hoverHud.net}</span>}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}

        {/* Empty state */}
        {!board && !loading && !errorText && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
            <div
              className={cn(
                "flex max-w-sm flex-col items-center gap-2 border border-dashed border-border bg-card/85 px-6 py-5 text-center backdrop-blur-xs",
                SHADCN_PANEL_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="Map"
                hugeicons="MapsIcon"
                remixicon="RiMap2Line"
                className="size-8 text-muted-foreground/70"
              />
              <div className="text-sm font-medium">尚未载入 PCB 位号图</div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                从当前 Allegro 桥接工程载入，或打开本地 .brd / iBOM .json 文件即可渲染交互位号图。
              </p>
            </div>
          </div>
        )}

        {/* Loading overlay */}
        {loading && (
          <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/75 p-4 backdrop-blur-xs">
            <div
              className={cn(
                "flex max-w-xs flex-col items-center gap-2.5 border border-border bg-card px-5 py-4 text-center shadow-lg",
                SHADCN_PANEL_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="RefreshCw"
                hugeicons="RefreshIcon"
                remixicon="RiRefreshLine"
                className="size-5 animate-spin text-primary"
              />
              <div className="text-xs font-medium">{loadingLabel || "正在从 Allegro 导出 PCB 几何与 BOM 数据..."}</div>
              <div className="text-[11px] text-muted-foreground">
                复杂单板可能需要数秒，首次解析后将自动写入本地缓存
              </div>
            </div>
          </div>
        )}

        {/* Error overlay */}
        {errorText && !loading && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-background/80 p-4">
            <div
              className={cn(
                "max-w-md space-y-1.5 border border-destructive/50 bg-card px-4 py-3 text-xs shadow-sm",
                SHADCN_PANEL_RADIUS
              )}
            >
              <div className="font-medium text-destructive">导出 / 渲染失败</div>
              <div className="leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
                {errorText}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Bottom Status HUD (matching FootprintCanvas aesthetic, strict single-line) */}
      <div className="flex h-6 shrink-0 items-center justify-between gap-2 overflow-hidden border-t border-border bg-card/90 px-2.5 font-mono text-[10px] whitespace-nowrap text-muted-foreground tabular-nums">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
          {cursorInfo ? (
            <span className="shrink-0">
              X {fmtIbomDim(cursorInfo.x, unit)} · Y {fmtIbomDim(cursorInfo.y, unit)} {unit}
            </span>
          ) : (
            <span className="truncate">
              {board
                ? `${fmtIbomDim(board.boardWidthMm, unit, 1)} × ${fmtIbomDim(board.boardHeightMm, unit, 1)} ${unit}`
                : "就绪"}
            </span>
          )}
          {activeNet && (
            <span className="truncate text-sky-500">NET: {activeNet}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="hidden xl:inline">F 适配 · R 旋转 · V 翻面</span>
          <span className="text-foreground">{rotationDeg}°</span>
          <span>{zoomPct}%</span>
        </div>
      </div>
    </div>
  );
}));
