import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SearchCombobox, type SearchComboboxOption } from "@/components/ui/search-combobox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import {
  SHADCN_CONTROL_RADIUS,
  SHADCN_ITEM_RADIUS,
  SHADCN_PANEL_RADIUS
} from "@/features/boomflow/constants";
import type {
  FootprintHubConfig,
  PadFigureKind,
  PadLayerDim,
  PadstackSpec,
  SavePadResult
} from "@/features/boomflow/types";
import { formatMiddleEllipsisPath } from "@/features/boomflow/utils";
import { cn } from "@/lib/utils";

import { buildPastePattern, contourToPts, DARK_PALETTE, LIGHT_PALETTE, type Point2 } from "./geometry";

export type PadCreatePreset = "smd" | "pth" | "via";

interface PadEditorDialogProps {
  open: boolean;
  mode?: "edit" | "create";
  initialPreset?: PadCreatePreset;
  padName: string;
  config: FootprintHubConfig;
  unit: "mm" | "mil";
  isDark: boolean;
  activeDraPath?: string | null;
  activeDraId?: string | null;
  activeDraName?: string | null;
  onOpenChange: (open: boolean) => void;
  onSaved: (res: SavePadResult) => void;
}

const CREATE_FIGURE_OPTIONS: { value: PadFigureKind; label: string }[] = [
  { value: "RECTANGLE", label: "矩形 (Rectangle)" },
  { value: "ROUNDED_RECTANGLE", label: "圆角矩形 (Rounded Rect)" },
  { value: "SQUARE", label: "正方形 (Square)" },
  { value: "CIRCLE", label: "圆形 (Circle)" },
  { value: "OBLONG_X", label: "长圆形 (Oblong)" },
  { value: "OCTAGON", label: "八边形 (Octagon)" }
];

const DEFAULT_ROUNDED_CORNERS = "UL-UR-LL-LR";

const ROUNDED_CORNER_OPTIONS = [
  { code: "UL", label: "左上" },
  { code: "UR", label: "右上" },
  { code: "LL", label: "左下" },
  { code: "LR", label: "右下" }
] as const;

const ROUNDED_RADIUS_PRESETS_MM = [0.05, 0.1, 0.15, 0.2];
const ROUNDED_RADIUS_PRESETS_MIL = [2, 4, 6, 8];

function parseCornersSet(raw?: string | null): Set<string> {
  if (!raw || !raw.trim()) return new Set(["UL", "UR", "LL", "LR"]);
  const upper = raw.trim().toUpperCase();
  if (upper === "ALL") return new Set(["UL", "UR", "LL", "LR"]);
  const valid = new Set(["UL", "UR", "LL", "LR"]);
  const out = new Set<string>();
  for (const tok of upper.split(/[^A-Z0-9]+/)) {
    if (valid.has(tok)) out.add(tok);
  }
  return out.size > 0 ? out : new Set(["UL", "UR", "LL", "LR"]);
}

function formatCornersSet(set: Set<string>): string {
  const ordered = ["UL", "UR", "LL", "LR"].filter((c) => set.has(c));
  return ordered.length > 0 ? ordered.join("-") : DEFAULT_ROUNDED_CORNERS;
}

function maxCornerRadiusMm(widthMm: number, heightMm: number): number {
  const m = Math.min(widthMm, heightMm);
  if (!Number.isFinite(m) || m <= 0) return 0;
  return Math.floor((m / 2) * 10000) / 10000;
}

function defaultCornerRadiusMm(widthMm: number, heightMm: number): number {
  const maxR = maxCornerRadiusMm(widthMm, heightMm);
  if (maxR <= 0) return 0;
  // IPC-7351C convention: 25% of shorter side, capped at 0.25mm
  const ipc = Math.min(0.25, Math.round(Math.min(widthMm, heightMm) * 0.25 * 1000) / 1000);
  return Math.max(0.01, Math.min(maxR, ipc));
}

function deriveOffsetCornerRadiusMm(
  baseRadiusMm: number,
  expandMm: number,
  targetWidthMm: number,
  targetHeightMm: number
): number {
  if (!Number.isFinite(baseRadiusMm) || baseRadiusMm <= 0) return 0;
  const maxR = maxCornerRadiusMm(targetWidthMm, targetHeightMm);
  return Math.max(0, Math.min(maxR, Math.round((baseRadiusMm + expandMm) * 10000) / 10000));
}

function makeDisabledLayer(figure: PadFigureKind): PadLayerDim {
  return {
    enabled: false,
    figure,
    rawFigure: figure,
    widthMm: 0,
    heightMm: 0,
    cornerRadiusMm: 0,
    corners: null,
    offsetXMm: 0,
    offsetYMm: 0,
    shapeExpandMm: 0
  };
}

function makeLayer(figure: PadFigureKind, widthMm: number, heightMm: number, enabled = true): PadLayerDim {
  return {
    enabled,
    figure,
    rawFigure: figure,
    widthMm,
    heightMm,
    cornerRadiusMm: 0,
    corners: null,
    offsetXMm: 0,
    offsetYMm: 0,
    shapeExpandMm: 0
  };
}

function buildCreatePadSpec(preset: PadCreatePreset, defaultSaveDir: string): PadstackSpec {
  if (preset === "via") {
    return {
      name: "",
      filePath: "",
      isStandardLib: false,
      defaultSaveDir,
      isThrough: true,
      primaryEtchLayer: "TOP",
      drill: {
        holeType: "CIRCLE_DRILL",
        plating: "PLATED",
        widthMm: 0.3,
        heightMm: 0.3,
        offsetXMm: 0,
        offsetYMm: 0
      },
      copper: makeLayer("CIRCLE", 0.6, 0.6, true),
      internalCopper: makeLayer("CIRCLE", 0.6, 0.6, true),
      bottomCopper: makeLayer("CIRCLE", 0.6, 0.6, true),
      antiPad: makeLayer("CIRCLE", 0.9, 0.9, true),
      thermalPad: makeDisabledLayer("CIRCLE"),
      // Via defaults to tented (solder mask disabled); user can enable windowing with 1 click
      solderMaskTop: makeLayer("CIRCLE", 0.7, 0.7, false),
      solderMaskBot: makeLayer("CIRCLE", 0.7, 0.7, false),
      pasteMaskTop: makeDisabledLayer("CIRCLE"),
      pasteMaskBot: makeDisabledLayer("CIRCLE"),
      warnings: []
    };
  }
  if (preset === "pth") {
    return {
      name: "",
      filePath: "",
      isStandardLib: false,
      defaultSaveDir,
      isThrough: true,
      primaryEtchLayer: "TOP",
      drill: {
        holeType: "CIRCLE_DRILL",
        plating: "PLATED",
        widthMm: 0.9,
        heightMm: 0.9,
        offsetXMm: 0,
        offsetYMm: 0
      },
      copper: makeLayer("CIRCLE", 1.5, 1.5, true),
      internalCopper: makeLayer("CIRCLE", 1.5, 1.5, true),
      bottomCopper: makeLayer("CIRCLE", 1.5, 1.5, true),
      antiPad: makeLayer("CIRCLE", 1.9, 1.9, true),
      thermalPad: makeDisabledLayer("CIRCLE"),
      solderMaskTop: makeLayer("CIRCLE", 1.65, 1.65, true),
      solderMaskBot: makeLayer("CIRCLE", 1.65, 1.65, true),
      pasteMaskTop: makeDisabledLayer("CIRCLE"),
      pasteMaskBot: makeDisabledLayer("CIRCLE"),
      warnings: []
    };
  }
  return {
    name: "",
    filePath: "",
    isStandardLib: false,
    defaultSaveDir,
    isThrough: false,
    primaryEtchLayer: "TOP",
    drill: {
      holeType: "NONE",
      plating: "PLATED",
      widthMm: 0,
      heightMm: 0,
      offsetXMm: 0,
      offsetYMm: 0
    },
    copper: makeLayer("RECTANGLE", 1.0, 0.8, true),
    internalCopper: makeDisabledLayer("RECTANGLE"),
    bottomCopper: makeDisabledLayer("RECTANGLE"),
    antiPad: makeDisabledLayer("RECTANGLE"),
    thermalPad: makeDisabledLayer("RECTANGLE"),
    solderMaskTop: makeLayer("RECTANGLE", 1.15, 0.95, true),
    solderMaskBot: makeDisabledLayer("RECTANGLE"),
    pasteMaskTop: makeLayer("RECTANGLE", 1.0, 0.8, true),
    pasteMaskBot: makeDisabledLayer("RECTANGLE"),
    warnings: []
  };
}

function fmtPadNameDim(mm: number, unit: "mm" | "mil"): string {
  if (unit === "mil") {
    const mils = mm / 0.0254;
    const rounded = Math.round(mils * 10) / 10;
    if (Math.abs(rounded - Math.round(rounded)) < 0.05) {
      return String(Math.round(rounded));
    }
    return rounded.toFixed(1).replace(".", "p");
  }
  return mm.toFixed(2).replace(".", "m");
}

function suggestCreatePadName(preset: PadCreatePreset, spec: PadstackSpec, unit: "mm" | "mil"): string {
  const wTok = fmtPadNameDim(spec.copper.widthMm, unit);
  const hTok = fmtPadNameDim(spec.copper.heightMm, unit);
  const d1Tok = fmtPadNameDim(spec.drill.widthMm, unit);
  const d2Tok = fmtPadNameDim(spec.drill.heightMm, unit);
  const fig = spec.copper.figure;

  if (preset === "via") {
    return `via${wTok}_${d1Tok}`;
  }
  if (preset === "pth" || spec.isThrough) {
    const prefix = spec.drill.plating === "NON_PLATED" ? "npad" : "pad";
    const holePart =
      spec.drill.holeType === "CIRCLE_DRILL"
        ? `${d1Tok}d`
        : `${d1Tok}x${d2Tok}s`;
    if (fig === "CIRCLE") return `${prefix}${wTok}c${holePart}`;
    if (fig === "SQUARE") return `${prefix}${wTok}sq${holePart}`;
    if (fig === "OCTAGON") return `${prefix}${wTok}oct${holePart}`;
    if (fig === "ROUNDED_RECTANGLE") {
      const rTok = fmtPadNameDim(spec.copper.cornerRadiusMm ?? 0, unit);
      return `${prefix}${wTok}_${hTok}r${rTok}_${holePart}`;
    }
    const suf = fig === "OBLONG_X" || fig === "OBLONG_Y" ? "ob" : "r";
    return `${prefix}${wTok}_${hTok}${suf}${holePart}`;
  }
  if (fig === "CIRCLE") return `smdc${wTok}`;
  if (fig === "SQUARE") return `smd${wTok}sq`;
  if (fig === "OCTAGON") return `smd${wTok}oct`;
  if (fig === "ROUNDED_RECTANGLE") {
    const rTok = fmtPadNameDim(spec.copper.cornerRadiusMm ?? 0, unit);
    return `smd${wTok}_${hTok}r${rTok}`;
  }
  if (fig === "OBLONG_X" || fig === "OBLONG_Y") return `smd${wTok}_${hTok}ob`;
  return `smd${wTok}_${hTok}`;
}

const FIGURE_OPTIONS: { value: PadFigureKind; label: string }[] = [
  { value: "RECTANGLE", label: "矩形 (Rectangle)" },
  { value: "ROUNDED_RECTANGLE", label: "圆角矩形 (Rounded Rect)" },
  { value: "SQUARE", label: "正方形 (Square)" },
  { value: "CIRCLE", label: "圆形 (Circle)" },
  { value: "OBLONG_X", label: "长圆形 (Oblong)" },
  { value: "OCTAGON", label: "八边形 (Octagon)" },
  { value: "SHAPE", label: "异形 Shape (.ssm)" }
];

const STANDARD_MASK_FIGURE_OPTIONS: { value: PadFigureKind; label: string }[] = [
  { value: "SHAPE", label: "异形 (.ssm)" },
  { value: "RECTANGLE", label: "矩形" },
  { value: "ROUNDED_RECTANGLE", label: "圆角矩形" },
  { value: "CIRCLE", label: "圆形" },
  { value: "OBLONG_X", label: "长圆形" }
];

const CU_SHAPE_PRESETS_MM = [0, 0.05, -0.05, 0.1];
const CU_SHAPE_PRESETS_MIL = [0, 2, -2, 4];
const SM_PRESETS_MM = [0, 0.05, 0.075, 0.1];
const SM_PRESETS_MIL = [0, 2, 3, 4];
const PM_PRESETS_MM = [0, -0.05, -0.1];
const PM_PRESETS_MIL = [0, -2, -4];

function mmToUi(mm: number, unit: "mm" | "mil"): string {
  const val = unit === "mil" ? mm / 0.0254 : mm;
  const fixed = unit === "mil" ? val.toFixed(2) : val.toFixed(3);
  return fixed.replace(/\.?0+$/, "") || "0";
}

function uiToMm(raw: string, unit: "mm" | "mil"): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return unit === "mil" ? n * 0.0254 : n;
}

function clampPos(n: number, min = 0.01): number {
  return Number.isFinite(n) ? Math.max(min, n) : min;
}

function normalizeEditableFigure(fig: PadFigureKind): PadFigureKind {
  if (fig === "OBLONG_Y") return "OBLONG_X";
  if (
    fig === "RECTANGLE" ||
    fig === "ROUNDED_RECTANGLE" ||
    fig === "SQUARE" ||
    fig === "CIRCLE" ||
    fig === "OBLONG_X" ||
    fig === "OCTAGON" ||
    fig === "SHAPE"
  ) {
    return fig;
  }
  return "RECTANGLE";
}

