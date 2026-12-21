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
import type {
  SchComponentDiff,
  SchDesignDocument,
  SchDiffResult,
  SchNetDiff,
  SchPage,
  SchPageDiff,
  SchPrimitive,
  SchSymbolDef,
  SchTextLabel
} from "@/features/boomflow/generated";
import { cn } from "@/lib/utils";

export type SchDiffViewMode = "overlay" | "swipe" | "blink" | "side-by-side";

export interface SchDiffCanvasHandle {
  fitView: () => void;
  zoomBy: (factor: number) => void;
  focusBbox: (bb: [number, number, number, number]) => void;
}

interface SchDiffCanvasProps {
  designA: SchDesignDocument | null;
  designB: SchDesignDocument | null;
  diff: SchDiffResult | null;
  pageA: SchPage | null;
  pageB: SchPage | null;
  activePageDiff: SchPageDiff | null;
  viewMode: SchDiffViewMode;
  showUnchanged: boolean;
  showChangeBoxes: boolean;
  showMoveVectors: boolean;
  showPinLabels: boolean;
  isDark: boolean;
  blinkPlaying: boolean;
  blinkIntervalMs: number;
  blinkForceSide: "A" | "B" | null;
  selectedRef: string | null;
  selectedNet: string | null;
  loadingLabel: string | null;
  onSelectRef?: (ref: string | null) => void;
}

interface CameraState {
  cx: number;
  cy: number;
  scale: number;
}

// Module-scoped offscreen buffers for exact pixel XOR overlay compositing
let schBufA: HTMLCanvasElement | null = null;
let schBufB: HTMLCanvasElement | null = null;
let schBufTmp: HTMLCanvasElement | null = null;

function ensureSchBuffers(w: number, h: number) {
  if (typeof document === "undefined" || w <= 0 || h <= 0) return null;
  const resize = (el: HTMLCanvasElement | null): HTMLCanvasElement => {
    const c = el ?? document.createElement("canvas");
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    return c;
  };
  schBufA = resize(schBufA);
  schBufB = resize(schBufB);
  schBufTmp = resize(schBufTmp);
  const ctxA = schBufA.getContext("2d");
  const ctxB = schBufB.getContext("2d");
  const ctxTmp = schBufTmp.getContext("2d");
  if (!ctxA || !ctxB || !ctxTmp) return null;
  return { bufA: schBufA, bufB: schBufB, bufTmp: schBufTmp, ctxA, ctxB, ctxTmp };
}

// =============================================================================
// Placement Transform (exact mirror of Rust PlacementXform / universal-netlist §7.7)
// =============================================================================

function snap10(v: number): number {
  return Math.ceil(v / 10) * 10;
}

function axisExtent(lo: number, hi: number): [number, number] {
  return lo >= 0 ? [0, snap10(lo + hi)] : [lo, lo + snap10(hi - lo)];
}

function orientPt(x0: number, y0: number, rotation: number, mirrored: boolean): [number, number] {
  const x = mirrored ? -x0 : x0;
  const y = y0;
  switch (rotation & 3) {
    case 1:
      return [y, -x];
    case 2:
      return [-x, -y];
    case 3:
      return [-y, x];
    default:
      return [x, y];
  }
}

interface PlacementXform {
  ox: number;
  oy: number;
  rotation: number;
  mirrored: boolean;
}

function buildPlacementXform(
  box: [number, number, number, number],
  locX: number,
  locY: number,
  rotation: number,
  mirrored: boolean
): PlacementXform {
  const x1 = Math.min(box[0], box[2]);
  const x2 = Math.max(box[0], box[2]);
  const y1 = Math.min(box[1], box[3]);
  const y2 = Math.max(box[1], box[3]);
  const [xLo, xHi] = axisExtent(x1, x2);
  const [yLo, yHi] = axisExtent(y1, y2);
  const corners = [
    orientPt(xLo, yLo, rotation, mirrored),
    orientPt(xHi, yLo, rotation, mirrored),
    orientPt(xLo, yHi, rotation, mirrored),
    orientPt(xHi, yHi, rotation, mirrored)
  ];
  const minX = Math.min(corners[0][0], corners[1][0], corners[2][0], corners[3][0]);
  const minY = Math.min(corners[0][1], corners[1][1], corners[2][1], corners[3][1]);
  return { ox: locX - minX, oy: locY - minY, rotation, mirrored };
}

function applyXf(xf: PlacementXform | null, x: number, y: number): [number, number] {
  if (!xf) return [x, y];
  const [rx, ry] = orientPt(x, y, xf.rotation, xf.mirrored);
  return [rx + xf.ox, ry + xf.oy];
}

// =============================================================================
// Schematic Primitive & Page Drawing
// =============================================================================

interface SchPalette {
  paperBg: string;
  border: string;
  part: string;
  pin: string;
  wire: string;
  bus: string;
  junction: string;
  text: string;
  pinText: string;
  connector: string;
  graphic: string;
  noConnect: string;
  block: string;
}

function getPalette(isDark: boolean, monoColor?: string): SchPalette {
  if (monoColor) {
    return {
      paperBg: "transparent",
      border: monoColor,
      part: monoColor,
      pin: monoColor,
      wire: monoColor,
      bus: monoColor,
      junction: monoColor,
      text: monoColor,
      pinText: monoColor,
      connector: monoColor,
      graphic: monoColor,
      noConnect: monoColor,
      block: monoColor
    };
  }
  if (isDark) {
    return {
      paperBg: "#0d1117",
      border: "#334155",
      part: "#e2e8f0",
      pin: "#cbd5e1",
      wire: "#60a5fa",
      bus: "#38bdf8",
      junction: "#93c5fd",
      text: "#f1f5f9",
      pinText: "#94a3b8",
      connector: "#fbbf24",
      graphic: "#94a3b8",
      noConnect: "#f87171",
      block: "#a78bfa"
    };
  }
  return {
    paperBg: "#ffffff",
    border: "#cbd5e1",
    part: "#1e293b",
    pin: "#334155",
    wire: "#1d4ed8",
    bus: "#0284c7",
    junction: "#1d4ed8",
    text: "#0f172a",
    pinText: "#64748b",
    connector: "#b45309",
    graphic: "#475569",
    noConnect: "#dc2626",
    block: "#6d28d9"
  };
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

function drawTextLabel(
  ctx: CanvasRenderingContext2D,
  label: SchTextLabel,
  color: string,
  scale: number
) {
  if (!label.text) return;
  const fs = Math.max(4, label.fontSize || 8.5);
  if (fs * scale < 2.2) return; // Skip unreadable sub-pixel text when zoomed way out
  ctx.save();
  ctx.translate(label.x, label.y);
  const r = label.rotation & 3;
  if (r !== 0) {
    ctx.rotate((-Math.PI / 2) * r);
  }
  ctx.fillStyle = color;
  ctx.font = `500 ${fs.toFixed(1)}px ui-monospace, SFMono-Regular, Consolas, "Microsoft YaHei", sans-serif`;
  ctx.textAlign =
    label.align === "center" ? "center" : label.align === "end" ? "right" : "left";
  ctx.textBaseline = "top";
  const lines = label.text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], 0, i * fs * 1.15);
  }
  ctx.restore();
}

function drawPrimitive(
  ctx: CanvasRenderingContext2D,
  p: SchPrimitive,
  xf: PlacementXform | null,
  color: string,
  minW: number,
  scale: number
) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = Math.max(minW, 1.0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (p.kind) {
    case "line": {
      const [x1, y1] = applyXf(xf, p.x1, p.y1);
      const [x2, y2] = applyXf(xf, p.x2, p.y2);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      break;
    }
    case "rect": {
      const c0 = applyXf(xf, p.x1, p.y1);
      const c1 = applyXf(xf, p.x2, p.y1);
      const c2 = applyXf(xf, p.x2, p.y2);
      const c3 = applyXf(xf, p.x1, p.y2);
      ctx.beginPath();
      ctx.moveTo(c0[0], c0[1]);
      ctx.lineTo(c1[0], c1[1]);
      ctx.lineTo(c2[0], c2[1]);
      ctx.lineTo(c3[0], c3[1]);
      ctx.closePath();
      if (p.filled) ctx.fill();
      ctx.stroke();
      break;
    }
    case "ellipse": {
      const [a, b] = [applyXf(xf, p.x1, p.y1), applyXf(xf, p.x2, p.y2)];
      const cx = (a[0] + b[0]) * 0.5;
      const cy = (a[1] + b[1]) * 0.5;
      const rx = Math.abs(b[0] - a[0]) * 0.5;
      const ry = Math.abs(b[1] - a[1]) * 0.5;
      if (rx < 0.05 && ry < 0.05) break;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(0.1, rx), Math.max(0.1, ry), 0, 0, Math.PI * 2);
      if (p.filled) ctx.fill();
      ctx.stroke();
      break;
    }
    case "arc": {
      const [a, b] = [applyXf(xf, p.x1, p.y1), applyXf(xf, p.x2, p.y2)];
      const [s, e] = [applyXf(xf, p.startX, p.startY), applyXf(xf, p.endX, p.endY)];
      const cx = (a[0] + b[0]) * 0.5;
      const cy = (a[1] + b[1]) * 0.5;
      const rx = Math.abs(b[0] - a[0]) * 0.5;
      const ry = Math.abs(b[1] - a[1]) * 0.5;
      if (rx < 0.1 || ry < 0.1) break;
      const a0 = Math.atan2((s[1] - cy) / ry, (s[0] - cx) / rx);
      const a1 = Math.atan2((e[1] - cy) / ry, (e[0] - cx) / rx);
      const flipped = xf ? xf.mirrored : false;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, a0, a1, !flipped);
      ctx.stroke();
      break;
    }
    case "polygon": {
      if (p.points.length < 2) break;
      ctx.beginPath();
      const first = applyXf(xf, p.points[0][0], p.points[0][1]);
      ctx.moveTo(first[0], first[1]);
      for (let i = 1; i < p.points.length; i++) {
        const pt = applyXf(xf, p.points[i][0], p.points[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      ctx.closePath();
      if (p.filled) ctx.fill();
      ctx.stroke();
      break;
    }
    case "polyline":
    case "bezier": {
      if (p.points.length < 2) break;
      ctx.beginPath();
      const first = applyXf(xf, p.points[0][0], p.points[0][1]);
      ctx.moveTo(first[0], first[1]);
      for (let i = 1; i < p.points.length; i++) {
        const pt = applyXf(xf, p.points[i][0], p.points[i][1]);
        ctx.lineTo(pt[0], pt[1]);
      }
      ctx.stroke();
      break;
    }
    case "text": {
      const [tx, ty] = applyXf(xf, p.x, p.y);
      drawTextLabel(
        ctx,
        {
          x: tx,
          y: ty,
          text: p.text,
          fontSize: p.fontSize || 8.5,
          rotation: ((p.rotation || 0) + (xf?.rotation ?? 0)) & 3,
          align: "start"
        },
        color,
        scale
      );
      break;
    }
  }
}

function drawSchematicPage(
  ctx: CanvasRenderingContext2D,
  page: SchPage,
  symbols: Record<string, SchSymbolDef | undefined>,
  palette: SchPalette,
  minW: number,
  scale: number,
  showPinLabels: boolean,
  isMaskMode: boolean
) {
  // Paper background & border (skip solid paper fill in mask mode!)
  if (!isMaskMode) {
    ctx.fillStyle = palette.paperBg;
    ctx.fillRect(0, 0, page.width, page.height);
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = Math.max(minW * 1.3, 1.2);
    ctx.strokeRect(0, 0, page.width, page.height);
  }

  // 1. Page graphics & title block
  for (const g of page.graphics) {
    drawPrimitive(ctx, g, null, palette.graphic, minW, scale);
  }

  // 2. Hierarchical blocks
  for (const bl of page.blocks) {
    const [x1, y1, x2, y2] = bl.bbox;
    ctx.strokeStyle = palette.block;
    ctx.lineWidth = Math.max(minW * 1.4, 1.4);
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    drawTextLabel(
      ctx,
      { x: x1 + 2, y: y1 - 11, text: bl.refdes, fontSize: 9, rotation: 0, align: "start" },
      palette.block,
      scale
    );
    for (const bp of bl.pins) {
      const onLeft = Math.abs(bp.x - x1) <= Math.abs(bp.x - x2);
      drawTextLabel(
        ctx,
        {
          x: bp.x + (onLeft ? 4 : -4),
          y: bp.y - 3,
          text: bp.name,
          fontSize: 6.5,
          rotation: 0,
          align: onLeft ? "start" : "end"
        },
        palette.pinText,
        scale
      );
    }
  }

  // 3. Placed parts & pins
  for (const part of page.parts) {
    const sym = part.symbolKey ? symbols[part.symbolKey] : undefined;
    const xf = sym
      ? buildPlacementXform(sym.boxCoords, part.locX, part.locY, part.rotation, part.mirrored)
      : null;

    if (sym && xf) {
      for (const prim of sym.primitives) {
        drawPrimitive(ctx, prim, xf, palette.part, minW, scale);
      }
    } else {
      const [x1, y1, x2, y2] = part.bbox;
      ctx.strokeStyle = palette.part;
      ctx.lineWidth = Math.max(minW, 1.0);
      ctx.strokeRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1));
    }

    // Pins
    for (const pin of part.pins) {
      if (pin.hidden) continue;
      const dx = pin.hotX - pin.startX;
      const dy = pin.hotY - pin.startY;
      const ux = Math.sign(dx);
      const uy = Math.sign(dy);
      const hasLen = ux !== 0 || uy !== 0;
      const hasBubble = hasLen && (pin.shape & 0x04) !== 0;
      const hasClock = hasLen && (pin.shape & 0x02) !== 0;

      ctx.strokeStyle = palette.pin;
      ctx.lineWidth = Math.max(minW, 1.0);
      ctx.beginPath();
      ctx.moveTo(hasBubble ? pin.startX + 6 * ux : pin.startX, hasBubble ? pin.startY + 6 * uy : pin.startY);
      ctx.lineTo(pin.hotX, pin.hotY);
      ctx.stroke();

      if (hasBubble) {
        ctx.beginPath();
        ctx.arc(pin.startX + 3 * ux, pin.startY + 3 * uy, 2.8, 0, Math.PI * 2);
        if (!isMaskMode) {
          ctx.fillStyle = palette.paperBg;
          ctx.fill();
        }
        ctx.stroke();
      }
      if (hasClock) {
        ctx.beginPath();
        ctx.moveTo(pin.startX + 3 * uy, pin.startY + 3 * ux);
        ctx.lineTo(pin.startX - 4 * ux, pin.startY - 4 * uy);
        ctx.lineTo(pin.startX - 3 * uy, pin.startY - 3 * ux);
        ctx.stroke();
      }

      if (showPinLabels && scale >= 0.42 && hasLen) {
        if (part.showPinNumbers && pin.number) {
          const mx = (pin.startX + pin.hotX) * 0.5;
          const my = (pin.startY + pin.hotY) * 0.5;
          drawTextLabel(
            ctx,
            {
              x: mx + (uy !== 0 ? -6 : 0),
              y: my + (ux !== 0 ? -7 : 0),
              text: pin.number,
              fontSize: 5.5,
              rotation: uy !== 0 ? 1 : 0,
              align: "center"
            },
            palette.pinText,
            scale
          );
        }
        if (part.showPinNames && pin.name && part.pins.length >= 3) {
          const inX = -ux;
          const inY = -uy;
          drawTextLabel(
            ctx,
            {
              x: pin.startX + (inX !== 0 ? inX * 3 : -3),
              y: pin.startY + (inY !== 0 ? inY * 3 : -3),
              text: pin.name,
              fontSize: 6,
              rotation: inY !== 0 ? 1 : 0,
              align: inX < 0 || inY > 0 ? "end" : "start"
            },
            palette.pinText,
            scale
          );
        }
      }
    }

    // Displayed RefDes / Value / Properties
    for (const d of part.displays) {
      drawTextLabel(ctx, d, palette.text, scale);
    }
  }

  // 4. Connectors (Globals, Ports, Off-Page)
  for (const conn of page.connectors) {
    const sym = conn.symbolKey ? symbols[conn.symbolKey] : undefined;
    if (sym) {
      const xf = buildPlacementXform(
        sym.boxCoords,
        conn.locX,
        conn.locY,
        conn.rotation,
        conn.mirrored
      );
      for (const prim of sym.primitives) {
        drawPrimitive(ctx, prim, xf, palette.connector, minW, scale);
      }
    } else {
      const [x1, y1, x2, y2] = conn.bbox;
      ctx.strokeStyle = palette.connector;
      ctx.lineWidth = Math.max(minW, 1.0);
      ctx.strokeRect(x1, y1, Math.max(4, x2 - x1), Math.max(4, y2 - y1));
    }
    for (const d of conn.displays) {
      drawTextLabel(ctx, d, palette.connector, scale);
    }
  }

  // 5. Wires & Buses
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = palette.wire;
  ctx.lineWidth = Math.max(minW, 1.1);
  ctx.beginPath();
  for (const w of page.wires) {
    if (w.bus) continue;
    ctx.moveTo(w.x1, w.y1);
    ctx.lineTo(w.x2, w.y2);
  }
  ctx.stroke();

  ctx.strokeStyle = palette.bus;
  ctx.lineWidth = Math.max(minW * 2.4, 2.8);
  ctx.beginPath();
  for (const w of page.wires) {
    if (!w.bus) continue;
    ctx.moveTo(w.x1, w.y1);
    ctx.lineTo(w.x2, w.y2);
  }
  ctx.stroke();

  if (page.busEntries.length > 0) {
    ctx.strokeStyle = palette.wire;
    ctx.lineWidth = Math.max(minW, 1.2);
    ctx.beginPath();
    for (const be of page.busEntries) {
      ctx.moveTo(be[0], be[1]);
      ctx.lineTo(be[2], be[3]);
    }
    ctx.stroke();
  }

  // 6. Junction dots
  if (page.junctions.length > 0) {
    ctx.fillStyle = palette.junction;
    const r = Math.max(minW * 1.8, 2.4);
    ctx.beginPath();
    for (const [jx, jy] of page.junctions) {
      ctx.moveTo(jx + r, jy);
      ctx.arc(jx, jy, r, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // 7. No-Connect crosses
  if (page.noConnects.length > 0) {
    ctx.strokeStyle = palette.noConnect;
    ctx.lineWidth = Math.max(minW, 1.1);
    const arm = 3.2;
    ctx.beginPath();
    for (const [nx, ny] of page.noConnects) {
      ctx.moveTo(nx - arm, ny - arm);
      ctx.lineTo(nx + arm, ny + arm);
      ctx.moveTo(nx - arm, ny + arm);
      ctx.lineTo(nx + arm, ny - arm);
    }
    ctx.stroke();
  }

  // 8. Wire net aliases
  for (const al of page.aliases) {
    drawTextLabel(ctx, al, palette.wire, scale);
  }
}

// =============================================================================
// Diff Annotations (Change Boxes, Move Vectors, Selected Comp / Net Spotlight)
// =============================================================================

function drawDiffOverlays(
  ctx: CanvasRenderingContext2D,
  viewW: number,
  viewH: number,
  pageA: SchPage | null,
  pageB: SchPage | null,
  diff: SchDiffResult | null,
  activePageDiff: SchPageDiff | null,
  selectedComp: SchComponentDiff | null,
  selectedNet: SchNetDiff | null,
  showChangeBoxes: boolean,
  showMoveVectors: boolean,
  worldToScreen: (wx: number, wy: number) => [number, number],
  applyWorld: (target: CanvasRenderingContext2D) => void,
  minW: number
) {
  if (!diff || !activePageDiff) return;

  // 1. Highlight electrical change boxes on this page
  if (showChangeBoxes) {
    ctx.save();
    applyWorld(ctx);
    for (const c of diff.components) {
      if (c.primaryPageKey !== activePageDiff.key) continue;
      if (c.status === "unchanged" || c.status === "cosmetic") continue;
      const [x1, y1, x2, y2] = c.focusBbox;
      const pad = 4;
      const stroke =
        c.status === "added" ? "#22c55e" : c.status === "removed" ? "#ef4444" : "#f59e0b";
      const fill =
        c.status === "added"
          ? "rgba(34, 197, 94, 0.12)"
          : c.status === "removed"
            ? "rgba(239, 68, 68, 0.12)"
            : "rgba(245, 158, 11, 0.12)";
      ctx.fillStyle = fill;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(minW * 1.8, 1.4);
      if (c.status === "removed") ctx.setLineDash([minW * 4, minW * 2.5]);
      else ctx.setLineDash([]);
      ctx.fillRect(x1 - pad, y1 - pad, x2 - x1 + pad * 2, y2 - y1 + pad * 2);
      ctx.strokeRect(x1 - pad, y1 - pad, x2 - x1 + pad * 2, y2 - y1 + pad * 2);
    }
    ctx.restore();
  }

  // 2. Move vectors
  if (showMoveVectors) {
    ctx.save();
    for (const c of diff.components) {
      if (c.primaryPageKey !== activePageDiff.key) continue;
      if (!c.posA || !c.posB || c.moveDistMil <= 25) continue;
      const isSel = selectedComp?.refdes === c.refdes;
      const [sx1, sy1] = worldToScreen(c.posA[0], c.posA[1]);
      const [sx2, sy2] = worldToScreen(c.posB[0], c.posB[1]);
      if (Math.hypot(sx2 - sx1, sy2 - sy1) < 4 && !isSel) continue;
      ctx.strokeStyle = isSel ? "#f59e0b" : "rgba(245, 158, 11, 0.78)";
      ctx.lineWidth = isSel ? 2.2 : 1.4;
      ctx.beginPath();
      ctx.moveTo(sx1, sy1);
      ctx.lineTo(sx2, sy2);
      ctx.stroke();
      const ang = Math.atan2(sy2 - sy1, sx2 - sx1);
      const hl = isSel ? 8 : 5;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(sx2, sy2);
      ctx.lineTo(sx2 - hl * Math.cos(ang - 0.45), sy2 - hl * Math.sin(ang - 0.45));
      ctx.lineTo(sx2 - hl * Math.cos(ang + 0.45), sy2 - hl * Math.sin(ang + 0.45));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  // 3. Selected Net highlight (red on old page A, green on new page B)
  if (selectedNet) {
    const namesA = new Set<string>(
      [selectedNet.oldName || selectedNet.name, selectedNet.name]
        .filter(Boolean)
        .map((s) => s.toUpperCase())
    );
    const namesB = new Set<string>([selectedNet.name].filter(Boolean).map((s) => s.toUpperCase()));

    const highlightNetOnPage = (pg: SchPage | null, matchSet: Set<string>, color: string) => {
      if (!pg) return;
      ctx.save();
      applyWorld(ctx);
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(minW * 3.0, 2.8);
      ctx.lineCap = "round";
      ctx.beginPath();
      for (const w of pg.wires) {
        if (w.net && matchSet.has(w.net.toUpperCase())) {
          ctx.moveTo(w.x1, w.y1);
          ctx.lineTo(w.x2, w.y2);
        }
      }
      ctx.stroke();
      for (const part of pg.parts) {
        for (const pin of part.pins) {
          if (pin.net && matchSet.has(pin.net.toUpperCase())) {
            ctx.beginPath();
            ctx.arc(pin.hotX, pin.hotY, Math.max(minW * 5, 5), 0, Math.PI * 2);
            ctx.stroke();
          }
        }
      }
      ctx.restore();
    };

    highlightNetOnPage(pageA, namesA, "rgba(239, 68, 68, 0.92)");
    highlightNetOnPage(pageB, namesB, "rgba(34, 197, 94, 0.92)");
  }

  // 4. Selected Component Spotlight & Upright Callout Tag
  if (selectedComp && selectedComp.primaryPageKey === activePageDiff.key) {
    const [x1, y1, x2, y2] = selectedComp.focusBbox;
    const borderCol =
      selectedComp.status === "added"
        ? "#22c55e"
        : selectedComp.status === "removed"
          ? "#ef4444"
          : "#f59e0b";

    ctx.save();
    applyWorld(ctx);
    ctx.strokeStyle = borderCol;
    ctx.fillStyle =
      selectedComp.status === "added"
        ? "rgba(34, 197, 94, 0.20)"
        : selectedComp.status === "removed"
          ? "rgba(239, 68, 68, 0.20)"
          : "rgba(245, 158, 11, 0.20)";
    ctx.lineWidth = Math.max(minW * 2.8, 2.2);
    const pad = 6;
    ctx.fillRect(x1 - pad, y1 - pad, x2 - x1 + pad * 2, y2 - y1 + pad * 2);
    ctx.strokeRect(x1 - pad, y1 - pad, x2 - x1 + pad * 2, y2 - y1 + pad * 2);
    ctx.restore();

    const cx = (x1 + x2) * 0.5;
    const cy = y1;
    const [sx, sy] = worldToScreen(cx, cy);
    if (sx >= -40 && sy >= -30 && sx <= viewW + 40 && sy <= viewH + 30) {
      const prefix =
        selectedComp.status === "added"
          ? "+ "
          : selectedComp.status === "removed"
            ? "- "
            : selectedComp.status === "modified"
              ? "~ "
              : "";
      const tag = `${prefix}${selectedComp.refdes}`;
      ctx.save();
      ctx.font = "700 11px ui-monospace, SFMono-Regular, Consolas, monospace";
      const tw = ctx.measureText(tag).width;
      const bw = tw + 14;
      const bh = 20;
      const bx = Math.max(6, Math.min(viewW - bw - 6, sx - bw / 2));
      const by = Math.max(36, sy - bh - 12);
      drawRoundedRectPath(ctx, bx, by, bw, bh, 5);
      ctx.fillStyle = "rgba(9, 9, 11, 0.92)";
      ctx.fill();
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.fillStyle = "#fafafa";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, bx + bw / 2, by + bh / 2 + 0.5);
      ctx.restore();
    }
  }
}

// =============================================================================
// Main SchDiffCanvas Component
// =============================================================================

export const SchDiffCanvas = memo(
  forwardRef<SchDiffCanvasHandle, SchDiffCanvasProps>(function SchDiffCanvas(
    {
      designA,
      designB,
      diff,
      pageA,
      pageB,
      activePageDiff,
      viewMode,
      showUnchanged,
      showChangeBoxes,
      showMoveVectors,
      showPinLabels,
      isDark,
      blinkPlaying,
      blinkIntervalMs,
      blinkForceSide,
      selectedRef,
      selectedNet,
      loadingLabel,
      onSelectRef
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const cameraRef = useRef<CameraState>({ cx: 550, cy: 425, scale: 0.7 });
    const sizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
    const dragRef = useRef<{
      active: boolean;
      mode: "pan" | "swipe";
      startX: number;
      startY: number;
      camCx: number;
      camCy: number;
      moved: boolean;
    } | null>(null);

    const [swipeRatio, setSwipeRatio] = useState(0.5);
    const [blinkSide, setBlinkSide] = useState<"A" | "B">("B");
    const [cursorWorld, setCursorWorld] = useState<[number, number] | null>(null);
    const [renderNonce, setRenderNonce] = useState(0);

    const pageW = Math.max(pageA?.width ?? 0, pageB?.width ?? 0, 1100);
    const pageH = Math.max(pageA?.height ?? 0, pageB?.height ?? 0, 850);

    const fitView = useCallback(() => {
      const { w, h } = sizeRef.current;
      if (w <= 0 || h <= 0) return;
      const paneW = viewMode === "side-by-side" ? w * 0.5 : w;
      const pad = 28;
      const sx = (paneW - pad * 2) / Math.max(100, pageW);
      const sy = (h - pad * 2) / Math.max(100, pageH);
      const scale = Math.max(0.08, Math.min(8, Math.min(sx, sy)));
      cameraRef.current = { cx: pageW * 0.5, cy: pageH * 0.5, scale };
      setRenderNonce((n) => n + 1);
    }, [pageW, pageH, viewMode]);

    const zoomBy = useCallback((factor: number) => {
      const cam = cameraRef.current;
      cam.scale = Math.max(0.05, Math.min(18, cam.scale * factor));
      setRenderNonce((n) => n + 1);
    }, []);

    const focusBbox = useCallback(
      (bb: [number, number, number, number]) => {
        const { w, h } = sizeRef.current;
        if (w <= 0 || h <= 0) return;
        const paneW = viewMode === "side-by-side" ? w * 0.5 : w;
        const bw = Math.max(40, bb[2] - bb[0]);
        const bh = Math.max(40, bb[3] - bb[1]);
        const margin = 3.2;
        const sx = paneW / (bw * margin);
        const sy = h / (bh * margin);
        cameraRef.current = {
          cx: (bb[0] + bb[2]) * 0.5,
          cy: (bb[1] + bb[3]) * 0.5,
          scale: Math.max(0.2, Math.min(6, Math.min(sx, sy)))
        };
        setRenderNonce((n) => n + 1);
      },
      [viewMode]
    );

    useImperativeHandle(ref, () => ({ fitView, zoomBy, focusBbox }), [fitView, zoomBy, focusBbox]);

    // Auto-fit when active page changes
    const activePageKey = activePageDiff?.key ?? "";
    useEffect(() => {
      if (pageA || pageB) {
        fitView();
      }
    }, [activePageKey, pageA, pageB, fitView]);

    // Blink interval
    useEffect(() => {
      if (viewMode !== "blink" || !blinkPlaying || blinkForceSide) return;
      const id = window.setInterval(() => {
        setBlinkSide((s) => (s === "A" ? "B" : "A"));
      }, Math.max(120, blinkIntervalMs));
      return () => window.clearInterval(id);
    }, [viewMode, blinkPlaying, blinkIntervalMs, blinkForceSide]);

    // Resize observer
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const updateSize = () => {
        const rect = el.getBoundingClientRect();
        const w = Math.floor(rect.width);
        const h = Math.floor(rect.height);
        if (w !== sizeRef.current.w || h !== sizeRef.current.h) {
          const hadSize = sizeRef.current.w > 0 && sizeRef.current.h > 0;
          sizeRef.current = { w, h };
          if (!hadSize && (pageA || pageB)) {
            fitView();
          } else {
            setRenderNonce((n) => n + 1);
          }
        }
      };
      updateSize();
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }, [pageA, pageB, fitView]);

    // Render frame
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const { w, h } = sizeRef.current;
      if (w <= 0 || h <= 0) return;

      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pxW = Math.round(w * dpr);
      const pxH = Math.round(h * dpr);
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = isDark ? "#090d14" : "#f1f5f9";
      ctx.fillRect(0, 0, w, h);

      if (!pageA && !pageB) {
        ctx.restore();
        return;
      }

      const cam = cameraRef.current;
      const minW = Math.max(0.5, 1.0 / Math.max(0.1, cam.scale));
      const symsA = designA?.symbols ?? {};
      const symsB = designB?.symbols ?? {};
      const selectedComp =
        diff && selectedRef
          ? (diff.components.find((c) => c.refdes === selectedRef) ?? null)
          : null;
      const selectedNetObj =
        diff && selectedNet
          ? (diff.nets.find((n) => n.name === selectedNet) ?? null)
          : null;

      const makePaneTransforms = (paneX: number, paneW: number) => {
        const applyWorld = (target: CanvasRenderingContext2D, withDpr = true) => {
          const factor = withDpr ? dpr : 1;
          target.setTransform(
            cam.scale * factor,
            0,
            0,
            cam.scale * factor,
            (paneX + paneW * 0.5 - cam.cx * cam.scale) * factor,
            (h * 0.5 - cam.cy * cam.scale) * factor
          );
        };
        const worldToScreen = (wx: number, wy: number): [number, number] => [
          paneX + paneW * 0.5 + (wx - cam.cx) * cam.scale,
          h * 0.5 + (wy - cam.cy) * cam.scale
        ];
        return { applyWorld, worldToScreen };
      };

      if (viewMode === "overlay") {
        const { applyWorld, worldToScreen } = makePaneTransforms(0, w);

        // Draw crisp paper backdrop first
        ctx.save();
        applyWorld(ctx, true);
        ctx.fillStyle = isDark ? "#0d1117" : "#ffffff";
        ctx.fillRect(0, 0, pageW, pageH);
        ctx.strokeStyle = isDark ? "#334155" : "#cbd5e1";
        ctx.lineWidth = Math.max(minW * 1.4, 1.2);
        ctx.strokeRect(0, 0, pageW, pageH);
        ctx.restore();

        // Offscreen pixel-exact XOR compositing (Rose = Only A / Removed, Emerald = Only B / Added, Neutral = Unchanged)
        const bufs = ensureSchBuffers(pxW, pxH);
        if (bufs) {
          const { bufA, bufB, bufTmp, ctxA, ctxB, ctxTmp } = bufs;
          const monoPal = getPalette(isDark, "#ffffff");

          ctxA.setTransform(1, 0, 0, 1, 0, 0);
          ctxA.globalCompositeOperation = "source-over";
          ctxA.clearRect(0, 0, pxW, pxH);
          if (pageA) {
            applyWorld(ctxA, true);
            drawSchematicPage(ctxA, pageA, symsA, monoPal, minW, cam.scale, showPinLabels, true);
          }

          ctxB.setTransform(1, 0, 0, 1, 0, 0);
          ctxB.globalCompositeOperation = "source-over";
          ctxB.clearRect(0, 0, pxW, pxH);
          if (pageB) {
            applyWorld(ctxB, true);
            drawSchematicPage(ctxB, pageB, symsB, monoPal, minW, cam.scale, showPinLabels, true);
          }

          // 1) Unchanged intersection (A ∩ B) in calm neutral gray
          if (showUnchanged && pageA && pageB) {
            ctxTmp.setTransform(1, 0, 0, 1, 0, 0);
            ctxTmp.globalCompositeOperation = "source-over";
            ctxTmp.clearRect(0, 0, pxW, pxH);
            ctxTmp.drawImage(bufA, 0, 0);
            ctxTmp.globalCompositeOperation = "destination-in";
            ctxTmp.drawImage(bufB, 0, 0);
            ctxTmp.globalCompositeOperation = "source-in";
            ctxTmp.fillStyle = isDark ? "rgba(148, 163, 184, 0.34)" : "rgba(100, 116, 139, 0.32)";
            ctxTmp.fillRect(0, 0, pxW, pxH);

            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(bufTmp, 0, 0);
            ctx.restore();
          }

          // 2) Only in A (removed / old) -> Rose
          if (pageA) {
            ctxTmp.setTransform(1, 0, 0, 1, 0, 0);
            ctxTmp.globalCompositeOperation = "source-over";
            ctxTmp.clearRect(0, 0, pxW, pxH);
            ctxTmp.drawImage(bufA, 0, 0);
            if (pageB) {
              ctxTmp.globalCompositeOperation = "destination-out";
              ctxTmp.drawImage(bufB, 0, 0);
            }
            ctxTmp.globalCompositeOperation = "source-in";
            ctxTmp.fillStyle = isDark ? "#fb7185" : "#e11d48";
            ctxTmp.fillRect(0, 0, pxW, pxH);

            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(bufTmp, 0, 0);
            ctx.restore();
          }

          // 3) Only in B (added / new) -> Emerald
          if (pageB) {
            ctxTmp.setTransform(1, 0, 0, 1, 0, 0);
            ctxTmp.globalCompositeOperation = "source-over";
            ctxTmp.clearRect(0, 0, pxW, pxH);
            ctxTmp.drawImage(bufB, 0, 0);
            if (pageA) {
              ctxTmp.globalCompositeOperation = "destination-out";
              ctxTmp.drawImage(bufA, 0, 0);
            }
            ctxTmp.globalCompositeOperation = "source-in";
            ctxTmp.fillStyle = isDark ? "#34d399" : "#059669";
            ctxTmp.fillRect(0, 0, pxW, pxH);

            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(bufTmp, 0, 0);
            ctx.restore();
          }
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawDiffOverlays(
          ctx,
          w,
          h,
          pageA,
          pageB,
          diff,
          activePageDiff,
          selectedComp,
          selectedNetObj,
          showChangeBoxes,
          showMoveVectors,
          worldToScreen,
          (t) => applyWorld(t, true),
          minW
        );
      } else if (viewMode === "swipe") {
        const { applyWorld, worldToScreen } = makePaneTransforms(0, w);
        const pal = getPalette(isDark);
        const splitX = Math.round(w * swipeRatio);

        // Left: A
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, splitX, h);
        ctx.clip();
        if (pageA) {
          applyWorld(ctx, true);
          drawSchematicPage(ctx, pageA, symsA, pal, minW, cam.scale, showPinLabels, false);
        }
        ctx.restore();

        // Right: B
        ctx.save();
        ctx.beginPath();
        ctx.rect(splitX, 0, w - splitX, h);
        ctx.clip();
        if (pageB) {
          applyWorld(ctx, true);
          drawSchematicPage(ctx, pageB, symsB, pal, minW, cam.scale, showPinLabels, false);
        }
        ctx.restore();

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawDiffOverlays(
          ctx,
          w,
          h,
          pageA,
          pageB,
          diff,
          activePageDiff,
          selectedComp,
          selectedNetObj,
          showChangeBoxes,
          showMoveVectors,
          worldToScreen,
          (t) => applyWorld(t, true),
          minW
        );

        // Curtain divider line & handle
        ctx.save();
        ctx.strokeStyle = "#3b82f6";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(splitX + 0.5, 0);
        ctx.lineTo(splitX + 0.5, h);
        ctx.stroke();
        drawRoundedRectPath(ctx, splitX - 11, h * 0.5 - 18, 22, 36, 6);
        ctx.fillStyle = "#3b82f6";
        ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.font = "700 10px ui-monospace, monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("⇄", splitX, h * 0.5 + 0.5);
        ctx.restore();
      } else if (viewMode === "blink") {
        const { applyWorld, worldToScreen } = makePaneTransforms(0, w);
        const pal = getPalette(isDark);
        const curSide = blinkForceSide ?? blinkSide;
        const curPage = curSide === "A" ? pageA : pageB;
        const curSyms = curSide === "A" ? symsA : symsB;

        if (curPage) {
          ctx.save();
          applyWorld(ctx, true);
          drawSchematicPage(ctx, curPage, curSyms, pal, minW, cam.scale, showPinLabels, false);
          ctx.restore();
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawDiffOverlays(
          ctx,
          w,
          h,
          curSide === "A" ? pageA : null,
          curSide === "B" ? pageB : null,
          diff,
          activePageDiff,
          selectedComp,
          selectedNetObj,
          showChangeBoxes,
          showMoveVectors,
          worldToScreen,
          (t) => applyWorld(t, true),
          minW
        );
      } else {
        // Side-by-side synchronized
        const half = Math.floor(w * 0.5);
        const pal = getPalette(isDark);

        // Left: A
        {
          const { applyWorld, worldToScreen } = makePaneTransforms(0, half);
          ctx.save();
          ctx.beginPath();
          ctx.rect(0, 0, half, h);
          ctx.clip();
          if (pageA) {
            applyWorld(ctx, true);
            drawSchematicPage(ctx, pageA, symsA, pal, minW, cam.scale, showPinLabels, false);
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawDiffOverlays(
            ctx,
            half,
            h,
            pageA,
            null,
            diff,
            activePageDiff,
            selectedComp,
            selectedNetObj,
            showChangeBoxes,
            false,
            worldToScreen,
            (t) => applyWorld(t, true),
            minW
          );
          ctx.restore();
        }

        // Right: B
        {
          const { applyWorld, worldToScreen } = makePaneTransforms(half, w - half);
          ctx.save();
          ctx.beginPath();
          ctx.rect(half, 0, w - half, h);
          ctx.clip();
          if (pageB) {
            applyWorld(ctx, true);
            drawSchematicPage(ctx, pageB, symsB, pal, minW, cam.scale, showPinLabels, false);
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawDiffOverlays(
            ctx,
            w,
            h,
            null,
            pageB,
            diff,
            activePageDiff,
            selectedComp,
            selectedNetObj,
            showChangeBoxes,
            false,
            worldToScreen,
            (t) => applyWorld(t, true),
            minW
          );
          ctx.restore();
        }

        // Center divider
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.strokeStyle = isDark ? "#334155" : "#cbd5e1";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(half + 0.5, 0);
        ctx.lineTo(half + 0.5, h);
        ctx.stroke();
      }

      ctx.restore();
    }, [
      designA,
      designB,
      diff,
      pageA,
      pageB,
      pageW,
      pageH,
      activePageDiff,
      viewMode,
      showUnchanged,
      showChangeBoxes,
      showMoveVectors,
      showPinLabels,
      isDark,
      swipeRatio,
      blinkSide,
      blinkForceSide,
      selectedRef,
      selectedNet,
      renderNonce
    ]);

    // Mouse interaction: pan, wheel zoom, swipe curtain, click-to-select part
    const screenToWorld = useCallback(
      (sx: number, sy: number): [number, number] => {
        const { w, h } = sizeRef.current;
        const cam = cameraRef.current;
        const paneW = viewMode === "side-by-side" ? Math.floor(w * 0.5) : w;
        const localX = viewMode === "side-by-side" && sx > paneW ? sx - paneW : sx;
        const wx = cam.cx + (localX - paneW * 0.5) / cam.scale;
        const wy = cam.cy + (sy - h * 0.5) / cam.scale;
        return [wx, wy];
      },
      [viewMode]
    );

    const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.button !== 0 && e.button !== 1) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      e.currentTarget.setPointerCapture(e.pointerId);

      if (viewMode === "swipe" && e.button === 0) {
        const splitX = rect.width * swipeRatio;
        if (Math.abs(sx - splitX) <= 14) {
          dragRef.current = {
            active: true,
            mode: "swipe",
            startX: sx,
            startY: sy,
            camCx: cameraRef.current.cx,
            camCy: cameraRef.current.cy,
            moved: false
          };
          return;
        }
      }

      dragRef.current = {
        active: true,
        mode: "pan",
        startX: sx,
        startY: sy,
        camCx: cameraRef.current.cx,
        camCy: cameraRef.current.cy,
        moved: false
      };
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      setCursorWorld(screenToWorld(sx, sy));

      const d = dragRef.current;
      if (!d || !d.active) return;

      if (d.mode === "swipe") {
        d.moved = true;
        setSwipeRatio(Math.max(0.05, Math.min(0.95, sx / Math.max(1, rect.width))));
        return;
      }

      const dx = sx - d.startX;
      const dy = sy - d.startY;
      if (Math.hypot(dx, dy) > 3) d.moved = true;
      cameraRef.current.cx = d.camCx - dx / cameraRef.current.scale;
      cameraRef.current.cy = d.camCy - dy / cameraRef.current.scale;
      setRenderNonce((n) => n + 1);
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
      const d = dragRef.current;
      dragRef.current = null;
      if (!d || d.moved || !onSelectRef) return;

      // Hit-test placed parts on B then A
      const rect = e.currentTarget.getBoundingClientRect();
      const [wx, wy] = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const hitIn = (pg: SchPage | null): string | null => {
        if (!pg) return null;
        let bestRef: string | null = null;
        let bestArea = Infinity;
        for (const p of pg.parts) {
          if (!p.refdes) continue;
          const [x1, y1, x2, y2] = p.bbox;
          const pad = 4;
          if (wx >= x1 - pad && wx <= x2 + pad && wy >= y1 - pad && wy <= y2 + pad) {
            const area = Math.max(1, (x2 - x1) * (y2 - y1));
            if (area < bestArea) {
              bestArea = area;
              bestRef = p.refdes;
            }
          }
        }
        return bestRef;
      };
      const hit = hitIn(pageB) ?? hitIn(pageA);
      onSelectRef(hit);
    };

    const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const [wxBefore, wyBefore] = screenToWorld(sx, sy);

      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const nextScale = Math.max(0.05, Math.min(18, cameraRef.current.scale * factor));
      cameraRef.current.scale = nextScale;

      const { w, h } = sizeRef.current;
      const paneW = viewMode === "side-by-side" ? Math.floor(w * 0.5) : w;
      const localX = viewMode === "side-by-side" && sx > paneW ? sx - paneW : sx;
      cameraRef.current.cx = wxBefore - (localX - paneW * 0.5) / nextScale;
      cameraRef.current.cy = wyBefore - (sy - h * 0.5) / nextScale;
      setRenderNonce((n) => n + 1);
    };

    const effectiveBlink = blinkForceSide ?? blinkSide;

    return (
      <div
        ref={containerRef}
        className="relative flex min-h-0 flex-1 select-none items-center justify-center overflow-hidden bg-muted/20"
      >
        <canvas
          ref={canvasRef}
          className="h-full w-full cursor-grab active:cursor-grabbing"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            setCursorWorld(null);
            dragRef.current = null;
          }}
          onWheel={handleWheel}
        />

        {/* Top-left Legend / Mode Indicator */}
        {(pageA || pageB) && (
          <div
            className={cn(
              "pointer-events-none absolute top-2 left-2 flex items-center gap-2 border border-border/80 bg-background/88 px-2 py-1 font-mono text-[10.5px] backdrop-blur-xs",
              SHADCN_CONTROL_RADIUS
            )}
          >
            {viewMode === "overlay" ? (
              <>
                <span className="inline-flex items-center gap-1 text-rose-500">
                  <span className="size-2 rounded-full bg-rose-500" />
                  仅 A (删除/旧)
                </span>
                <span className="inline-flex items-center gap-1 text-emerald-500">
                  <span className="size-2 rounded-full bg-emerald-500" />
                  仅 B (新增/新)
                </span>
                {showUnchanged && (
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <span className="size-2 rounded-full bg-slate-400" />
                    一致
                  </span>
                )}
              </>
            ) : viewMode === "blink" ? (
              <span
                className={cn(
                  "font-bold",
                  effectiveBlink === "A" ? "text-rose-500" : "text-emerald-500"
                )}
              >
                当前帧: {effectiveBlink === "A" ? "基准 A" : "新版 B"}
              </span>
            ) : (
              <>
                <span className="font-semibold text-rose-500">左: 基准 A</span>
                <span className="text-muted-foreground">|</span>
                <span className="font-semibold text-emerald-500">右: 新版 B</span>
              </>
            )}
          </div>
        )}

        {/* Bottom-right Zoom & Coordinate HUD */}
        {(pageA || pageB) && (
          <div
            className={cn(
              "pointer-events-none absolute right-2 bottom-2 flex items-center gap-2 border border-border/80 bg-background/85 px-2 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums backdrop-blur-xs",
              SHADCN_CONTROL_RADIUS
            )}
          >
            {cursorWorld && (
              <span>
                X:{Math.round(cursorWorld[0] * 10)} Y:{Math.round(cursorWorld[1] * 10)} mil
              </span>
            )}
            <span>{Math.round(cameraRef.current.scale * 100)}%</span>
          </div>
        )}

        {/* Empty State */}
        {!pageA && !pageB && !loadingLabel && (
          <div
            className={cn(
              "pointer-events-none absolute flex max-w-sm flex-col items-center gap-2 border border-dashed border-border bg-card/85 p-5 text-center backdrop-blur-xs",
              SHADCN_PANEL_RADIUS
            )}
          >
            <IconPlaceholder
              lucide="GitCompareArrows"
              hugeicons="GitCompareIcon"
              remixicon="RiGitBranchLine"
              className="size-7 text-muted-foreground/70"
            />
            <div className="text-sm font-medium text-foreground">OrCAD 原理图可视化对比</div>
            <div className="text-xs leading-relaxed text-muted-foreground">
              在上方分别选择基准旧版 A 和新版 B 的 <span className="font-mono">.DSN</span>{" "}
              原理图（支持本地离线直读或直接载入当前 OrCAD Capture 工程），即可进行全页图形 XOR
              叠加、器件属性/BOM 与网络拓扑智能比对。
            </div>
          </div>
        )}

        {/* Loading Overlay */}
        {loadingLabel && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-background/70 backdrop-blur-xs">
            <div
              className={cn(
                "flex items-center gap-2 border border-border bg-card px-4 py-2.5 text-xs shadow-sm",
                SHADCN_PANEL_RADIUS
              )}
            >
              <IconPlaceholder
                lucide="Loader2"
                hugeicons="Loading03Icon"
                remixicon="RiLoader4Line"
                className="size-4 animate-spin text-primary"
              />
              <span>{loadingLabel}</span>
            </div>
          </div>
        )}
      </div>
    );
  })
);