function offsetPolygonPreview(rawPts: Point2[], deltaMm: number): Point2[] {
  if (rawPts.length < 3 || Math.abs(deltaMm) < 1e-5) return rawPts;
  // Deduplicate consecutive vertices & drop closing duplicate
  const pts: Point2[] = [];
  for (const p of rawPts) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-5) {
      pts.push(p);
    }
  }
  if (pts.length > 2) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-5) {
      pts.pop();
    }
  }
  const n = pts.length;
  if (n < 3) return rawPts;

  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % n];
    area2 += x1 * y2 - x2 * y1;
  }
  const ccw = area2 >= 0;

  const normals: Point2[] = [];
  for (let i = 0; i < n; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % n];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    // Outward normal for CCW is (dy/len, -dx/len); for CW is (-dy/len, dx/len)
    normals.push(ccw ? [dy / len, -dx / len] : [-dy / len, dx / len]);
  }

  const maxMiter = Math.abs(deltaMm) * 2.5;
  const out: Point2[] = [];
  for (let i = 0; i < n; i++) {
    const n1 = normals[(i - 1 + n) % n];
    const n2 = normals[i];
    const bx = n1[0] + n2[0];
    const by = n1[1] + n2[1];
    const blen = Math.hypot(bx, by);
    if (blen < 1e-5) {
      out.push([pts[i][0] + n2[0] * deltaMm, pts[i][1] + n2[1] * deltaMm]);
      continue;
    }
    const ux = bx / blen;
    const uy = by / blen;
    const denom = Math.max(0.35, ux * n2[0] + uy * n2[1]);
    const dist = Math.max(-maxMiter, Math.min(maxMiter, deltaMm / denom));
    out.push([pts[i][0] + ux * dist, pts[i][1] + uy * dist]);
  }
  return out;
}

function resolveLayerPreviewPolys(layer: PadLayerDim, copper: PadLayerDim): Point2[][] | null {
  if (layer.figure !== "SHAPE") return null;
  const fromCopper = layer.shapeSourceLayer === "COPPER";
  const srcContours = fromCopper
    ? copper.contours
    : layer.contours && layer.contours.length > 0
      ? layer.contours
      : null;
  if (!srcContours || srcContours.length === 0) return null;
  const totalExpand = fromCopper
    ? (copper.shapeExpandMm ?? 0) + (layer.shapeExpandMm ?? 0)
    : (layer.shapeExpandMm ?? 0);
  const ox = layer.offsetXMm || 0;
  const oy = layer.offsetYMm || 0;
  const polys: Point2[][] = [];
  for (const c of srcContours) {
    const basePts = contourToPts(c);
    if (basePts.length < 3) continue;
    const offPts = offsetPolygonPreview(basePts, totalExpand);
    polys.push(offPts.map(([x, y]) => [x + ox, y + oy]));
  }
  return polys.length > 0 ? polys : null;
}

function traceWorldPolys(
  ctx: CanvasRenderingContext2D,
  polys: Point2[][],
  originX: number,
  originY: number,
  scale: number
) {
  ctx.beginPath();
  for (const poly of polys) {
    if (poly.length < 2) continue;
    ctx.moveTo(originX + poly[0][0] * scale, originY - poly[0][1] * scale);
    for (let i = 1; i < poly.length; i++) {
      ctx.lineTo(originX + poly[i][0] * scale, originY - poly[i][1] * scale);
    }
    ctx.closePath();
  }
}

function tracePadShape(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  wPx: number,
  hPx: number,
  fig: string,
  radiusPx = 0,
  corners?: string | null
) {
  const hw = wPx / 2;
  const hh = hPx / 2;
  ctx.beginPath();
  if (fig === "CIRCLE") {
    ctx.arc(cx, cy, Math.max(1, hw), 0, Math.PI * 2);
    return;
  }
  if (fig === "OBLONG_X" || fig === "OBLONG_Y") {
    const r = Math.min(hw, hh);
    ctx.roundRect(cx - hw, cy - hh, wPx, hPx, r);
    return;
  }
  if (fig === "ROUNDED_RECTANGLE") {
    const r = Math.max(0, Math.min(radiusPx, hw, hh));
    if (r > 0.25) {
      const set = parseCornersSet(corners);
      ctx.roundRect(cx - hw, cy - hh, wPx, hPx, [
        set.has("UL") ? r : 0,
        set.has("UR") ? r : 0,
        set.has("LR") ? r : 0,
        set.has("LL") ? r : 0
      ]);
      return;
    }
  }
  if (fig === "OCTAGON") {
    const cut = Math.min(wPx, hPx) * 0.2929;
    ctx.moveTo(cx - hw + cut, cy - hh);
    ctx.lineTo(cx + hw - cut, cy - hh);
    ctx.lineTo(cx + hw, cy - hh + cut);
    ctx.lineTo(cx + hw, cy + hh - cut);
    ctx.lineTo(cx + hw - cut, cy + hh);
    ctx.lineTo(cx - hw + cut, cy + hh);
    ctx.lineTo(cx - hw, cy + hh - cut);
    ctx.lineTo(cx - hw, cy - hh + cut);
    ctx.closePath();
    return;
  }
  ctx.rect(cx - hw, cy - hh, wPx, hPx);
}

function drawPadstackPreview(
  canvas: HTMLCanvasElement,
  spec: PadstackSpec,
  unit: "mm" | "mil",
  isDark: boolean
) {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return;
  const w = Math.round(canvas.clientWidth);
  const h = Math.round(canvas.clientHeight);
  if (w < 20 || h < 20) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pw = Math.round(w * dpr);
  const ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);

  const pal = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle background grid
  ctx.strokeStyle = pal.gridMinor;
  ctx.lineWidth = 1;
  const gridPx = 16;
  ctx.beginPath();
  for (let x = (w / 2) % gridPx; x < w; x += gridPx) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
  }
  for (let y = (h / 2) % gridPx; y < h; y += gridPx) {
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();

  const sm = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.solderMaskBot : spec.solderMaskTop;
  const pm = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.pasteMaskBot : spec.pasteMaskTop;

  const cuPolys = spec.copper.enabled ? resolveLayerPreviewPolys(spec.copper, spec.copper) : null;
  const smPolys = sm.enabled ? resolveLayerPreviewPolys(sm, spec.copper) : null;
  const pmPolys = pm.enabled ? resolveLayerPreviewPolys(pm, spec.copper) : null;
  const antiPolys = spec.isThrough && spec.antiPad.enabled ? resolveLayerPreviewPolys(spec.antiPad, spec.copper) : null;

  // Compute unified world bounding box (mm)
  let minX = -0.2;
  let maxX = 0.2;
  let minY = -0.2;
  let maxY = 0.2;
  const expandBox = (x0: number, y0: number, x1: number, y1: number) => {
    if (x0 < minX) minX = x0;
    if (x1 > maxX) maxX = x1;
    if (y0 < minY) minY = y0;
    if (y1 > maxY) maxY = y1;
  };
  const expandPolys = (polys: Point2[][] | null) => {
    if (!polys) return;
    for (const poly of polys) {
      for (const [px, py] of poly) {
        expandBox(px, py, px, py);
      }
    }
  };
  const expandRectLayer = (l: PadLayerDim, polys: Point2[][] | null) => {
    if (!l.enabled) return;
    if (polys) {
      expandPolys(polys);
      return;
    }
    const lw = l.widthMm;
    const lh = l.figure === "CIRCLE" ? lw : l.heightMm;
    if (lw > 0 || lh > 0) {
      const ox = l.offsetXMm || 0;
      const oy = l.offsetYMm || 0;
      expandBox(ox - lw / 2, oy - lh / 2, ox + lw / 2, oy + lh / 2);
    }
  };

  expandRectLayer(spec.copper, cuPolys);
  expandRectLayer(sm, smPolys);
  expandRectLayer(pm, pmPolys);
  if (spec.isThrough) {
    expandRectLayer(spec.antiPad, antiPolys);
    if (spec.drill.widthMm > 0) {
      const dw = spec.drill.widthMm;
      const dh = spec.drill.holeType === "CIRCLE_DRILL" ? dw : spec.drill.heightMm;
      expandBox(-dw / 2, -dh / 2, dw / 2, dh / 2);
    }
  }

  const worldW = Math.max(0.4, maxX - minX);
  const worldH = Math.max(0.4, maxY - minY);
  const padMargin = 22;
  const scale = Math.min((w - padMargin * 2) / worldW, (h - padMargin * 2) / worldH);
  const worldCx = (minX + maxX) / 2;
  const worldCy = (minY + maxY) / 2;
  const originX = w / 2 - worldCx * scale;
  const originY = h / 2 + worldCy * scale;

  // Origin crosshair at (0, 0)
  ctx.strokeStyle = pal.origin;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(originX - 10, originY);
  ctx.lineTo(originX + 10, originY);
  ctx.moveTo(originX, originY - 10);
  ctx.lineTo(originX, originY + 10);
  ctx.stroke();

  const traceLayer = (layer: PadLayerDim, polys: Point2[][] | null): boolean => {
    if (polys) {
      traceWorldPolys(ctx, polys, originX, originY, scale);
      return true;
    }
    if (layer.widthMm <= 0) return false;
    const lx = originX + (layer.offsetXMm || 0) * scale;
    const ly = originY - (layer.offsetYMm || 0) * scale;
    tracePadShape(
      ctx,
      lx,
      ly,
      layer.widthMm * scale,
      (layer.figure === "CIRCLE" ? layer.widthMm : layer.heightMm) * scale,
      layer.figure,
      (layer.cornerRadiusMm ?? 0) * scale,
      layer.corners
    );
    return true;
  };

  // 1. Anti-Pad (PTH)
  if (spec.isThrough && spec.antiPad.enabled && traceLayer(spec.antiPad, antiPolys)) {
    ctx.save();
    ctx.strokeStyle = isDark ? "rgba(56, 189, 248, 0.72)" : "rgba(2, 132, 199, 0.72)";
    ctx.lineWidth = 1.25;
    ctx.setLineDash([4, 3]);
    ctx.stroke();
    ctx.restore();
  }

  // 2. Solder Mask
  if (sm.enabled && traceLayer(sm, smPolys)) {
    ctx.fillStyle = pal.solderMaskFill;
    ctx.fill();
    ctx.strokeStyle = pal.solderMaskStroke;
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }

  // 3. Copper pad
  if (spec.copper.enabled && traceLayer(spec.copper, cuPolys)) {
    ctx.fillStyle = spec.isThrough ? pal.etchTopTh : pal.etchTop;
    ctx.fill();
  }

  // 4. Paste Mask
  if (pm.enabled && traceLayer(pm, pmPolys)) {
    const pat = buildPastePattern(ctx, pal);
    if (pat) {
      ctx.fillStyle = pat;
      ctx.fill();
    }
    ctx.strokeStyle = pal.pasteMaskStroke;
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }

  // 5. Drill / Slot hole
  if (spec.isThrough && spec.drill.holeType !== "NONE" && spec.drill.widthMm > 0) {
    const holeFig =
      spec.drill.holeType === "OVAL_SLOT"
        ? "OBLONG_X"
        : spec.drill.holeType === "RECTANGLE_SLOT"
          ? "RECTANGLE"
          : "CIRCLE";
    const dw = spec.drill.widthMm * scale;
    const dh = (holeFig === "CIRCLE" ? spec.drill.widthMm : spec.drill.heightMm) * scale;
    tracePadShape(ctx, originX, originY, dw, dh, holeFig);
    ctx.fillStyle = pal.drillFill;
    ctx.fill();
    ctx.strokeStyle = pal.drillStroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  // Compact bottom-left legend pill inside canvas
  const cuExp = spec.copper.shapeExpandMm ?? 0;
  const cuLabel = !spec.copper.enabled
    ? "无铜皮"
    : spec.copper.figure === "SHAPE"
      ? `铜 异形(${spec.copper.shapeName || "SHAPE"})${Math.abs(cuExp) > 1e-4 ? ` ${cuExp > 0 ? "+" : ""}${mmToUi(cuExp, unit)}/边` : ""}`
      : spec.copper.figure === "ROUNDED_RECTANGLE"
        ? `铜 ${mmToUi(spec.copper.widthMm, unit)}×${mmToUi(spec.copper.heightMm, unit)} R${mmToUi(spec.copper.cornerRadiusMm ?? 0, unit)}`
        : `铜 ${mmToUi(spec.copper.widthMm, unit)}×${mmToUi(spec.copper.figure === "CIRCLE" ? spec.copper.widthMm : spec.copper.heightMm, unit)}`;

  let smLabel = "阻焊关";
  if (sm.enabled) {
    if (sm.figure === "SHAPE") {
      const se = sm.shapeExpandMm ?? 0;
      if (sm.shapeSourceLayer === "COPPER") {
        smLabel = `阻焊 沿铜皮${se >= 0 ? "+" : ""}${mmToUi(se, unit)}/边`;
      } else {
        smLabel = `阻焊 异形(${sm.shapeName || "SHAPE"})${Math.abs(se) > 1e-4 ? ` ${se > 0 ? "+" : ""}${mmToUi(se, unit)}/边` : ""}`;
      }
    } else if (spec.copper.enabled) {
      const smExpMm = (sm.widthMm - spec.copper.widthMm) / 2;
      smLabel = `阻焊 ${smExpMm >= 0 ? "+" : ""}${mmToUi(smExpMm, unit)}/边`;
    } else {
      smLabel = `阻焊 ${mmToUi(sm.widthMm, unit)}×${mmToUi(sm.heightMm, unit)}`;
    }
  }
  const legendText = `${cuLabel} · ${smLabel}${spec.isThrough && spec.drill.widthMm > 0 ? ` · 孔 ${mmToUi(spec.drill.widthMm, unit)}` : ""} (${unit})`;

  ctx.font = "500 10px ui-monospace, SFMono-Regular, Consolas, monospace";
  const tw = ctx.measureText(legendText).width;
  ctx.fillStyle = pal.measureBg;
  ctx.beginPath();
  ctx.roundRect(8, h - 22, Math.min(w - 16, tw + 12), 16, 3);
  ctx.fill();
  ctx.fillStyle = isDark ? "#e2e8f0" : "#0f172a";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(legendText, 14, h - 14, w - 28);
}

export function PadEditorDialog({
  open,
  mode = "edit",
  initialPreset = "smd",
  padName,
  config,
  unit: initialUnit,
  isDark,
  activeDraPath,
  activeDraId,
  activeDraName,
  onOpenChange,
  onSaved
}: PadEditorDialogProps) {
  const isCreateMode = mode === "create";
  const [unit, setUnit] = useState<"mm" | "mil">(initialUnit);
  const [createPreset, setCreatePreset] = useState<PadCreatePreset>(initialPreset);
  const [isCustomName, setIsCustomName] = useState(false);
  const [allowOverwriteInCreate, setAllowOverwriteInCreate] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [spec, setSpec] = useState<PadstackSpec | null>(null);
  const [originalSpec, setOriginalSpec] = useState<PadstackSpec | null>(null);

  // Sync toggles
  const [linkMaskToCopper, setLinkMaskToCopper] = useState(true);
  const [syncInnerAndBotCopper, setSyncInnerAndBotCopper] = useState(true);

  // Save options
  const [saveMode, setSaveMode] = useState<"overwrite" | "save_as">("overwrite");
  const [newName, setNewName] = useState("");
  const [targetDir, setTargetDir] = useState("");
  const [createBackup, setCreateBackup] = useState(true);
  const [refreshDra, setRefreshDra] = useState(true);
  const [replacePinsInDra, setReplacePinsInDra] = useState(true);
  const [compilePsm, setCompilePsm] = useState(true);

  // String inputs synced with spec & unit for smooth decimal typing
  const [cuWStr, setCuWStr] = useState("");
  const [cuHStr, setCuHStr] = useState("");
  const [cuRadiusStr, setCuRadiusStr] = useState("");
  const [cuShapeExpStr, setCuShapeExpStr] = useState("0");
  const [smExpStr, setSmExpStr] = useState("");
  const [smWStr, setSmWStr] = useState("");
  const [smHStr, setSmHStr] = useState("");
  const [smRadiusStr, setSmRadiusStr] = useState("");
  const [pmExpStr, setPmExpStr] = useState("");
  const [pmWStr, setPmWStr] = useState("");
  const [pmHStr, setPmHStr] = useState("");
  const [pmRadiusStr, setPmRadiusStr] = useState("");
  const [drillWStr, setDrillWStr] = useState("");
  const [drillHStr, setDrillHStr] = useState("");
  const [antiClearStr, setAntiClearStr] = useState("");
  const [antiWStr, setAntiWStr] = useState("");
  const [antiHStr, setAntiHStr] = useState("");
  const [antiRadiusStr, setAntiRadiusStr] = useState("");

  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const syncStringsFromSpec = (s: PadstackSpec, u: "mm" | "mil") => {
    const sm = s.primaryEtchLayer === "BOTTOM" && !s.isThrough ? s.solderMaskBot : s.solderMaskTop;
    const pm = s.primaryEtchLayer === "BOTTOM" && !s.isThrough ? s.pasteMaskBot : s.pasteMaskTop;
    setCuWStr(mmToUi(s.copper.widthMm, u));
    setCuHStr(mmToUi(s.copper.figure === "CIRCLE" ? s.copper.widthMm : s.copper.heightMm, u));
    setCuRadiusStr(mmToUi(s.copper.cornerRadiusMm ?? 0, u));
    setCuShapeExpStr(mmToUi(s.copper.shapeExpandMm ?? 0, u));
    setSmWStr(mmToUi(sm.widthMm, u));
    setSmHStr(mmToUi(sm.figure === "CIRCLE" ? sm.widthMm : sm.heightMm, u));
    setSmRadiusStr(mmToUi(sm.cornerRadiusMm ?? 0, u));
    setSmExpStr(
      sm.figure === "SHAPE"
        ? mmToUi(sm.shapeExpandMm ?? 0, u)
        : mmToUi(sm.enabled ? (sm.widthMm - s.copper.widthMm) / 2 : 0.05, u)
    );
    setPmWStr(mmToUi(pm.widthMm, u));
    setPmHStr(mmToUi(pm.figure === "CIRCLE" ? pm.widthMm : pm.heightMm, u));
    setPmRadiusStr(mmToUi(pm.cornerRadiusMm ?? 0, u));
    setPmExpStr(
      pm.figure === "SHAPE"
        ? mmToUi(pm.shapeExpandMm ?? 0, u)
        : mmToUi(pm.enabled ? (pm.widthMm - s.copper.widthMm) / 2 : 0, u)
    );
    setDrillWStr(mmToUi(s.drill.widthMm, u));
    setDrillHStr(mmToUi(s.drill.heightMm, u));
    setAntiWStr(mmToUi(s.antiPad.widthMm, u));
    setAntiHStr(mmToUi(s.antiPad.figure === "CIRCLE" ? s.antiPad.widthMm : s.antiPad.heightMm, u));
    setAntiRadiusStr(mmToUi(s.antiPad.cornerRadiusMm ?? 0, u));
    setAntiClearStr(mmToUi(s.antiPad.enabled ? (s.antiPad.widthMm - s.copper.widthMm) / 2 : 0.25, u));
  };

  useEffect(() => {
    setUnit(initialUnit);
  }, [initialUnit, open]);

  useEffect(() => {
    if (!open) return;
    if (isCreateMode) {
      const defaultDir = config.padDirs[0] || config.draDirs[0] || "";
      const draft = buildCreatePadSpec(initialPreset, defaultDir);
      setLoading(false);
      setErrorText(null);
      setCreatePreset(initialPreset);
      setIsCustomName(false);
      setAllowOverwriteInCreate(false);
      setSpec(draft);
      setOriginalSpec(draft);
      syncStringsFromSpec(draft, initialUnit);
      setSaveMode("save_as");
      setNewName(suggestCreatePadName(initialPreset, draft, initialUnit));
      setTargetDir(defaultDir);
      setRefreshDra(false);
      setReplacePinsInDra(false);
      return;
    }
    if (!padName.trim()) return;
    let alive = true;
    setLoading(true);
    setErrorText(null);
    setSpec(null);
    setOriginalSpec(null);
    void boomflowApi
      .footprintHubReadPad({
        config,
        padName: padName.trim(),
        draPath: activeDraPath || null
      })
      .then((loaded) => {
        if (!alive) return;
        const normalized: PadstackSpec = {
          ...loaded,
          copper: { ...loaded.copper, figure: normalizeEditableFigure(loaded.copper.figure) },
          solderMaskTop: { ...loaded.solderMaskTop, figure: normalizeEditableFigure(loaded.solderMaskTop.figure) },
          solderMaskBot: { ...loaded.solderMaskBot, figure: normalizeEditableFigure(loaded.solderMaskBot.figure) },
          pasteMaskTop: { ...loaded.pasteMaskTop, figure: normalizeEditableFigure(loaded.pasteMaskTop.figure) },
          pasteMaskBot: { ...loaded.pasteMaskBot, figure: normalizeEditableFigure(loaded.pasteMaskBot.figure) },
          antiPad: { ...loaded.antiPad, figure: normalizeEditableFigure(loaded.antiPad.figure) }
        };
        setSpec(normalized);
        setOriginalSpec(normalized);
        syncStringsFromSpec(normalized, initialUnit);
        setSaveMode(normalized.isStandardLib || !normalized.filePath ? "save_as" : "overwrite");
        setNewName(normalized.filePath ? `${normalized.name}_mod` : normalized.name);
        setTargetDir(normalized.defaultSaveDir || "");
        setRefreshDra(Boolean(activeDraPath));
        setReplacePinsInDra(true);
      })
      .catch((err) => {
        if (!alive) return;
        setErrorText(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, isCreateMode, initialPreset, padName, config, activeDraPath, initialUnit]);

  // Keep auto-suggested pad name synced in Create mode until user types a custom name
  useEffect(() => {
    if (!open || !isCreateMode || isCustomName || !spec) return;
    setNewName(suggestCreatePadName(createPreset, spec, unit));
  }, [open, isCreateMode, isCustomName, createPreset, spec, unit]);

  const handleSelectCreatePreset = (nextPreset: PadCreatePreset) => {
    const defaultDir = targetDir || config.padDirs[0] || config.draDirs[0] || "";
    const draft = buildCreatePadSpec(nextPreset, defaultDir);
    setCreatePreset(nextPreset);
    setSpec(draft);
    setOriginalSpec(draft);
    syncStringsFromSpec(draft, unit);
    if (!isCustomName) {
      setNewName(suggestCreatePadName(nextPreset, draft, unit));
    }
  };

  useLayoutEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !spec) return;
    drawPadstackPreview(canvas, spec, unit, isDark);
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(() => drawPadstackPreview(canvas, spec, unit, isDark));
    obs.observe(canvas);
    return () => obs.disconnect();
  }, [spec, unit, isDark]);

  const handleToggleUnit = (nextUnit: "mm" | "mil") => {
    if (nextUnit === unit) return;
    setUnit(nextUnit);
    if (spec) syncStringsFromSpec(spec, nextUnit);
  };

  const applyPrimaryMaskUpdate = (
    prev: PadstackSpec,
    kind: "sm" | "pm",
    updater: (layer: PadLayerDim) => PadLayerDim
  ): PadstackSpec => {
    if (kind === "sm") {
      if (prev.isThrough) {
        const nextTop = updater(prev.solderMaskTop);
        return { ...prev, solderMaskTop: nextTop, solderMaskBot: { ...nextTop } };
      }
      if (prev.primaryEtchLayer === "BOTTOM") {
        return { ...prev, solderMaskBot: updater(prev.solderMaskBot) };
      }
      return { ...prev, solderMaskTop: updater(prev.solderMaskTop) };
    }
    if (prev.primaryEtchLayer === "BOTTOM" && !prev.isThrough) {
      return { ...prev, pasteMaskBot: updater(prev.pasteMaskBot) };
    }
    return { ...prev, pasteMaskTop: updater(prev.pasteMaskTop) };
  };

  const handleFigureChange = (nextFig: PadFigureKind) => {
    if (!spec) return;
    if (nextFig === "SHAPE") {
      const fallbackName =
        spec.copper.shapeName ||
        originalSpec?.copper.shapeName ||
        spec.availableShapes?.[0] ||
        "";
      const next: PadstackSpec = {
        ...spec,
        copper: {
          ...spec.copper,
          enabled: true,
          figure: "SHAPE",
          shapeName: fallbackName,
          contours:
            fallbackName && fallbackName === originalSpec?.copper.shapeName
              ? originalSpec.copper.contours
              : spec.copper.contours,
          shapeExpandMm: 0,
          shapeSourceLayer: "SELF"
        }
      };
      setSpec(next);
      syncStringsFromSpec(next, unit);
      return;
    }
    const isSqOrCir = nextFig === "CIRCLE" || nextFig === "SQUARE";
    const isRounded = nextFig === "ROUNDED_RECTANGLE";
    const nextCuW = clampPos(spec.copper.widthMm || 0.5);
    const nextCuH = isSqOrCir ? nextCuW : clampPos(spec.copper.heightMm || nextCuW);
    const nextCuR = isRounded
      ? spec.copper.cornerRadiusMm && spec.copper.cornerRadiusMm > 0
        ? Math.min(spec.copper.cornerRadiusMm, maxCornerRadiusMm(nextCuW, nextCuH))
        : defaultCornerRadiusMm(nextCuW, nextCuH)
      : 0;
    const nextCorners = isRounded ? formatCornersSet(parseCornersSet(spec.copper.corners)) : null;
    const smExp = uiToMm(smExpStr, unit) ?? 0.05;
    const pmExp = uiToMm(pmExpStr, unit) ?? 0;
    const antiClear = uiToMm(antiClearStr, unit) ?? 0.25;

    let next: PadstackSpec = {
      ...spec,
      copper: {
        ...spec.copper,
        enabled: true,
        figure: nextFig,
        widthMm: nextCuW,
        heightMm: nextCuH,
        cornerRadiusMm: nextCuR,
        corners: nextCorners,
        shapeExpandMm: 0
      }
    };
    if (next.isThrough && syncInnerAndBotCopper) {
      next = {
        ...next,
        internalCopper: next.internalCopper.enabled
          ? {
              ...next.internalCopper,
              figure: nextFig,
              widthMm: nextCuW,
              heightMm: nextCuH,
              cornerRadiusMm: nextCuR,
              corners: nextCorners
            }
          : next.internalCopper,
        bottomCopper: next.bottomCopper.enabled
          ? {
              ...next.bottomCopper,
              figure: nextFig,
              widthMm: nextCuW,
              heightMm: nextCuH,
              cornerRadiusMm: nextCuR,
              corners: nextCorners
            }
          : next.bottomCopper
      };
    }
    next = applyPrimaryMaskUpdate(next, "sm", (l) => {
      if (!l.enabled || (l.figure === "SHAPE" && l.shapeSourceLayer !== "COPPER")) return l;
      const nw = clampPos(nextCuW + smExp * 2);
      const nh = clampPos(nextCuH + smExp * 2);
      return {
        ...l,
        figure: nextFig,
        widthMm: nw,
        heightMm: nh,
        cornerRadiusMm: isRounded ? deriveOffsetCornerRadiusMm(nextCuR, smExp, nw, nh) : 0,
        corners: nextCorners,
        shapeExpandMm: 0,
        shapeSourceLayer: "SELF"
      };
    });
    next = applyPrimaryMaskUpdate(next, "pm", (l) => {
      if (!l.enabled || (l.figure === "SHAPE" && l.shapeSourceLayer !== "COPPER")) return l;
      const nw = clampPos(nextCuW + pmExp * 2);
      const nh = clampPos(nextCuH + pmExp * 2);
      return {
        ...l,
        figure: nextFig,
        widthMm: nw,
        heightMm: nh,
        cornerRadiusMm: isRounded ? deriveOffsetCornerRadiusMm(nextCuR, pmExp, nw, nh) : 0,
        corners: nextCorners,
        shapeExpandMm: 0,
        shapeSourceLayer: "SELF"
      };
    });
    if (next.isThrough && next.antiPad.enabled && next.antiPad.figure !== "SHAPE") {
      const nw = clampPos(nextCuW + antiClear * 2);
      const nh = clampPos(nextCuH + antiClear * 2);
      next = {
        ...next,
        antiPad: {
          ...next.antiPad,
          figure: nextFig,
          widthMm: nw,
          heightMm: nh,
          cornerRadiusMm: isRounded ? deriveOffsetCornerRadiusMm(nextCuR, antiClear, nw, nh) : 0,
          corners: nextCorners
        }
      };
    }
    setSpec(next);
    syncStringsFromSpec(next, unit);
  };

  const handleCopperRadiusChange = (raw: string) => {
    setCuRadiusStr(raw);
    if (!spec) return;
    const rMm = uiToMm(raw, unit);
    if (rMm === null || rMm < 0) return;
    const effectiveR = Math.min(rMm, maxCornerRadiusMm(spec.copper.widthMm, spec.copper.heightMm));

    let next: PadstackSpec = {
      ...spec,
      copper: {
        ...spec.copper,
        cornerRadiusMm: rMm,
        corners: spec.copper.corners || DEFAULT_ROUNDED_CORNERS
      }
    };
    if (next.isThrough && syncInnerAndBotCopper) {
      next = {
        ...next,
        internalCopper:
          next.internalCopper.enabled && next.internalCopper.figure === "ROUNDED_RECTANGLE"
            ? { ...next.internalCopper, cornerRadiusMm: rMm }
            : next.internalCopper,
        bottomCopper:
          next.bottomCopper.enabled && next.bottomCopper.figure === "ROUNDED_RECTANGLE"
            ? { ...next.bottomCopper, cornerRadiusMm: rMm }
            : next.bottomCopper
      };
    }
    if (linkMaskToCopper) {
      const oldSm = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.solderMaskBot : spec.solderMaskTop;
      const oldPm = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.pasteMaskBot : spec.pasteMaskTop;
      const smExp = (oldSm.widthMm - spec.copper.widthMm) / 2;
      const pmExp = (oldPm.widthMm - spec.copper.widthMm) / 2;
      const antiClr = (spec.antiPad.widthMm - spec.copper.widthMm) / 2;
      next = applyPrimaryMaskUpdate(next, "sm", (l) =>
        l.enabled && l.figure === "ROUNDED_RECTANGLE"
          ? { ...l, cornerRadiusMm: deriveOffsetCornerRadiusMm(effectiveR, smExp, l.widthMm, l.heightMm) }
          : l
      );
      next = applyPrimaryMaskUpdate(next, "pm", (l) =>
        l.enabled && l.figure === "ROUNDED_RECTANGLE"
          ? { ...l, cornerRadiusMm: deriveOffsetCornerRadiusMm(effectiveR, pmExp, l.widthMm, l.heightMm) }
          : l
      );
      if (next.isThrough && next.antiPad.enabled && next.antiPad.figure === "ROUNDED_RECTANGLE") {
        next = {
          ...next,
          antiPad: {
            ...next.antiPad,
            cornerRadiusMm: deriveOffsetCornerRadiusMm(effectiveR, antiClr, next.antiPad.widthMm, next.antiPad.heightMm)
          }
        };
      }
      const nextSm = next.primaryEtchLayer === "BOTTOM" && !next.isThrough ? next.solderMaskBot : next.solderMaskTop;
      const nextPm = next.primaryEtchLayer === "BOTTOM" && !next.isThrough ? next.pasteMaskBot : next.pasteMaskTop;
      setSmRadiusStr(mmToUi(nextSm.cornerRadiusMm ?? 0, unit));
      setPmRadiusStr(mmToUi(nextPm.cornerRadiusMm ?? 0, unit));
      setAntiRadiusStr(mmToUi(next.antiPad.cornerRadiusMm ?? 0, unit));
    }
    setSpec(next);
  };

  const handleCopperCornersChange = (nextCorners: string) => {
    if (!spec) return;
    let next: PadstackSpec = {
      ...spec,
      copper: { ...spec.copper, corners: nextCorners }
    };
    if (next.isThrough && syncInnerAndBotCopper) {
      next = {
        ...next,
        internalCopper:
          next.internalCopper.enabled && next.internalCopper.figure === "ROUNDED_RECTANGLE"
            ? { ...next.internalCopper, corners: nextCorners }
            : next.internalCopper,
        bottomCopper:
          next.bottomCopper.enabled && next.bottomCopper.figure === "ROUNDED_RECTANGLE"
            ? { ...next.bottomCopper, corners: nextCorners }
            : next.bottomCopper
      };
    }
    if (linkMaskToCopper) {
      next = applyPrimaryMaskUpdate(next, "sm", (l) =>
        l.enabled && l.figure === "ROUNDED_RECTANGLE" ? { ...l, corners: nextCorners } : l
      );
      next = applyPrimaryMaskUpdate(next, "pm", (l) =>
        l.enabled && l.figure === "ROUNDED_RECTANGLE" ? { ...l, corners: nextCorners } : l
      );
      if (next.isThrough && next.antiPad.enabled && next.antiPad.figure === "ROUNDED_RECTANGLE") {
        next = { ...next, antiPad: { ...next.antiPad, corners: nextCorners } };
      }
    }
    setSpec(next);
  };

  const handleToggleCopperCorner = (code: string) => {
    if (!spec) return;
    const set = parseCornersSet(spec.copper.corners);
    if (set.has(code)) {
      if (set.size <= 1) return;
      set.delete(code);
    } else {
      set.add(code);
    }
    handleCopperCornersChange(formatCornersSet(set));
  };

  const handleCopperShapeExpandChange = (raw: string) => {
    setCuShapeExpStr(raw);
    if (!spec) return;
    const expMm = uiToMm(raw, unit);
    if (expMm === null) return;
    setSpec({
      ...spec,
      copper: { ...spec.copper, enabled: true, figure: "SHAPE", shapeExpandMm: expMm }
    });
  };

  const handleCopperShapeNameChange = (nextName: string) => {
    if (!spec) return;
    const trimmed = nextName.trim();
    const isOrig = Boolean(trimmed && trimmed === originalSpec?.copper.shapeName);
    setSpec({
      ...spec,
      copper: {
        ...spec.copper,
        enabled: true,
        figure: "SHAPE",
        shapeName: trimmed,
        contours: isOrig ? originalSpec?.copper.contours ?? null : null,
        shapeExpandMm: 0,
        shapeSourceLayer: "SELF"
      }
    });
    setCuShapeExpStr("0");
  };

  const handleMaskFigureChange = (kind: "sm" | "pm", nextFig: PadFigureKind) => {
    if (!spec) return;
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => {
      if (nextFig === "SHAPE") {
        const origLayer =
          kind === "sm"
            ? spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
              ? originalSpec?.solderMaskBot
              : originalSpec?.solderMaskTop
            : spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
              ? originalSpec?.pasteMaskBot
              : originalSpec?.pasteMaskTop;
        const canDeriveFromCopper = spec.copper.figure === "SHAPE" && Boolean(spec.copper.contours?.length);
        const origHasShape = origLayer?.figure === "SHAPE" && Boolean(origLayer.shapeName);
        return {
          ...l,
          enabled: true,
          figure: "SHAPE",
          shapeName: origHasShape ? origLayer?.shapeName : l.shapeName || spec.copper.shapeName || "",
          contours: origHasShape ? origLayer?.contours ?? null : l.contours ?? null,
          shapeSourceLayer: origHasShape ? "SELF" : canDeriveFromCopper ? "COPPER" : "SELF",
          shapeExpandMm: origHasShape ? 0 : kind === "sm" ? 0.05 : 0
        };
      }
      const isSqOrCir = nextFig === "CIRCLE" || nextFig === "SQUARE";
      const isRounded = nextFig === "ROUNDED_RECTANGLE";
      const baseW = clampPos(spec.copper.widthMm || l.widthMm || 0.5);
      const baseH = isSqOrCir ? baseW : clampPos(spec.copper.heightMm || l.heightMm || baseW);
      const defExp = kind === "sm" ? 0.05 : 0;
      const nw = clampPos(baseW + defExp * 2);
      const nh = clampPos(baseH + defExp * 2);
      const nextR = isRounded
        ? spec.copper.figure === "ROUNDED_RECTANGLE"
          ? deriveOffsetCornerRadiusMm(spec.copper.cornerRadiusMm ?? 0, defExp, nw, nh)
          : defaultCornerRadiusMm(nw, nh)
        : 0;
      return {
        ...l,
        enabled: true,
        figure: nextFig,
        widthMm: nw,
        heightMm: nh,
        cornerRadiusMm: nextR,
        corners: isRounded ? spec.copper.corners || DEFAULT_ROUNDED_CORNERS : null,
        shapeExpandMm: 0,
        shapeSourceLayer: "SELF"
      };
    });
    setSpec(next);
    syncStringsFromSpec(next, unit);
  };

  const handleMaskShapeSourceChange = (kind: "sm" | "pm", src: "SELF" | "COPPER") => {
    if (!spec) return;
    const defaultExp = src === "COPPER" ? (kind === "sm" ? 0.05 : 0) : 0;
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => ({
      ...l,
      enabled: true,
      figure: "SHAPE",
      shapeSourceLayer: src,
      shapeExpandMm: defaultExp
    }));
    setSpec(next);
    if (kind === "sm") setSmExpStr(mmToUi(defaultExp, unit));
    else setPmExpStr(mmToUi(defaultExp, unit));
  };

  const handleMaskShapeExpandChange = (kind: "sm" | "pm", raw: string, forceCopperSource = false) => {
    if (kind === "sm") setSmExpStr(raw);
    else setPmExpStr(raw);
    if (!spec) return;
    const expMm = uiToMm(raw, unit);
    if (expMm === null) return;
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => ({
      ...l,
      enabled: true,
      figure: "SHAPE",
      shapeSourceLayer: forceCopperSource ? "COPPER" : l.shapeSourceLayer || "SELF",
      shapeExpandMm: expMm
    }));
    setSpec(next);
  };

  const handleMaskShapeNameChange = (kind: "sm" | "pm", nextName: string) => {
    if (!spec) return;
    const trimmed = nextName.trim();
    const origLayer =
      kind === "sm"
        ? spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
          ? originalSpec?.solderMaskBot
          : originalSpec?.solderMaskTop
        : spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
          ? originalSpec?.pasteMaskBot
          : originalSpec?.pasteMaskTop;
    const isOrig = Boolean(trimmed && trimmed === origLayer?.shapeName);
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => ({
      ...l,
      enabled: true,
      figure: "SHAPE",
      shapeName: trimmed,
      contours: isOrig ? origLayer?.contours ?? null : null,
      shapeSourceLayer: "SELF",
      shapeExpandMm: 0
    }));
    setSpec(next);
    if (kind === "sm") setSmExpStr("0");
    else setPmExpStr("0");
  };

  const handleCopperSizeChange = (axis: "w" | "h", raw: string) => {
    if (axis === "w") setCuWStr(raw);
    else setCuHStr(raw);
    if (!spec) return;
    const mm = uiToMm(raw, unit);
    if (mm === null || mm <= 0) return;

    const lockedSquare = spec.copper.figure === "CIRCLE" || spec.copper.figure === "SQUARE";
    const nextW = axis === "w" ? mm : lockedSquare ? mm : spec.copper.widthMm;
    const nextH = axis === "h" ? mm : lockedSquare ? mm : spec.copper.heightMm;
    if (lockedSquare) {
      if (axis === "w") setCuHStr(raw);
      else setCuWStr(raw);
    }

    const oldSm = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.solderMaskBot : spec.solderMaskTop;
    const oldPm = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.pasteMaskBot : spec.pasteMaskTop;
    const smExpW = (oldSm.widthMm - spec.copper.widthMm) / 2;
    const smExpH = (oldSm.heightMm - spec.copper.heightMm) / 2;
    const pmExpW = (oldPm.widthMm - spec.copper.widthMm) / 2;
    const pmExpH = (oldPm.heightMm - spec.copper.heightMm) / 2;
    const antiExpW = (spec.antiPad.widthMm - spec.copper.widthMm) / 2;
    const antiExpH = (spec.antiPad.heightMm - spec.copper.heightMm) / 2;

    let next: PadstackSpec = {
      ...spec,
      copper: { ...spec.copper, enabled: true, widthMm: nextW, heightMm: nextH }
    };
    if (next.isThrough && syncInnerAndBotCopper) {
      next = {
        ...next,
        internalCopper: next.internalCopper.enabled
          ? { ...next.internalCopper, widthMm: nextW, heightMm: nextH }
          : next.internalCopper,
        bottomCopper: next.bottomCopper.enabled
          ? { ...next.bottomCopper, widthMm: nextW, heightMm: nextH }
          : next.bottomCopper
      };
    }
    if (linkMaskToCopper) {
      const cuEffR =
        spec.copper.figure === "ROUNDED_RECTANGLE"
          ? Math.min(spec.copper.cornerRadiusMm ?? 0, maxCornerRadiusMm(nextW, nextH))
          : 0;
      next = applyPrimaryMaskUpdate(next, "sm", (l) => {
        if (!l.enabled) return l;
        const nw = clampPos(nextW + smExpW * 2);
        const nh = clampPos(nextH + smExpH * 2);
        return {
          ...l,
          widthMm: nw,
          heightMm: nh,
          cornerRadiusMm:
            l.figure === "ROUNDED_RECTANGLE" && spec.copper.figure === "ROUNDED_RECTANGLE"
              ? deriveOffsetCornerRadiusMm(cuEffR, smExpW, nw, nh)
              : l.cornerRadiusMm
        };
      });
      next = applyPrimaryMaskUpdate(next, "pm", (l) => {
        if (!l.enabled) return l;
        const nw = clampPos(nextW + pmExpW * 2);
        const nh = clampPos(nextH + pmExpH * 2);
        return {
          ...l,
          widthMm: nw,
          heightMm: nh,
          cornerRadiusMm:
            l.figure === "ROUNDED_RECTANGLE" && spec.copper.figure === "ROUNDED_RECTANGLE"
              ? deriveOffsetCornerRadiusMm(cuEffR, pmExpW, nw, nh)
              : l.cornerRadiusMm
        };
      });
      if (next.isThrough && next.antiPad.enabled) {
        const nw = clampPos(nextW + antiExpW * 2);
        const nh = clampPos(nextH + antiExpH * 2);
        next = {
          ...next,
          antiPad: {
            ...next.antiPad,
            widthMm: nw,
            heightMm: nh,
            cornerRadiusMm:
              next.antiPad.figure === "ROUNDED_RECTANGLE" && spec.copper.figure === "ROUNDED_RECTANGLE"
                ? deriveOffsetCornerRadiusMm(cuEffR, antiExpW, nw, nh)
                : next.antiPad.cornerRadiusMm
          }
        };
      }
      const nextSm = next.primaryEtchLayer === "BOTTOM" && !next.isThrough ? next.solderMaskBot : next.solderMaskTop;
      const nextPm = next.primaryEtchLayer === "BOTTOM" && !next.isThrough ? next.pasteMaskBot : next.pasteMaskTop;
      setSmWStr(mmToUi(nextSm.widthMm, unit));
      setSmHStr(mmToUi(nextSm.heightMm, unit));
      setSmRadiusStr(mmToUi(nextSm.cornerRadiusMm ?? 0, unit));
      setPmWStr(mmToUi(nextPm.widthMm, unit));
      setPmHStr(mmToUi(nextPm.heightMm, unit));
      setPmRadiusStr(mmToUi(nextPm.cornerRadiusMm ?? 0, unit));
      setAntiWStr(mmToUi(next.antiPad.widthMm, unit));
      setAntiHStr(mmToUi(next.antiPad.heightMm, unit));
      setAntiRadiusStr(mmToUi(next.antiPad.cornerRadiusMm ?? 0, unit));
    }
    setSpec(next);
  };

  const handleMaskExpansionChange = (kind: "sm" | "pm", raw: string) => {
    if (kind === "sm") setSmExpStr(raw);
    else setPmExpStr(raw);
    if (!spec) return;
    const expMm = uiToMm(raw, unit);
    if (expMm === null) return;
    const nw = clampPos(spec.copper.widthMm + expMm * 2);
    const nh = clampPos(
      (spec.copper.figure === "CIRCLE" ? spec.copper.widthMm : spec.copper.heightMm) + expMm * 2
    );
    const cuEffR =
      spec.copper.figure === "ROUNDED_RECTANGLE"
        ? Math.min(spec.copper.cornerRadiusMm ?? 0, maxCornerRadiusMm(spec.copper.widthMm, spec.copper.heightMm))
        : 0;
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => {
      const fig = l.enabled ? l.figure : spec.copper.figure;
      const nextR =
        fig === "ROUNDED_RECTANGLE"
          ? spec.copper.figure === "ROUNDED_RECTANGLE"
            ? deriveOffsetCornerRadiusMm(cuEffR, expMm, nw, nh)
            : Math.min(l.cornerRadiusMm ?? 0, maxCornerRadiusMm(nw, nh))
          : 0;
      return {
        ...l,
        enabled: true,
        figure: fig,
        widthMm: nw,
        heightMm: nh,
        cornerRadiusMm: nextR,
        corners: fig === "ROUNDED_RECTANGLE" ? l.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS : l.corners
      };
    });
    setSpec(next);
    const updated =
      kind === "sm"
        ? next.primaryEtchLayer === "BOTTOM" && !next.isThrough
          ? next.solderMaskBot
          : next.solderMaskTop
        : next.primaryEtchLayer === "BOTTOM" && !next.isThrough
          ? next.pasteMaskBot
          : next.pasteMaskTop;
    if (kind === "sm") {
      setSmWStr(mmToUi(nw, unit));
      setSmHStr(mmToUi(nh, unit));
      setSmRadiusStr(mmToUi(updated.cornerRadiusMm ?? 0, unit));
    } else {
      setPmWStr(mmToUi(nw, unit));
      setPmHStr(mmToUi(nh, unit));
      setPmRadiusStr(mmToUi(updated.cornerRadiusMm ?? 0, unit));
    }
  };

  const handleMaskRadiusChange = (kind: "sm" | "pm", raw: string) => {
    if (kind === "sm") setSmRadiusStr(raw);
    else setPmRadiusStr(raw);
    if (!spec) return;
    const rMm = uiToMm(raw, unit);
    if (rMm === null || rMm < 0) return;
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => ({
      ...l,
      enabled: true,
      cornerRadiusMm: rMm,
      corners: l.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS
    }));
    setSpec(next);
  };

  const handleMaskAbsSizeChange = (kind: "sm" | "pm", axis: "w" | "h", raw: string) => {
    if (kind === "sm") {
      if (axis === "w") setSmWStr(raw);
      else setSmHStr(raw);
    } else {
      if (axis === "w") setPmWStr(raw);
      else setPmHStr(raw);
    }
    if (!spec) return;
    const mm = uiToMm(raw, unit);
    if (mm === null || mm <= 0) return;
    const cur =
      kind === "sm"
        ? spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
          ? spec.solderMaskBot
          : spec.solderMaskTop
        : spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
          ? spec.pasteMaskBot
          : spec.pasteMaskTop;
    const locked = cur.figure === "CIRCLE" || cur.figure === "SQUARE";
    const nw = axis === "w" ? mm : locked ? mm : cur.widthMm;
    const nh = axis === "h" ? mm : locked ? mm : cur.heightMm;
    if (locked) {
      if (kind === "sm") {
        if (axis === "w") setSmHStr(raw);
        else setSmWStr(raw);
      } else {
        if (axis === "w") setPmHStr(raw);
        else setPmWStr(raw);
      }
    }
    const next = applyPrimaryMaskUpdate(spec, kind, (l) => ({ ...l, enabled: true, widthMm: nw, heightMm: nh }));
    setSpec(next);
    const expStr = mmToUi((nw - spec.copper.widthMm) / 2, unit);
    if (kind === "sm") setSmExpStr(expStr);
    else setPmExpStr(expStr);
  };

  const handleAntiClearChange = (raw: string) => {
    setAntiClearStr(raw);
    if (!spec) return;
    const clr = uiToMm(raw, unit);
    if (clr === null) return;
    const nw = clampPos(spec.copper.widthMm + clr * 2);
    const nh = clampPos((spec.copper.figure === "CIRCLE" ? spec.copper.widthMm : spec.copper.heightMm) + clr * 2);
    const fig = spec.antiPad.enabled ? spec.antiPad.figure : spec.copper.figure;
    const cuEffR =
      spec.copper.figure === "ROUNDED_RECTANGLE"
        ? Math.min(spec.copper.cornerRadiusMm ?? 0, maxCornerRadiusMm(spec.copper.widthMm, spec.copper.heightMm))
        : 0;
    const nextR =
      fig === "ROUNDED_RECTANGLE"
        ? spec.copper.figure === "ROUNDED_RECTANGLE"
          ? deriveOffsetCornerRadiusMm(cuEffR, clr, nw, nh)
          : Math.min(spec.antiPad.cornerRadiusMm ?? 0, maxCornerRadiusMm(nw, nh))
        : 0;
    setSpec({
      ...spec,
      antiPad: {
        ...spec.antiPad,
        enabled: true,
        figure: fig,
        widthMm: nw,
        heightMm: nh,
        cornerRadiusMm: nextR,
        corners: fig === "ROUNDED_RECTANGLE" ? spec.antiPad.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS : spec.antiPad.corners
      }
    });
    setAntiWStr(mmToUi(nw, unit));
    setAntiHStr(mmToUi(nh, unit));
    setAntiRadiusStr(mmToUi(nextR, unit));
  };

  const handleAntiRadiusChange = (raw: string) => {
    setAntiRadiusStr(raw);
    if (!spec) return;
    const rMm = uiToMm(raw, unit);
    if (rMm === null || rMm < 0) return;
    setSpec({
      ...spec,
      antiPad: {
        ...spec.antiPad,
        enabled: true,
        cornerRadiusMm: rMm,
        corners: spec.antiPad.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS
      }
    });
  };

  const handleAntiAbsSizeChange = (axis: "w" | "h", raw: string) => {
    if (axis === "w") setAntiWStr(raw);
    else setAntiHStr(raw);
    if (!spec) return;
    const mm = uiToMm(raw, unit);
    if (mm === null || mm <= 0) return;
    const locked = spec.antiPad.figure === "CIRCLE" || spec.antiPad.figure === "SQUARE";
    const nw = axis === "w" ? mm : locked ? mm : spec.antiPad.widthMm;
    const nh = axis === "h" ? mm : locked ? mm : spec.antiPad.heightMm;
    if (locked) {
      if (axis === "w") setAntiHStr(raw);
      else setAntiWStr(raw);
    }
    setSpec({ ...spec, antiPad: { ...spec.antiPad, enabled: true, widthMm: nw, heightMm: nh } });
    setAntiClearStr(mmToUi((nw - spec.copper.widthMm) / 2, unit));
  };

  const handlePickTargetDir = async () => {
    const picked = await boomflowApi.pickDirectory();
    if (picked) setTargetDir(picked);
  };

  const handleSave = async () => {
    if (!spec) return;
    const effectiveSaveMode = isCreateMode ? "create" : saveMode;
    const trimmedNew = newName.trim().replace(/\.pad$/i, "");
    if ((isCreateMode || saveMode === "save_as") && !trimmedNew) {
      toast.error(isCreateMode ? "请填写新焊盘名称" : "请填写另存为的新焊盘名称");
      return;
    }
    if ((isCreateMode || saveMode === "save_as") && !targetDir.trim()) {
      toast.error("请选择保存目录");
      return;
    }
    if (spec.copper.enabled) {
      if (spec.copper.figure === "SHAPE") {
        if (!spec.copper.shapeName?.trim() && !spec.copper.contours?.length) {
          toast.error("异形铜皮请选择本地 .ssm 符号");
          return;
        }
      } else if (spec.copper.widthMm <= 0 || spec.copper.heightMm <= 0) {
        toast.error("铜皮尺寸必须大于 0");
        return;
      }
    }
    const validateRoundedRadius = (label: string, layer: PadLayerDim): boolean => {
      if (!layer.enabled || layer.figure !== "ROUNDED_RECTANGLE") return true;
      const r = layer.cornerRadiusMm ?? 0;
      const maxR = maxCornerRadiusMm(layer.widthMm, layer.heightMm);
      if (r < 0) {
        toast.error(`${label}圆角半径不能小于 0`);
        return false;
      }
      if (r > maxR + 0.0005) {
        toast.error(`${label}圆角半径不能大于短边的一半（上限 ${mmToUi(maxR, unit)} ${unit}）`);
        return false;
      }
      return true;
    };
    const smCheck = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.solderMaskBot : spec.solderMaskTop;
    const pmCheck = spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough ? spec.pasteMaskBot : spec.pasteMaskTop;
    if (
      !validateRoundedRadius("铜皮", spec.copper) ||
      !validateRoundedRadius("阻焊", smCheck) ||
      !validateRoundedRadius("钢网", pmCheck) ||
      (spec.isThrough && !validateRoundedRadius("Anti-Pad ", spec.antiPad))
    ) {
      return;
    }
    if (spec.isThrough && spec.drill.holeType !== "NONE" && spec.drill.widthMm <= 0) {
      toast.error("通孔焊盘的钻孔直径/槽宽必须大于 0");
      return;
    }

    setSaving(true);
    try {
      const res = await boomflowApi.footprintHubSavePad({
        config,
        origName: isCreateMode ? "" : spec.name,
        origFilePath: isCreateMode ? "" : spec.filePath,
        saveMode: effectiveSaveMode,
        newName: trimmedNew,
        targetDir: targetDir.trim(),
        createBackup,
        failIfExists: isCreateMode ? !allowOverwriteInCreate : false,
        spec: isCreateMode ? { ...spec, name: trimmedNew } : spec,
        refreshDraPath: !isCreateMode && refreshDra && activeDraPath ? activeDraPath : null,
        refreshDraId: !isCreateMode && refreshDra && activeDraId ? activeDraId : null,
        replacePinsInDra: !isCreateMode && saveMode === "save_as" ? replacePinsInDra : true,
        compilePsm,
        psmOutputDir: config.psmOutputDir
      });
      toast.success(res.notes.join(" · ") || `已保存 ${res.padName}.pad`);
      onSaved(res);
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const activeSm = spec
    ? spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
      ? spec.solderMaskBot
      : spec.solderMaskTop
    : null;
  const activePm = spec
    ? spec.primaryEtchLayer === "BOTTOM" && !spec.isThrough
      ? spec.pasteMaskBot
      : spec.pasteMaskTop
    : null;
  const cuShapePresets = unit === "mil" ? CU_SHAPE_PRESETS_MIL : CU_SHAPE_PRESETS_MM;
  const smPresets = unit === "mil" ? SM_PRESETS_MIL : SM_PRESETS_MM;
  const pmPresets = unit === "mil" ? PM_PRESETS_MIL : PM_PRESETS_MM;
  const roundedPresets = unit === "mil" ? ROUNDED_RADIUS_PRESETS_MIL : ROUNDED_RADIUS_PRESETS_MM;
  const cuMaxR = spec ? maxCornerRadiusMm(spec.copper.widthMm, spec.copper.heightMm) : 0;
  const cuRadiusVal = spec?.copper.cornerRadiusMm ?? 0;
  const cuRadiusOverflow = Boolean(
    spec && spec.copper.figure === "ROUNDED_RECTANGLE" && cuRadiusVal > cuMaxR + 0.0005
  );
  const activeCornerSet = parseCornersSet(spec?.copper.corners);
  const shapeOptions: SearchComboboxOption[] = (spec?.availableShapes ?? []).map((name) => ({
    value: name,
    label: name,
    description: ".ssm"
  }));
  const hasCopperShapeContour = Boolean(spec?.copper.figure === "SHAPE" && spec.copper.contours?.length);
  const willCompileDerivedSsm = Boolean(
    spec &&
      ((spec.copper.enabled && spec.copper.figure === "SHAPE" && Math.abs(spec.copper.shapeExpandMm ?? 0) > 0.0005) ||
        [spec.solderMaskTop, spec.solderMaskBot, spec.pasteMaskTop, spec.pasteMaskBot, spec.antiPad].some(
          (l) =>
            l.enabled &&
            l.figure === "SHAPE" &&
            (Math.abs(l.shapeExpandMm ?? 0) > 0.0005 ||
              (l.shapeSourceLayer === "COPPER" && Math.abs((spec.copper.shapeExpandMm ?? 0) + (l.shapeExpandMm ?? 0)) > 0.0005))
        ))
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88vh] w-[calc(100vw-1.5rem)] max-w-xl flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="shrink-0 border-b border-border px-4 py-3 pr-10">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <DialogTitle className="truncate font-mono text-sm">
                {isCreateMode ? "新建焊盘 (.pad)" : `编辑焊盘：${spec?.name || padName}`}
              </DialogTitle>
              {spec && (
                <div className="flex shrink-0 items-center gap-1">
                  <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
                    {isCreateMode
                      ? createPreset === "via"
                        ? "Via 过孔"
                        : createPreset === "pth"
                          ? "PTH 通孔"
                          : "SMD 贴片"
                      : spec.isThrough
                        ? "PTH 通孔"
                        : "SMD 贴片"}
                  </Badge>
                  {spec.copper.figure === "SHAPE" && (
                    <Badge variant="outline" className="h-4 border-primary/40 px-1.5 font-mono text-[10px] text-primary">
                      异形 .ssm
                    </Badge>
                  )}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!isCreateMode && spec && originalSpec && JSON.stringify(spec) !== JSON.stringify(originalSpec) && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className={cn("px-2 text-[11px] text-muted-foreground hover:text-foreground", SHADCN_CONTROL_RADIUS)}
                  onClick={() => {
                    setSpec(originalSpec);
                    syncStringsFromSpec(originalSpec, unit);
                  }}
                >
                  恢复原值
                </Button>
              )}
              <div
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                  SHADCN_CONTROL_RADIUS
                )}
              >
                {(["mm", "mil"] as const).map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => handleToggleUnit(u)}
                    className={cn(
                      "inline-flex h-5 cursor-pointer items-center px-1.5 font-mono text-[11px] font-medium transition-colors",
                      SHADCN_CONTROL_RADIUS,
                      unit === u
                        ? "bg-primary text-primary-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {u}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <DialogDescription className="truncate font-mono text-[11px]" title={spec?.filePath || undefined}>
            {isCreateMode
              ? "直接通过后台引擎生成标准 Allegro .pad 文件，无需打开 .brd，保存后自动同步到本地焊盘库。"
              : spec?.filePath
                ? formatMiddleEllipsisPath(spec.filePath, 68)
                : "读取 .pad 参数后可调整铜皮尺寸、阻焊开窗、钢网与避让间距。"}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block [&_[data-slot=scroll-area-viewport]>div]:!w-full [&_[data-slot=scroll-area-viewport]>div]:!min-w-0">
          <div className="min-w-0 space-y-3.5 px-4 py-3.5 text-xs">
            {loading && (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
                <IconPlaceholder
                  lucide="Loader2"
                  hugeicons="Loading03Icon"
                  remixicon="RiLoader4Line"
                  className="size-5 animate-spin text-primary"
                />
                <span>正在通过 Allegro 读取 {padName}.pad ...</span>
              </div>
            )}

            {!loading && errorText && (
              <div
                className={cn(
                  "flex flex-col items-center gap-2 border border-destructive/40 bg-destructive/5 p-4 text-center",
                  SHADCN_ITEM_RADIUS
                )}
              >
                <IconPlaceholder
                  lucide="AlertTriangle"
                  hugeicons="Alert02Icon"
                  remixicon="RiAlertLine"
                  className="size-6 text-destructive"
                />
                <div className="text-xs font-medium text-destructive">{errorText}</div>
              </div>
            )}

            {!loading && spec && activeSm && activePm && (
              <>
                {spec.warnings.length > 0 && (
                  <div
                    className={cn(
                      "space-y-1 border border-amber-500/40 bg-amber-500/8 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300",
                      SHADCN_ITEM_RADIUS
                    )}
                  >
                    {spec.warnings.map((w, i) => (
                      <div key={i} className="flex items-start gap-1.5">
                        <IconPlaceholder
                          lucide="AlertTriangle"
                          hugeicons="Alert02Icon"
                          remixicon="RiAlertLine"
                          className="mt-0.5 size-3.5 shrink-0"
                        />
                        <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Create mode quick preset switcher */}
                {isCreateMode && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      className={cn(
                        "inline-flex items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                        SHADCN_CONTROL_RADIUS
                      )}
                    >
                      {(
                        [
                          ["smd", "SMD 贴片"],
                          ["pth", "PTH 通孔"],
                          ["via", "Via 过孔"]
                        ] as const
                      ).map(([p, lbl]) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => handleSelectCreatePreset(p)}
                          className={cn(
                            "cursor-pointer px-2.5 py-1 text-[11px] font-medium transition-colors",
                            SHADCN_CONTROL_RADIUS,
                            createPreset === p
                              ? "bg-primary text-primary-foreground shadow-2xs"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                    {createPreset === "via" && (
                      <span className="text-[11px] text-muted-foreground">
                        过孔默认关闭阻焊（绿油盖孔 Tenting），如需开窗可开启下方阻焊开关
                      </span>
                    )}
                  </div>
                )}

                {/* Live 2D Stackup Preview */}
                <div
                  className={cn(
                    "relative h-36 w-full overflow-hidden border border-border bg-muted/20",
                    SHADCN_PANEL_RADIUS
                  )}
                >
                  <canvas ref={previewCanvasRef} className="block h-full w-full" />
                  <div className="pointer-events-none absolute top-2 right-2 flex flex-wrap items-center gap-2 rounded bg-card/85 px-2 py-0.5 text-[10px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1">
                      <span
                        className="size-2 rounded-xs"
                        style={{ backgroundColor: spec.isThrough ? (isDark ? "#eab308" : "#ca8a04") : (isDark ? "#22c55e" : "#16a34a") }}
                      />
                      铜皮
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="size-2 rounded-xs border border-purple-500 bg-purple-500/20" />
                      阻焊
                    </span>
                    {activePm.enabled && (
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-xs border border-slate-400 bg-slate-400/20" />
                        钢网
                      </span>
                    )}
                    {spec.isThrough && spec.antiPad.enabled && (
                      <span className="inline-flex items-center gap-1">
                        <span className="size-2 rounded-xs border border-dashed border-sky-500" />
                        Anti-Pad
                      </span>
                    )}
                  </div>
                </div>

                {/* 1. Copper Geometry */}
                <div className={cn("space-y-2.5 border border-border/80 bg-card p-3", SHADCN_ITEM_RADIUS)}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      铜皮焊盘 ({spec.isThrough ? "TOP / 内层 / BOTTOM" : spec.primaryEtchLayer})
                    </span>
                    {spec.copper.figure !== "SHAPE" ? (
                      <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                        <Checkbox
                          checked={linkMaskToCopper}
                          onCheckedChange={(v) => setLinkMaskToCopper(v === true)}
                        />
                        <span>改铜皮时阻焊/钢网保持当前单边间距联动</span>
                      </label>
                    ) : (
                      <span className="font-mono text-[10px] text-muted-foreground">
                        外廓 {mmToUi(spec.copper.widthMm + (spec.copper.shapeExpandMm ?? 0) * 2, unit)}×
                        {mmToUi(spec.copper.heightMm + (spec.copper.shapeExpandMm ?? 0) * 2, unit)} {unit}
                      </span>
                    )}
                  </div>
                  {spec.copper.figure === "SHAPE" ? (
                    <div className="space-y-2">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">形状</Label>
                          <Select value={spec.copper.figure} onValueChange={(v) => handleFigureChange(v as PadFigureKind)}>
                            <SelectTrigger className="w-full text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(isCreateMode ? CREATE_FIGURE_OPTIONS : FIGURE_OPTIONS).map((opt) => (
                                <SelectItem key={opt.value} value={opt.value} className="text-xs">
                                  {opt.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">异形符号 (.ssm)</Label>
                          <SearchCombobox
                            mode="free"
                            value={spec.copper.shapeName || ""}
                            onChange={handleCopperShapeNameChange}
                            options={shapeOptions}
                            placeholder="选择或输入本地 .ssm 名称"
                            emptyText="未找到本地 .ssm，可直接输入名称"
                            inputClassName="font-mono"
                          />
                        </div>
                      </div>
                      {hasCopperShapeContour && (
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Label className="shrink-0 text-[11px] text-muted-foreground">
                              沿异形轮廓单边扩/缩 ({unit})
                            </Label>
                            <Input
                              value={cuShapeExpStr}
                              onChange={(e) => handleCopperShapeExpandChange(e.target.value)}
                              className="w-24 font-mono text-xs"
                            />
                            <div className="flex flex-wrap items-center gap-1">
                              {cuShapePresets.map((v) => (
                                <button
                                  key={v}
                                  type="button"
                                  onClick={() => handleCopperShapeExpandChange(String(v))}
                                  className={cn(
                                    "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                    SHADCN_CONTROL_RADIUS
                                  )}
                                >
                                  {v === 0 ? "0 原样" : `${v > 0 ? "+" : ""}${v} ${unit}`}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="text-[10px] text-muted-foreground">
                            0 表示原样保留原 .ssm 文件；非 0 将按轮廓等距扩缩并自动编译配套 .ssm
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">形状</Label>
                          <Select value={spec.copper.figure} onValueChange={(v) => handleFigureChange(v as PadFigureKind)}>
                            <SelectTrigger className="w-full text-xs">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {(isCreateMode ? CREATE_FIGURE_OPTIONS : FIGURE_OPTIONS).map((opt) => (
                                <SelectItem key={opt.value} value={opt.value} className="text-xs">
                                  {opt.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">
                            {spec.copper.figure === "CIRCLE" ? `直径 (${unit})` : `宽 W (${unit})`}
                          </Label>
                          <Input
                            value={cuWStr}
                            onChange={(e) => handleCopperSizeChange("w", e.target.value)}
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">高 H ({unit})</Label>
                          <Input
                            disabled={spec.copper.figure === "CIRCLE" || spec.copper.figure === "SQUARE"}
                            value={cuHStr}
                            onChange={(e) => handleCopperSizeChange("h", e.target.value)}
                            className="font-mono text-xs"
                          />
                        </div>
                      </div>
                      {spec.copper.figure === "ROUNDED_RECTANGLE" && (
                        <div className="space-y-2 border-t border-border/60 pt-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <Label className="shrink-0 text-[11px] text-muted-foreground">
                              圆角半径 R ({unit})
                            </Label>
                            <Input
                              value={cuRadiusStr}
                              onChange={(e) => handleCopperRadiusChange(e.target.value)}
                              className={cn(
                                "w-24 font-mono text-xs",
                                cuRadiusOverflow && "border-amber-500 focus-visible:ring-amber-500/40"
                              )}
                            />
                            <div className="flex flex-wrap items-center gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  handleCopperRadiusChange(
                                    mmToUi(defaultCornerRadiusMm(spec.copper.widthMm, spec.copper.heightMm), unit)
                                  )
                                }
                                className={cn(
                                  "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                25% (IPC)
                              </button>
                              {roundedPresets.map((v) => {
                                const presetMm = unit === "mil" ? v * 0.0254 : v;
                                const disabled = presetMm > cuMaxR + 0.0005;
                                return (
                                  <button
                                    key={v}
                                    type="button"
                                    disabled={disabled}
                                    onClick={() => handleCopperRadiusChange(String(v))}
                                    className={cn(
                                      "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10 disabled:pointer-events-none disabled:opacity-40",
                                      SHADCN_CONTROL_RADIUS
                                    )}
                                  >
                                    {v} {unit}
                                  </button>
                                );
                              })}
                              <button
                                type="button"
                                onClick={() => handleCopperRadiusChange(mmToUi(cuMaxR, unit))}
                                className={cn(
                                  "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                最大 ({mmToUi(cuMaxR, unit)})
                              </button>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-[10px] text-muted-foreground">倒角位置:</span>
                              {ROUNDED_CORNER_OPTIONS.map((c) => {
                                const active = activeCornerSet.has(c.code);
                                return (
                                  <button
                                    key={c.code}
                                    type="button"
                                    onClick={() => handleToggleCopperCorner(c.code)}
                                    className={cn(
                                      "cursor-pointer border px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                      SHADCN_CONTROL_RADIUS,
                                      active
                                        ? "border-primary/50 bg-primary/12 text-primary"
                                        : "border-border/80 bg-muted/25 text-muted-foreground hover:text-foreground"
                                    )}
                                  >
                                    {c.label}
                                  </button>
                                );
                              })}
                              {activeCornerSet.size < 4 && (
                                <button
                                  type="button"
                                  onClick={() => handleCopperCornersChange(DEFAULT_ROUNDED_CORNERS)}
                                  className="cursor-pointer px-1 text-[10px] text-primary hover:underline"
                                >
                                  全选四角
                                </button>
                              )}
                            </div>
                            {cuRadiusOverflow ? (
                              <div className="flex items-center gap-1.5 text-[10px] text-amber-600 dark:text-amber-400">
                                <span>不能超过短边一半 ({mmToUi(cuMaxR, unit)} {unit})</span>
                                <button
                                  type="button"
                                  onClick={() => handleCopperRadiusChange(mmToUi(cuMaxR, unit))}
                                  className="cursor-pointer font-medium underline"
                                >
                                  设为上限
                                </button>
                              </div>
                            ) : (
                              <span className="font-mono text-[10px] text-muted-foreground">
                                上限 {mmToUi(cuMaxR, unit)} {unit} (≤ 短边/2)
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* 2. Solder Mask */}
                <div className={cn("space-y-2.5 border border-border/80 bg-card p-3", SHADCN_ITEM_RADIUS)}>
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-foreground">阻焊开窗 (Solder Mask)</div>
                      <div className="text-[11px] text-muted-foreground">
                        {activeSm.figure === "SHAPE"
                          ? "支持保留原异形 .ssm、切换本地 .ssm，或直接沿铜皮异形轮廓单边外扩生成阻焊"
                          : "控制绿油开窗相对铜皮的单边外扩（避让间距），改单边或改宽高自动双向同步"}
                      </div>
                    </div>
                    <Switch
                      checked={activeSm.enabled}
                      onCheckedChange={(on) => {
                        const isCuShape = spec.copper.figure === "SHAPE";
                        const expMm = uiToMm(smExpStr, unit) ?? 0.05;
                        const nw = clampPos(spec.copper.widthMm + expMm * 2);
                        const nh = clampPos(
                          (spec.copper.figure === "CIRCLE" ? spec.copper.widthMm : spec.copper.heightMm) + expMm * 2
                        );
                        const next = applyPrimaryMaskUpdate(spec, "sm", (l) => {
                          if (!on) return { ...l, enabled: false };
                          if (l.figure === "SHAPE" || (isCuShape && !l.widthMm)) {
                            const hasOwnSsm = Boolean(l.shapeName?.trim());
                            return {
                              ...l,
                              enabled: true,
                              figure: "SHAPE",
                              shapeSourceLayer: hasOwnSsm ? l.shapeSourceLayer || "SELF" : hasCopperShapeContour ? "COPPER" : "SELF",
                              shapeExpandMm: hasOwnSsm ? (l.shapeExpandMm ?? 0) : 0.05
                            };
                          }
                          const nextFig = l.enabled ? l.figure : spec.copper.figure;
                          const nextW = l.widthMm > 0 ? l.widthMm : nw;
                          const nextH = l.heightMm > 0 ? l.heightMm : nh;
                          const nextR =
                            nextFig === "ROUNDED_RECTANGLE"
                              ? l.cornerRadiusMm && l.cornerRadiusMm > 0
                                ? Math.min(l.cornerRadiusMm, maxCornerRadiusMm(nextW, nextH))
                                : spec.copper.figure === "ROUNDED_RECTANGLE"
                                  ? deriveOffsetCornerRadiusMm(spec.copper.cornerRadiusMm ?? 0, expMm, nextW, nextH)
                                  : defaultCornerRadiusMm(nextW, nextH)
                              : 0;
                          return {
                            ...l,
                            enabled: true,
                            figure: nextFig,
                            widthMm: nextW,
                            heightMm: nextH,
                            cornerRadiusMm: nextR,
                            corners: nextFig === "ROUNDED_RECTANGLE" ? l.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS : l.corners
                          };
                        });
                        setSpec(next);
                        syncStringsFromSpec(next, unit);
                      }}
                    />
                  </div>
                  {activeSm.enabled && (
                    <>
                      {(spec.copper.figure === "SHAPE" || activeSm.figure === "SHAPE") && (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-muted-foreground">阻焊形状:</span>
                            <Select
                              value={activeSm.figure}
                              onValueChange={(v) => handleMaskFigureChange("sm", v as PadFigureKind)}
                            >
                              <SelectTrigger size="sm" className="w-28 text-[11px]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {STANDARD_MASK_FIGURE_OPTIONS.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value} className="text-xs">
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          {activeSm.figure === "SHAPE" && hasCopperShapeContour && (
                            <div
                              className={cn(
                                "inline-flex items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                                SHADCN_CONTROL_RADIUS
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => handleMaskShapeSourceChange("sm", "SELF")}
                                className={cn(
                                  "cursor-pointer px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  (activeSm.shapeSourceLayer || "SELF") === "SELF"
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted-foreground hover:text-foreground"
                                )}
                              >
                                保留/选 .ssm
                              </button>
                              <button
                                type="button"
                                onClick={() => handleMaskShapeSourceChange("sm", "COPPER")}
                                className={cn(
                                  "cursor-pointer px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  activeSm.shapeSourceLayer === "COPPER"
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted-foreground hover:text-foreground"
                                )}
                              >
                                沿铜皮异形外扩
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {activeSm.figure === "SHAPE" ? (
                        <div className="space-y-2">
                          {(activeSm.shapeSourceLayer || "SELF") === "SELF" ? (
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <div className="min-w-0 space-y-1">
                                <Label className="text-[11px] text-muted-foreground">阻焊 .ssm 符号</Label>
                                <SearchCombobox
                                  mode="free"
                                  value={activeSm.shapeName || ""}
                                  onChange={(v) => handleMaskShapeNameChange("sm", v)}
                                  options={shapeOptions}
                                  placeholder="选择或输入阻焊 .ssm"
                                  emptyText="未找到本地 .ssm"
                                  inputClassName="font-mono"
                                />
                              </div>
                              {Boolean(activeSm.contours?.length) && (
                                <div className="min-w-0 space-y-1">
                                  <Label className="text-[11px] text-muted-foreground">
                                    在当前阻焊轮廓上再扩/缩 ({unit})
                                  </Label>
                                  <Input
                                    value={smExpStr}
                                    onChange={(e) => handleMaskShapeExpandChange("sm", e.target.value, false)}
                                    className="font-mono text-xs"
                                  />
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-2">
                              <Label className="shrink-0 text-[11px] text-muted-foreground">
                                沿铜皮轮廓单边外扩 ({unit})
                              </Label>
                              <Input
                                value={smExpStr}
                                onChange={(e) => handleMaskShapeExpandChange("sm", e.target.value, true)}
                                className="w-24 font-mono text-xs"
                              />
                            </div>
                          )}
                          {hasCopperShapeContour && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-[10px] text-muted-foreground">沿铜皮快捷开窗:</span>
                              {smPresets.map((v) => (
                                <button
                                  key={v}
                                  type="button"
                                  onClick={() => handleMaskShapeExpandChange("sm", String(v), true)}
                                  className={cn(
                                    "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                    SHADCN_CONTROL_RADIUS
                                  )}
                                >
                                  +{v} {unit}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div
                            className={cn(
                              "grid gap-2",
                              activeSm.figure === "ROUNDED_RECTANGLE" ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3"
                            )}
                          >
                            <div className="min-w-0 space-y-1">
                              <Label className="text-[11px] text-muted-foreground">单边外扩 ({unit})</Label>
                              <Input
                                value={smExpStr}
                                onChange={(e) => handleMaskExpansionChange("sm", e.target.value)}
                                className="font-mono text-xs"
                              />
                            </div>
                            <div className="min-w-0 space-y-1">
                              <Label className="text-[11px] text-muted-foreground">开窗宽 ({unit})</Label>
                              <Input
                                value={smWStr}
                                onChange={(e) => handleMaskAbsSizeChange("sm", "w", e.target.value)}
                                className="font-mono text-xs"
                              />
                            </div>
                            <div className="min-w-0 space-y-1">
                              <Label className="text-[11px] text-muted-foreground">开窗高 ({unit})</Label>
                              <Input
                                disabled={activeSm.figure === "CIRCLE" || activeSm.figure === "SQUARE"}
                                value={smHStr}
                                onChange={(e) => handleMaskAbsSizeChange("sm", "h", e.target.value)}
                                className="font-mono text-xs"
                              />
                            </div>
                            {activeSm.figure === "ROUNDED_RECTANGLE" && (
                              <div className="min-w-0 space-y-1">
                                <Label className="text-[11px] text-muted-foreground">圆角 R ({unit})</Label>
                                <Input
                                  value={smRadiusStr}
                                  onChange={(e) => handleMaskRadiusChange("sm", e.target.value)}
                                  className="font-mono text-xs"
                                />
                              </div>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="text-[10px] text-muted-foreground">常用单边开窗:</span>
                            {smPresets.map((v) => (
                              <button
                                key={v}
                                type="button"
                                onClick={() => handleMaskExpansionChange("sm", String(v))}
                                className={cn(
                                  "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                +{v} {unit}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>

                {/* 3. Paste Mask */}
                <div className={cn("space-y-2.5 border border-border/80 bg-card p-3", SHADCN_ITEM_RADIUS)}>
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-foreground">钢网开窗 (Paste Mask)</div>
                      <div className="text-[11px] text-muted-foreground">
                        {activePm.figure === "SHAPE"
                          ? "支持保留原钢网 .ssm，或直接沿铜皮异形轮廓 1:1 / 单边内缩防连锡"
                          : "0 表示与铜皮 1:1，负值表示单边内缩防连锡"}
                      </div>
                    </div>
                    <Switch
                      checked={activePm.enabled}
                      onCheckedChange={(on) => {
                        const isCuShape = spec.copper.figure === "SHAPE";
                        const expMm = uiToMm(pmExpStr, unit) ?? 0;
                        const nw = clampPos(spec.copper.widthMm + expMm * 2);
                        const nh = clampPos(
                          (spec.copper.figure === "CIRCLE" ? spec.copper.widthMm : spec.copper.heightMm) + expMm * 2
                        );
                        const next = applyPrimaryMaskUpdate(spec, "pm", (l) => {
                          if (!on) return { ...l, enabled: false };
                          if (l.figure === "SHAPE" || (isCuShape && !l.widthMm)) {
                            const hasOwnSsm = Boolean(l.shapeName?.trim());
                            return {
                              ...l,
                              enabled: true,
                              figure: "SHAPE",
                              shapeSourceLayer: hasOwnSsm ? l.shapeSourceLayer || "SELF" : hasCopperShapeContour ? "COPPER" : "SELF",
                              shapeExpandMm: hasOwnSsm ? (l.shapeExpandMm ?? 0) : 0
                            };
                          }
                          const nextFig = l.enabled ? l.figure : spec.copper.figure;
                          const nextW = l.widthMm > 0 ? l.widthMm : nw;
                          const nextH = l.heightMm > 0 ? l.heightMm : nh;
                          const nextR =
                            nextFig === "ROUNDED_RECTANGLE"
                              ? l.cornerRadiusMm && l.cornerRadiusMm > 0
                                ? Math.min(l.cornerRadiusMm, maxCornerRadiusMm(nextW, nextH))
                                : spec.copper.figure === "ROUNDED_RECTANGLE"
                                  ? deriveOffsetCornerRadiusMm(spec.copper.cornerRadiusMm ?? 0, expMm, nextW, nextH)
                                  : defaultCornerRadiusMm(nextW, nextH)
                              : 0;
                          return {
                            ...l,
                            enabled: true,
                            figure: nextFig,
                            widthMm: nextW,
                            heightMm: nextH,
                            cornerRadiusMm: nextR,
                            corners: nextFig === "ROUNDED_RECTANGLE" ? l.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS : l.corners
                          };
                        });
                        setSpec(next);
                        syncStringsFromSpec(next, unit);
                      }}
                    />
                  </div>
                  {activePm.enabled && (
                    <>
                      {(spec.copper.figure === "SHAPE" || activePm.figure === "SHAPE") && (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-muted-foreground">钢网形状:</span>
                            <Select
                              value={activePm.figure}
                              onValueChange={(v) => handleMaskFigureChange("pm", v as PadFigureKind)}
                            >
                              <SelectTrigger size="sm" className="w-28 text-[11px]">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {STANDARD_MASK_FIGURE_OPTIONS.map((opt) => (
                                  <SelectItem key={opt.value} value={opt.value} className="text-xs">
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          {activePm.figure === "SHAPE" && hasCopperShapeContour && (
                            <div
                              className={cn(
                                "inline-flex items-center gap-0.5 border border-border/80 bg-muted/40 p-0.5",
                                SHADCN_CONTROL_RADIUS
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => handleMaskShapeSourceChange("pm", "SELF")}
                                className={cn(
                                  "cursor-pointer px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  (activePm.shapeSourceLayer || "SELF") === "SELF"
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted-foreground hover:text-foreground"
                                )}
                              >
                                保留/选 .ssm
                              </button>
                              <button
                                type="button"
                                onClick={() => handleMaskShapeSourceChange("pm", "COPPER")}
                                className={cn(
                                  "cursor-pointer px-1.5 py-0.5 text-[10px] font-medium transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  activePm.shapeSourceLayer === "COPPER"
                                    ? "bg-primary text-primary-foreground"
                                    : "text-muted-foreground hover:text-foreground"
                                )}
                              >
                                沿铜皮异形扩/缩
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {activePm.figure === "SHAPE" ? (
                        <div className="space-y-2">
                          {(activePm.shapeSourceLayer || "SELF") === "SELF" ? (
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <div className="min-w-0 space-y-1">
                                <Label className="text-[11px] text-muted-foreground">钢网 .ssm 符号</Label>
                                <SearchCombobox
                                  mode="free"
                                  value={activePm.shapeName || ""}
                                  onChange={(v) => handleMaskShapeNameChange("pm", v)}
                                  options={shapeOptions}
                                  placeholder="选择或输入钢网 .ssm"
                                  emptyText="未找到本地 .ssm"
                                  inputClassName="font-mono"
                                />
                              </div>
                              {Boolean(activePm.contours?.length) && (
                                <div className="min-w-0 space-y-1">
                                  <Label className="text-[11px] text-muted-foreground">
                                    在当前钢网轮廓上再扩/缩 ({unit})
                                  </Label>
                                  <Input
                                    value={pmExpStr}
                                    onChange={(e) => handleMaskShapeExpandChange("pm", e.target.value, false)}
                                    className="font-mono text-xs"
                                  />
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-2">
                              <Label className="shrink-0 text-[11px] text-muted-foreground">
                                沿铜皮轮廓单边扩/缩 ({unit})
                              </Label>
                              <Input
                                value={pmExpStr}
                                onChange={(e) => handleMaskShapeExpandChange("pm", e.target.value, true)}
                                className="w-24 font-mono text-xs"
                              />
                            </div>
                          )}
                          {hasCopperShapeContour && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-[10px] text-muted-foreground">沿铜皮快捷钢网:</span>
                              {pmPresets.map((v) => (
                                <button
                                  key={v}
                                  type="button"
                                  onClick={() => handleMaskShapeExpandChange("pm", String(v), true)}
                                  className={cn(
                                    "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                    SHADCN_CONTROL_RADIUS
                                  )}
                                >
                                  {v === 0 ? "1:1 (0)" : `${v} ${unit}`}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div
                            className={cn(
                              "grid gap-2",
                              activePm.figure === "ROUNDED_RECTANGLE" ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3"
                            )}
                          >
                            <div className="min-w-0 space-y-1">
                              <Label className="text-[11px] text-muted-foreground">单边扩/缩 ({unit})</Label>
                              <Input
                                value={pmExpStr}
                                onChange={(e) => handleMaskExpansionChange("pm", e.target.value)}
                                className="font-mono text-xs"
                              />
                            </div>
                            <div className="min-w-0 space-y-1">
                              <Label className="text-[11px] text-muted-foreground">钢网宽 ({unit})</Label>
                              <Input
                                value={pmWStr}
                                onChange={(e) => handleMaskAbsSizeChange("pm", "w", e.target.value)}
                                className="font-mono text-xs"
                              />
                            </div>
                            <div className="min-w-0 space-y-1">
                              <Label className="text-[11px] text-muted-foreground">钢网高 ({unit})</Label>
                              <Input
                                disabled={activePm.figure === "CIRCLE" || activePm.figure === "SQUARE"}
                                value={pmHStr}
                                onChange={(e) => handleMaskAbsSizeChange("pm", "h", e.target.value)}
                                className="font-mono text-xs"
                              />
                            </div>
                            {activePm.figure === "ROUNDED_RECTANGLE" && (
                              <div className="min-w-0 space-y-1">
                                <Label className="text-[11px] text-muted-foreground">圆角 R ({unit})</Label>
                                <Input
                                  value={pmRadiusStr}
                                  onChange={(e) => handleMaskRadiusChange("pm", e.target.value)}
                                  className="font-mono text-xs"
                                />
                              </div>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="text-[10px] text-muted-foreground">常用钢网:</span>
                            {pmPresets.map((v) => (
                              <button
                                key={v}
                                type="button"
                                onClick={() => handleMaskExpansionChange("pm", String(v))}
                                className={cn(
                                  "cursor-pointer border border-border/80 bg-muted/35 px-1.5 py-0.5 font-mono text-[10px] text-foreground transition-colors hover:border-primary/50 hover:bg-primary/10",
                                  SHADCN_CONTROL_RADIUS
                                )}
                              >
                                {v === 0 ? "1:1 (0)" : `${v} ${unit}`}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                    </>
                  )}
                </div>

                {/* 4. Drill & Internal Anti-Pad (PTH only) */}
                {spec.isThrough && (
                  <div className={cn("space-y-3 border border-border/80 bg-card p-3", SHADCN_ITEM_RADIUS)}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">钻孔 / 槽孔与内层避让 (PTH)</span>
                      <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                        <Checkbox
                          checked={syncInnerAndBotCopper}
                          onCheckedChange={(v) => setSyncInnerAndBotCopper(v === true)}
                        />
                        <span>内层/底层铜皮与顶层同步</span>
                      </label>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">孔型</Label>
                        <Select
                          value={spec.drill.holeType}
                          onValueChange={(v) =>
                            setSpec({
                              ...spec,
                              drill: {
                                ...spec.drill,
                                holeType: v as PadstackSpec["drill"]["holeType"],
                                heightMm: v === "CIRCLE_DRILL" ? spec.drill.widthMm : Math.max(spec.drill.heightMm, spec.drill.widthMm)
                              }
                            })
                          }
                        >
                          <SelectTrigger className="w-full text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="CIRCLE_DRILL" className="text-xs">圆孔</SelectItem>
                            <SelectItem value="OVAL_SLOT" className="text-xs">椭圆槽</SelectItem>
                            <SelectItem value="RECTANGLE_SLOT" className="text-xs">矩形槽</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">金属化</Label>
                        <Select
                          value={spec.drill.plating}
                          onValueChange={(v) =>
                            setSpec({
                              ...spec,
                              drill: { ...spec.drill, plating: v as PadstackSpec["drill"]["plating"] }
                            })
                          }
                        >
                          <SelectTrigger className="w-full text-xs">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="PLATED" className="text-xs">金属化 (PTH)</SelectItem>
                            <SelectItem value="NON_PLATED" className="text-xs">非金属化 (NPTH)</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">
                          {spec.drill.holeType === "CIRCLE_DRILL" ? `孔径 (${unit})` : `槽宽 (${unit})`}
                        </Label>
                        <Input
                          value={drillWStr}
                          onChange={(e) => {
                            setDrillWStr(e.target.value);
                            const mm = uiToMm(e.target.value, unit);
                            if (mm !== null && mm > 0) {
                              const isCir = spec.drill.holeType === "CIRCLE_DRILL";
                              setSpec({
                                ...spec,
                                drill: { ...spec.drill, widthMm: mm, heightMm: isCir ? mm : spec.drill.heightMm }
                              });
                              if (isCir) setDrillHStr(e.target.value);
                            }
                          }}
                          className="font-mono text-xs"
                        />
                      </div>
                      <div className="min-w-0 space-y-1">
                        <Label className="text-[11px] text-muted-foreground">槽高 ({unit})</Label>
                        <Input
                          disabled={spec.drill.holeType === "CIRCLE_DRILL"}
                          value={drillHStr}
                          onChange={(e) => {
                            setDrillHStr(e.target.value);
                            const mm = uiToMm(e.target.value, unit);
                            if (mm !== null && mm > 0) {
                              setSpec({ ...spec, drill: { ...spec.drill, heightMm: mm } });
                            }
                          }}
                          className="font-mono text-xs"
                        />
                      </div>
                    </div>

                    <Separator />

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-foreground">内层 Anti-Pad 平面避让</span>
                      <Switch
                        checked={spec.antiPad.enabled}
                        onCheckedChange={(on) => {
                          const clr = uiToMm(antiClearStr, unit) ?? 0.25;
                          const nw = clampPos(spec.copper.widthMm + clr * 2);
                          const nh = clampPos(
                            (spec.copper.figure === "CIRCLE" ? spec.copper.widthMm : spec.copper.heightMm) + clr * 2
                          );
                          const nextFig = spec.antiPad.enabled ? spec.antiPad.figure : spec.copper.figure;
                          const nextW = spec.antiPad.widthMm > 0 ? spec.antiPad.widthMm : nw;
                          const nextH = spec.antiPad.heightMm > 0 ? spec.antiPad.heightMm : nh;
                          const nextR =
                            nextFig === "ROUNDED_RECTANGLE"
                              ? spec.antiPad.cornerRadiusMm && spec.antiPad.cornerRadiusMm > 0
                                ? Math.min(spec.antiPad.cornerRadiusMm, maxCornerRadiusMm(nextW, nextH))
                                : spec.copper.figure === "ROUNDED_RECTANGLE"
                                  ? deriveOffsetCornerRadiusMm(spec.copper.cornerRadiusMm ?? 0, clr, nextW, nextH)
                                  : defaultCornerRadiusMm(nextW, nextH)
                              : 0;
                          const next = {
                            ...spec,
                            antiPad: {
                              ...spec.antiPad,
                              enabled: on,
                              figure: nextFig,
                              widthMm: nextW,
                              heightMm: nextH,
                              cornerRadiusMm: nextR,
                              corners:
                                nextFig === "ROUNDED_RECTANGLE"
                                  ? spec.antiPad.corners || spec.copper.corners || DEFAULT_ROUNDED_CORNERS
                                  : spec.antiPad.corners
                            }
                          };
                          setSpec(next);
                          syncStringsFromSpec(next, unit);
                        }}
                      />
                    </div>
                    {spec.antiPad.enabled && (
                      <div
                        className={cn(
                          "grid gap-2",
                          spec.antiPad.figure === "ROUNDED_RECTANGLE" ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3"
                        )}
                      >
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">单边避让 ({unit})</Label>
                          <Input
                            value={antiClearStr}
                            onChange={(e) => handleAntiClearChange(e.target.value)}
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">避让宽 ({unit})</Label>
                          <Input
                            value={antiWStr}
                            onChange={(e) => handleAntiAbsSizeChange("w", e.target.value)}
                            className="font-mono text-xs"
                          />
                        </div>
                        <div className="min-w-0 space-y-1">
                          <Label className="text-[11px] text-muted-foreground">避让高 ({unit})</Label>
                          <Input
                            disabled={spec.antiPad.figure === "CIRCLE" || spec.antiPad.figure === "SQUARE"}
                            value={antiHStr}
                            onChange={(e) => handleAntiAbsSizeChange("h", e.target.value)}
                            className="font-mono text-xs"
                          />
                        </div>
                        {spec.antiPad.figure === "ROUNDED_RECTANGLE" && (
                          <div className="min-w-0 space-y-1">
                            <Label className="text-[11px] text-muted-foreground">圆角 R ({unit})</Label>
                            <Input
                              value={antiRadiusStr}
                              onChange={(e) => handleAntiRadiusChange(e.target.value)}
                              className="font-mono text-xs"
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* 5. Save mode & .dra refresh */}
                <div className={cn("space-y-2.5 border border-border/80 bg-muted/20 p-3", SHADCN_ITEM_RADIUS)}>
                  {!isCreateMode && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-medium text-foreground">保存方式：</span>
                      <div
                        className={cn(
                          "inline-flex items-center gap-0.5 border border-border/80 bg-background p-0.5",
                          SHADCN_CONTROL_RADIUS
                        )}
                      >
                        <button
                          type="button"
                          disabled={spec.isStandardLib || !spec.filePath}
                          title={
                            spec.isStandardLib
                              ? "Cadence 系统目录焊盘不允许直接覆盖，请另存为"
                              : !spec.filePath
                                ? "未找到本地 .pad 源文件，请另存为新 .pad"
                                : "备份后原地覆盖此 .pad 文件"
                          }
                          onClick={() => setSaveMode("overwrite")}
                          className={cn(
                            "cursor-pointer px-2 py-0.5 text-[11px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-40",
                            SHADCN_CONTROL_RADIUS,
                            saveMode === "overwrite"
                              ? "bg-primary text-primary-foreground"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          覆盖原 .pad
                        </button>
                        <button
                          type="button"
                          onClick={() => setSaveMode("save_as")}
                          className={cn(
                            "cursor-pointer px-2 py-0.5 text-[11px] font-medium transition-colors",
                            SHADCN_CONTROL_RADIUS,
                            saveMode === "save_as"
                              ? "bg-primary text-primary-foreground"
                              : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          另存为新 .pad
                        </button>
                      </div>
                    </div>
                  )}

                  {(isCreateMode || saveMode === "save_as") && (
                    <div className="space-y-2">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <Label className="text-[11px] text-muted-foreground">
                            {isCreateMode ? "焊盘名称（不含 .pad，自动按规格推荐）" : "新焊盘名（不含 .pad）"}
                          </Label>
                          {isCreateMode && isCustomName && (
                            <button
                              type="button"
                              onClick={() => {
                                setIsCustomName(false);
                                setNewName(suggestCreatePadName(createPreset, spec, unit));
                              }}
                              className="cursor-pointer text-[10px] text-primary hover:underline"
                            >
                              恢复自动命名
                            </button>
                          )}
                        </div>
                        <Input
                          value={newName}
                          onChange={(e) => {
                            setNewName(e.target.value);
                            if (isCreateMode) setIsCustomName(true);
                          }}
                          placeholder="例如 smd1m00_0m80 / via0m60_0m30"
                          className="font-mono text-xs"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label className="text-[11px] text-muted-foreground">保存目录</Label>
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Input
                            value={targetDir}
                            onChange={(e) => setTargetDir(e.target.value)}
                            placeholder="选择本地 .pad 焊盘库目录"
                            className="min-w-0 flex-1 font-mono text-xs"
                          />
                          <Button type="button" variant="outline" className="shrink-0 text-xs" onClick={() => void handlePickTargetDir()}>
                            浏览
                          </Button>
                        </div>
                        {config.padDirs.length > 1 && (
                          <div className="flex flex-wrap items-center gap-1 pt-0.5">
                            <span className="text-[10px] text-muted-foreground">已配库目录:</span>
                            {config.padDirs.map((dir) => (
                              <button
                                key={dir}
                                type="button"
                                onClick={() => setTargetDir(dir)}
                                title={dir}
                                className={cn(
                                  "max-w-[200px] cursor-pointer truncate border px-1.5 py-0.5 font-mono text-[10px] transition-colors",
                                  SHADCN_CONTROL_RADIUS,
                                  targetDir.toLowerCase() === dir.toLowerCase()
                                    ? "border-primary/50 bg-primary/12 text-primary"
                                    : "border-border/80 bg-background text-muted-foreground hover:text-foreground"
                                )}
                              >
                                {formatMiddleEllipsisPath(dir, 26)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {willCompileDerivedSsm && (
                    <div
                      className={cn(
                        "flex items-center gap-1.5 border border-primary/25 bg-primary/5 px-2.5 py-1.5 font-mono text-[10px] text-muted-foreground",
                        SHADCN_CONTROL_RADIUS
                      )}
                      title={spec.defaultSsmDir || targetDir}
                    >
                      <IconPlaceholder
                        lucide="Sparkles"
                        hugeicons="SparklesIcon"
                        remixicon="RiSparklingLine"
                        className="size-3.5 shrink-0 text-primary"
                      />
                      <span className="truncate">
                        将同步编译新异形 .ssm 至 {formatMiddleEllipsisPath(spec.defaultSsmDir || targetDir, 44)}
                      </span>
                    </div>
                  )}

                  <div className="space-y-1.5 pt-0.5">
                    {isCreateMode ? (
                      <>
                        <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px]">
                          <span>目标目录已有同名文件时允许覆盖</span>
                          <Switch checked={allowOverwriteInCreate} onCheckedChange={setAllowOverwriteInCreate} />
                        </label>
                        {allowOverwriteInCreate && (
                          <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px] text-muted-foreground">
                            <span>覆盖前自动备份到 .boomflow_backup</span>
                            <Switch checked={createBackup} onCheckedChange={setCreateBackup} />
                          </label>
                        )}
                      </>
                    ) : (
                      <>
                        <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px]">
                          <span>覆盖前自动备份到 .boomflow_backup</span>
                          <Switch checked={createBackup} onCheckedChange={setCreateBackup} />
                        </label>
                        {activeDraPath && (
                          <>
                            <label className="flex cursor-pointer items-center justify-between gap-2 text-[11px]">
                              <span className="truncate">
                                保存后同步刷新当前封装 ({activeDraName || ".dra"}) 并更新画布
                              </span>
                              <Switch checked={refreshDra} onCheckedChange={setRefreshDra} />
                            </label>
                            {refreshDra && saveMode === "save_as" && (
                              <label className="flex cursor-pointer items-center justify-between gap-2 pl-3 text-[11px] text-muted-foreground">
                                <span>将当前封装中的 {spec.name} 全部替换为新焊盘</span>
                                <Checkbox
                                  checked={replacePinsInDra}
                                  onCheckedChange={(v) => setReplacePinsInDra(v === true)}
                                />
                              </label>
                            )}
                            {refreshDra && (
                              <label className="flex cursor-pointer items-center justify-between gap-2 pl-3 text-[11px] text-muted-foreground">
                                <span>刷新 .dra 后同步重编 .psm</span>
                                <Checkbox
                                  checked={compilePsm}
                                  onCheckedChange={(v) => setCompilePsm(v === true)}
                                />
                              </label>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </ScrollArea>

        <DialogFooter className="mx-0 mb-0 shrink-0 flex-row items-center justify-end gap-2 rounded-none border-t border-border bg-muted/40 px-4 py-2.5">
          <Button type="button" size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={loading || saving || !spec}
            onClick={() => void handleSave()}
          >
            <IconPlaceholder
              lucide={saving ? "Loader2" : "Save"}
              hugeicons={saving ? "Loading03Icon" : "FloppyDiskIcon"}
              remixicon={saving ? "RiLoader4Line" : "RiSaveLine"}
              className={cn("mr-1.5 size-3.5", saving && "animate-spin")}
            />
            {saving
              ? isCreateMode
                ? "创建中..."
                : "保存中..."
              : isCreateMode
                ? "创建 .pad"
                : saveMode === "save_as"
                  ? "另存为 .pad"
                  : "保存修改"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
