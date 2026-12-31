// Canvas 2D renderer for parsed RS-274X Gerber / Excellon documents.
// Aperture drawing is composited offscreen so macro exposure-off, thermal gaps,
// holes and rotations follow the Ucamco spec without erasing unrelated copper.
// Large boards use a uniform-grid spatial index, batched strokes and
// time-budgeted progressive compositing so no single frame blocks the UI.
import { buildSpatialIndex, querySpatialIndex } from "./spatial-index.js";

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const MAX_APERTURE_CACHE = 320;
const APERTURE_SCALE_STEPS = 48; // ~1.5% relative buckets: zooming reuses sprites

const apertureCache = new Map();
// Each parsed document owns its aperture objects; D-code numbers are NOT unique
// across files (D10 in file A can differ from D10 in file B). Bind the cache key
// to the object identity so apertures from different layers never collide.
const apertureIds = new WeakMap();
let apertureSeq = 0;
function apertureId(ap) {
  let id = apertureIds.get(ap);
  if (id === undefined) {
    id = `ap${++apertureSeq}`;
    apertureIds.set(ap, id);
  }
  return id;
}
function cacheGet(key) {
  const v = apertureCache.get(key);
  if (v) apertureCache.delete(key);
  return v;
}
function cacheSet(key, value) {
  if (apertureCache.size >= MAX_APERTURE_CACHE) {
    const first = apertureCache.keys().next().value;
    apertureCache.delete(first);
  }
  apertureCache.set(key, value);
}

// Immutable padded snapshot of the composited scene. Panning translates this
// bitmap in one drawImage and NEVER copies the main canvas back into it:
// repeated resampling of a cached bitmap was the source of pan ghosting.
let panCache = null;
const PAN_PAD_RATIO = 0.5;
const PAN_MAX_DPR = 1.0;
const panPadCss = (cssW, cssH) => Math.max(120, Math.min(cssW, cssH) * PAN_PAD_RATIO);
const cacheDpr = (dpr) => Math.min(dpr, PAN_MAX_DPR);

// Two reusable padded scene buffers: alternate them so a rebuild never
// overwrites the bitmap held by panCache, while avoiding multi-megabyte
// canvas allocations and GC churn during repeated zoom/pan-out operations.
const sceneBuffers = [null, null];
let sceneBufferSeq = 0;
function getSceneBuffer(fullPxW, fullPxH) {
  const slot = sceneBufferSeq++ & 1;
  let c = sceneBuffers[slot];
  if (!c) c = sceneBuffers[slot] = document.createElement("canvas");
  if (c.width !== fullPxW || c.height !== fullPxH) {
    c.width = fullPxW;
    c.height = fullPxH;
  }
  return c;
}

function sceneKey(cssW, cssH, cdpr, view, layers, options) {
  let s = `${cssW}|${cssH}|${cdpr}|${view.scale.toFixed(6)}|${view.rotation || 0}|${!!view.mirrorX}|${!!view.mirrorY}|${options.grid ? 1 : 0}|${options.gridColor || ""}`;
  for (const layer of layers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    s += `|${layer.id}:${layer.color}:${layer.opacity}`;
  }
  return s;
}

export function worldToScreen(x, y, view, width, height) {
  const dx = x - view.centerX;
  const dy = y - view.centerY;
  const a = (view.rotation || 0) * DEG;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  let rx = dx * cos - dy * sin;
  let ry = dx * sin + dy * cos;
  if (view.mirrorX) rx = -rx;
  if (view.mirrorY) ry = -ry;
  return {
    x: width / 2 + rx * view.scale,
    y: height / 2 - ry * view.scale
  };
}

// Hoists trig / view constants out of the per-primitive inner loop.
export function makeTransform(view, width, height) {
  const a = (view.rotation || 0) * DEG;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const scale = view.scale;
  const cx = view.centerX;
  const cy = view.centerY;
  const hw = width / 2;
  const hh = height / 2;
  const mx = view.mirrorX ? -1 : 1;
  const my = view.mirrorY ? -1 : 1;
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    return {
      x: hw + mx * (dx * cos - dy * sin) * scale,
      y: hh - my * (dx * sin + dy * cos) * scale
    };
  };
}

export function screenToWorld(sx, sy, view, width, height) {
  let rx = (sx - width / 2) / view.scale;
  let ry = -(sy - height / 2) / view.scale;
  if (view.mirrorX) rx = -rx;
  if (view.mirrorY) ry = -ry;
  const a = -(view.rotation || 0) * DEG;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return {
    x: view.centerX + rx * cos - ry * sin,
    y: view.centerY + rx * sin + ry * cos
  };
}

export function computeBounds(docs) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const d of docs) {
    const b = d.doc.bbox;
    if (!b || !Number.isFinite(b.minX)) continue;
    minX = Math.min(minX, b.minX);
    minY = Math.min(minY, b.minY);
    maxX = Math.max(maxX, b.maxX);
    maxY = Math.max(maxY, b.maxY);
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

export function fitView(docs, width, height, rotation = 0, visibleOnly = false) {
  const target = visibleOnly ? docs.filter((d) => d.visible !== false) : docs;
  const b = computeBounds(target.length ? target : docs);
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const rad = Math.abs(rotation % 180) * DEG;
  const swap = Math.abs(Math.round(rad / (Math.PI / 2)) % 2) === 1;
  const w = (swap ? b.height : b.width) || 1;
  const h = (swap ? b.width : b.height) || 1;
  const pad = 0.9;
  const scale = Math.max(0.01, Math.min((width * pad) / w, (height * pad) / h));
  return { scale, centerX: cx, centerY: cy, rotation, mirrorX: false, mirrorY: false };
}

function effectiveWidth(ap) {
  if (!ap) return 0;
  if (ap.shape === "C") return ap.diameter || 0;
  if (ap.shape === "R" || ap.shape === "O") return Math.min(ap.width || 0, ap.height || 0) || ap.width || 0;
  if (ap.shape === "P") return ap.diameter || 0;
  if (ap.shapes && ap.shapes.length) {
    return Math.max(0, ...ap.shapes.map((s) => effectiveWidth(s)));
  }
  return 0;
}

function rotatePoint(x, y, rot) {
  if (!rot) return { x, y };
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return { x: x * c - y * s, y: x * s + y * c };
}

function apertureBounds(ap) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const include = (x, y, pad = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x - pad);
    minY = Math.min(minY, y - pad);
    maxX = Math.max(maxX, x + pad);
    maxY = Math.max(maxY, y + pad);
  };
  for (const s of ap.shapes || []) {
    const rot = s.rotation || 0;
    if (s.shape === "C") {
      const p = rotatePoint(s.cx || 0, s.cy || 0, rot);
      include(p.x, p.y, (s.diameter || 0) / 2);
    } else if (s.shape === "R" || s.shape === "O") {
      const p = rotatePoint(s.cx || 0, s.cy || 0, rot);
      include(p.x, p.y, Math.hypot((s.width || 0) / 2, (s.height || 0) / 2));
    } else if (s.shape === "P") {
      const p = rotatePoint(s.cx || 0, s.cy || 0, rot);
      include(p.x, p.y, (s.diameter || 0) / 2);
    } else if (s.shape === "LINE") {
      for (const [x, y] of [[s.x1, s.y1], [s.x2, s.y2]]) {
        const p = rotatePoint(x, y, rot);
        include(p.x, p.y, (s.width || 0) / 2);
      }
    } else if (s.shape === "OUTLINE" || s.shape === "POLY") {
      for (const pt of s.points || []) {
        const p = rotatePoint(pt.x, pt.y, rot);
        include(p.x, p.y);
      }
    } else if (s.shape === "THERMAL" || s.shape === "MOIRE") {
      const p = rotatePoint(s.cx || 0, s.cy || 0, rot);
      const r = s.shape === "THERMAL" ? (s.outerDiameter || 0) / 2 : Math.max((s.outerDiameter || 0) / 2, (s.crossLength || 0) / 2);
      include(p.x, p.y, r);
    }
  }
  if (!Number.isFinite(minX)) return { minX: -0.01, minY: -0.01, maxX: 0.01, maxY: 0.01 };
  return { minX, minY, maxX, maxY };
}

// Draw one macro shape in the rotated macro coordinate system (Y up, units already scaled to CSS px).
function drawMacroShape(ctx, s, scale, color) {
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  const k = scale;

  if (s.shape === "C") {
    const cx = (s.cx || 0) * k;
    const cy = (s.cy || 0) * k;
    const r = Math.max(0.08, ((s.diameter || 0) * k) / 2);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, TWO_PI);
    if (s.hole && s.hole > 0) {
      const ri = Math.max(0.08, (s.hole * k) / 2);
      ctx.moveTo(cx + ri, cy);
      ctx.arc(cx, cy, ri, 0, TWO_PI, true);
      ctx.fill("evenodd");
    } else {
      ctx.fill();
    }
    return;
  }
  if (s.shape === "R" || s.shape === "O") {
    const cx = (s.cx || 0) * k;
    const cy = (s.cy || 0) * k;
    const w = Math.max(0.08, (s.width || 0) * k);
    const h = Math.max(0.08, (s.height || 0) * k);
    ctx.beginPath();
    if (s.shape === "R") {
      ctx.rect(cx - w / 2, cy - h / 2, w, h);
    } else {
      ctx.ellipse(cx, cy, w / 2, h / 2, 0, 0, TWO_PI);
    }
    if (s.hole && s.hole > 0) {
      const ri = Math.max(0.08, (s.hole * k) / 2);
      ctx.moveTo(cx + ri, cy);
      ctx.arc(cx, cy, ri, 0, TWO_PI, true);
    }
    ctx.fill("evenodd");
    return;
  }
  if (s.shape === "P") {
    const cx = (s.cx || 0) * k;
    const cy = (s.cy || 0) * k;
    const n = Math.max(3, s.vertices || 6);
    const r = Math.max(0.08, ((s.diameter || 0) * k) / 2);
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const a = (i * TWO_PI) / n;
      const x = cx + r * Math.cos(a);
      const y = cy + r * Math.sin(a);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    if (s.hole && s.hole > 0) {
      const ri = Math.max(0.08, (s.hole * k) / 2);
      ctx.moveTo(cx + ri, cy);
      ctx.arc(cx, cy, ri, 0, TWO_PI, true);
    }
    ctx.fill("evenodd");
    return;
  }
  if (s.shape === "OUTLINE" || s.shape === "POLY") {
    const pts = s.points || [];
    if (pts.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(pts[0].x * k, pts[0].y * k);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x * k, pts[i].y * k);
    if (s.shape === "OUTLINE") ctx.closePath();
    ctx.fill();
    return;
  }
  if (s.shape === "LINE") {
    const x1 = (s.x1 || 0) * k;
    const y1 = (s.y1 || 0) * k;
    const x2 = (s.x2 || 0) * k;
    const y2 = (s.y2 || 0) * k;
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < 1e-6) return;
    const hw = Math.max(0.08, ((s.width || 0) * k) / 2);
    const ux = (x2 - x1) / len;
    const uy = (y2 - y1) / len;
    const nx = -uy * hw;
    const ny = ux * hw;
    ctx.beginPath();
    ctx.moveTo(x1 + nx, y1 + ny);
    ctx.lineTo(x2 + nx, y2 + ny);
    ctx.lineTo(x2 - nx, y2 - ny);
    ctx.lineTo(x1 - nx, y1 - ny);
    ctx.closePath();
    ctx.fill();
    return;
  }
  if (s.shape === "THERMAL") {
    // Annulus interrupted by 4 gaps on the X and Y axes through the primitive center.
    // Composite in an isolated canvas so the gap cutouts never erase other macro primitives.
    const cx = (s.cx || 0) * k;
    const cy = (s.cy || 0) * k;
    const ro = Math.max(0.08, ((s.outerDiameter || 0) * k) / 2);
    const ri = Math.max(0, ((s.innerDiameter || 0) * k) / 2);
    const gap = Math.max(0.08, (s.gap || 0) * k);
    const size = Math.ceil((ro + 2) * 2);
    const tmp = document.createElement("canvas");
    tmp.width = size;
    tmp.height = size;
    const tctx = tmp.getContext("2d");
    if (!tctx) return;
    const ox = size / 2;
    const oy = size / 2;
    tctx.fillStyle = color;
    tctx.beginPath();
    tctx.arc(ox, oy, ro, 0, TWO_PI);
    if (ri > 0.08) {
      tctx.moveTo(ox + ri, oy);
      tctx.arc(ox, oy, ri, 0, TWO_PI, true);
    }
    tctx.fill("evenodd");
    tctx.globalCompositeOperation = "destination-out";
    tctx.fillStyle = "#000";
    const pad = ro + 2;
    tctx.fillRect(ox - pad, oy - gap / 2, pad * 2, gap);
    tctx.fillRect(ox - gap / 2, oy - pad, gap, pad * 2);
    ctx.drawImage(tmp, cx - ox, cy - oy);
    return;
  }
  if (s.shape === "MOIRE") {
    const cx = (s.cx || 0) * k;
    const cy = (s.cy || 0) * k;
    const outer = ((s.outerDiameter || 0) * k) / 2;
    const thick = Math.max(0.08, (s.ringThickness || 0) * k);
    const gap = Math.max(0.08, (s.gap || 0) * k);
    const rings = Math.max(0, s.maxRings || 0);
    ctx.beginPath();
    for (let i = 0; i < rings; i++) {
      const ro = outer - i * (thick + gap);
      if (ro <= 0.1) break;
      const ri = Math.max(0, ro - thick);
      ctx.moveTo(cx + ro, cy);
      ctx.arc(cx, cy, ro, 0, TWO_PI);
      if (ri > 0.1) {
        ctx.moveTo(cx + ri, cy);
        ctx.arc(cx, cy, ri, 0, TWO_PI, true);
      }
    }
    ctx.fill("evenodd");
    const ct = (s.crossThickness || 0) * k;
    const cl = (s.crossLength || 0) * k;
    if (ct > 0 && cl > 0) {
      ctx.fillRect(cx - cl / 2, cy - ct / 2, cl, ct);
      ctx.fillRect(cx - ct / 2, cy - cl / 2, ct, cl);
    }
  }
}

function getApertureCanvas(ap, scale, color, dpr) {
  if (!ap || !ap.shapes || !ap.shapes.length) return null;
  const key = `${apertureId(ap)}|${ap.code}|${scale.toFixed(5)}|${color}|${dpr}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;

  const b = apertureBounds(ap);
  const pad = Math.max(0.02, (b.maxX - b.minX) * 0.02, (b.maxY - b.minY) * 0.02);
  const cssW = (b.maxX - b.minX + 2 * pad) * scale;
  const cssH = (b.maxY - b.minY + 2 * pad) * scale;
  if (!Number.isFinite(cssW) || !Number.isFinite(cssH) || cssW < 0.5 || cssH < 0.5 || cssW > 2048 || cssH > 2048) {
    cacheSet(key, null);
    return null;
  }
  const pxW = Math.max(1, Math.ceil(cssW * dpr));
  const pxH = Math.max(1, Math.ceil(cssH * dpr));
  const canvas = document.createElement("canvas");
  canvas.width = pxW;
  canvas.height = pxH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const originX = (-b.minX + pad) * scale;
  const originY = (b.maxY + pad) * scale;
  for (const s of ap.shapes) {
    ctx.save();
    ctx.translate(originX, originY);
    ctx.scale(1, -1);
    if (s.rotation) ctx.rotate(s.rotation);
    ctx.globalCompositeOperation = s.exposure === 0 ? "destination-out" : "source-over";
    drawMacroShape(ctx, s, scale, color);
    ctx.restore();
  }
  const result = { canvas, cssW, cssH, originX, originY };
  cacheSet(key, result);
  return result;
}

function quantizeScale(scale) {
  return Math.exp(Math.round(Math.log(scale) * APERTURE_SCALE_STEPS) / APERTURE_SCALE_STEPS);
}

// Standard apertures and most pad macros are plain filled shapes. Drawing them
// as vectors (and batching all flashes of one polarity run into a single fill)
// removes hundreds of thousands of offscreen sprite blits on large boards.
function simpleApertureInfo(ap) {
  if (!ap || ap._vec !== undefined) return ap ? ap._vec : null;
  let info = null;
  const ss = ap.shapes;
  if (ss && ss.length === 1) {
    const s = ss[0];
    if (s.exposure !== 0 && !s.hole) {
      if (s.shape === "C" && ap.shape === "C") {
        info = { kind: "C", diameter: s.diameter || ap.diameter || 0 };
      } else if (s.shape === "R" && ap.shape === "R" && !s.rotation && !ap.rotation) {
        info = { kind: "R", width: s.width || ap.width || 0, height: s.height || ap.height || 0 };
      } else if (s.shape === "O" && ap.shape === "O" && !s.rotation && !ap.rotation) {
        info = { kind: "O", width: s.width || ap.width || 0, height: s.height || ap.height || 0 };
      } else if (s.shape === "P" && ap.shape === "P") {
        info = { kind: "P", diameter: s.diameter || ap.diameter || 0, vertices: s.vertices || ap.vertices || 6, rotation: ap.rotation || 0 };
      }
    }
  }
  ap._vec = info;
  return info;
}

function appendAperturePath(ctx, info, x, y, scale) {
  if (info.kind === "C") {
    const r = Math.max(0.375, (info.diameter * scale) / 2);
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, TWO_PI);
    return;
  }
  if (info.kind === "R") {
    const w = Math.max(0.75, info.width * scale);
    const h = Math.max(0.75, info.height * scale);
    ctx.rect(x - w / 2, y - h / 2, w, h);
    return;
  }
  if (info.kind === "O") {
    const rx = Math.max(0.375, (info.width * scale) / 2);
    const ry = Math.max(0.375, (info.height * scale) / 2);
    ctx.moveTo(x + rx, y);
    ctx.ellipse(x, y, rx, ry, 0, 0, TWO_PI);
    return;
  }
  if (info.kind === "P") {
    const r = Math.max(0.375, (info.diameter * scale) / 2);
    const n = Math.max(3, info.vertices);
    const a0 = info.rotation || 0;
    for (let k = 0; k < n; k++) {
      const a = a0 + (k * TWO_PI) / n;
      const px = x + r * Math.cos(a);
      const py = y - r * Math.sin(a);
      if (k === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }
}

function vectorizableMacro(ap) {
  if (!ap || !ap.shapes || ap.shapes.length > 16) return false;
  for (const s of ap.shapes) {
    if (s.exposure === 0 || s.hole || s.shape === "THERMAL" || s.shape === "MOIRE") return false;
    if (s.shape !== "C" && s.shape !== "R" && s.shape !== "O" && s.shape !== "P"
      && s.shape !== "LINE" && s.shape !== "OUTLINE" && s.shape !== "POLY") return false;
  }
  return true;
}

function drawVectorMacro(ctx, ap, x, y, view, scale, color) {
  ctx.save();
  ctx.translate(x, y);
  if (view.rotation) ctx.rotate((view.rotation || 0) * DEG);
  if (view.mirrorX || view.mirrorY) ctx.scale(view.mirrorX ? -1 : 1, view.mirrorY ? -1 : 1);
  ctx.scale(1, -1);
  for (const s of ap.shapes) {
    ctx.save();
    if (s.rotation) ctx.rotate(s.rotation);
    drawMacroShape(ctx, s, scale, color);
    ctx.restore();
  }
  ctx.restore();
}

function drawFlash(ctx, prim, ap, T, view, scale, color, dpr) {
  const target = T(prim.x, prim.y);
  const info = simpleApertureInfo(ap);
  if (info) {
    ctx.fillStyle = color;
    ctx.beginPath();
    appendAperturePath(ctx, info, target.x, target.y, scale);
    ctx.fill();
    return;
  }
  if (vectorizableMacro(ap)) {
    drawVectorMacro(ctx, ap, target.x, target.y, view, scale, color);
    return;
  }
  const qScale = quantizeScale(scale);
  const sprite = getApertureCanvas(ap, qScale, color, dpr);
  if (sprite) {
    const k = scale / qScale;
    ctx.save();
    ctx.translate(target.x, target.y);
    if (view.rotation) ctx.rotate((view.rotation || 0) * DEG);
    if (view.mirrorX || view.mirrorY) ctx.scale(view.mirrorX ? -1 : 1, view.mirrorY ? -1 : 1);
    ctx.drawImage(sprite.canvas, -sprite.originX * k, -sprite.originY * k, sprite.cssW * k, sprite.cssH * k);
    ctx.restore();
    return;
  }
  // Fallback for extremely large apertures: draw shapes directly on the offscreen.
  ctx.save();
  ctx.translate(target.x, target.y);
  if (view.rotation) ctx.rotate((view.rotation || 0) * DEG);
  if (view.mirrorX || view.mirrorY) ctx.scale(view.mirrorX ? -1 : 1, view.mirrorY ? -1 : 1);
  ctx.scale(1, -1);
  for (const s of ap ? ap.shapes || [] : []) {
    ctx.save();
    if (s.rotation) ctx.rotate(s.rotation);
    ctx.globalCompositeOperation = s.exposure === 0 ? "destination-out" : "source-over";
    drawMacroShape(ctx, s, scale, color);
    ctx.restore();
  }
  ctx.restore();
}

function strokePath(ctx, pts, ap, scale, color) {
  if (pts.length < 2) return;
  const w = effectiveWidth(ap) * scale;
  const lw = Math.max(0.75, w);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // Oriented apertures (rectangle / obround) sweep along the trajectory.
  if (ap && (ap.shape === "R" || ap.shape === "O") && ap.width && ap.height) {
    const along = ap.width * scale;
    const across = Math.max(0.75, ap.height * scale);
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k];
      const b = pts[k + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 1e-6) continue;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      ctx.save();
      ctx.translate(a.x, a.y);
      ctx.rotate(ang);
      if (ap.shape === "R") {
        ctx.fillRect(0, -across / 2, len, across);
        ctx.fillRect(-along / 2, -across / 2, along, across);
        ctx.fillRect(len - along / 2, -across / 2, along, across);
      } else {
        ctx.fillRect(0, -across / 2, len, across);
        ctx.beginPath();
        ctx.ellipse(0, 0, along / 2, across / 2, 0, 0, TWO_PI);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(len, 0, along / 2, across / 2, 0, 0, TWO_PI);
        ctx.fill();
      }
      ctx.restore();
    }
    return;
  }

  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k].x, pts[k].y);
  ctx.stroke();
}

function drawStroke(ctx, prim, ap, T, view, scale, color) {
  if (prim.type === "line") {
    strokePath(ctx, [T(prim.x1, prim.y1), T(prim.x2, prim.y2)], ap, scale, color);
    return;
  }
  if (prim.type !== "arc" || !Number.isFinite(prim.r) || prim.r <= 0) return;

  const center = T(prim.cx, prim.cy);
  const r = prim.r * scale;
  let flip = -1;
  if (view.mirrorX) flip = -flip;
  if (view.mirrorY) flip = -flip;
  const sweepScreen = flip * (prim.sweep || 0);
  const a0 = Math.atan2(T(prim.x1, prim.y1).y - center.y, T(prim.x1, prim.y1).x - center.x);
  const a1 = a0 + sweepScreen;

  if (ap && (ap.shape === "R" || ap.shape === "O")) {
    const maxAngle = r > 0.5 ? 2 * Math.acos(Math.max(-1, 1 - 0.5 / r)) : Math.PI / 8;
    const steps = Math.max(2, Math.min(2000, Math.ceil(Math.abs(sweepScreen) / Math.max(0.01, maxAngle))));
    const pts = [];
    for (let k = 0; k <= steps; k++) {
      const a = a0 + (sweepScreen * k) / steps;
      pts.push({ x: center.x + r * Math.cos(a), y: center.y + r * Math.sin(a) });
    }
    strokePath(ctx, pts, ap, scale, color);
    return;
  }

  const w = effectiveWidth(ap) * scale;
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(0.75, w);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.arc(center.x, center.y, r, a0, a1, sweepScreen < 0);
  ctx.stroke();
}

// Cheap conservative viewport culling: skip primitives whose screen bbox lies
// entirely outside the canvas. Lets 30+ layer boards pan/zoom without drawing
// millions of off-screen D-codes.
function isPrimitiveVisible(p, doc, T, view, cssW, cssH) {
  const margin = 24;
  const padOf = (ap) => Math.max(4, (effectiveWidth(ap) * view.scale) / 2 + margin);
  if (p.type === "flash") {
    const s = T(p.x, p.y);
    const r = padOf(doc.apertures[p.d]);
    return s.x >= -r && s.x <= cssW + r && s.y >= -r && s.y <= cssH + r;
  }
  if (p.type === "line") {
    const a = T(p.x1, p.y1);
    const b = T(p.x2, p.y2);
    const r = padOf(doc.apertures[p.d]);
    return Math.max(a.x, b.x) >= -r && Math.min(a.x, b.x) <= cssW + r
      && Math.max(a.y, b.y) >= -r && Math.min(a.y, b.y) <= cssH + r;
  }
  if (p.type === "arc") {
    const c = T(p.cx, p.cy);
    const r = (p.r || 0) * view.scale + padOf(doc.apertures[p.d]);
    return c.x + r >= 0 && c.x - r <= cssW && c.y + r >= 0 && c.y - r <= cssH;
  }
  if (p.type === "region") {
    let bb = p._bbox;
    if (!bb) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const c of p.contours || []) {
        for (const pt of c) {
          if (pt.x < minX) minX = pt.x;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.y < minY) minY = pt.y;
          if (pt.y > maxY) maxY = pt.y;
        }
      }
      bb = p._bbox = Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
    }
    if (!bb) return false;
    const c1 = T(bb.minX, bb.minY);
    const c2 = T(bb.maxX, bb.minY);
    const c3 = T(bb.maxX, bb.maxY);
    const c4 = T(bb.minX, bb.maxY);
    return Math.max(c1.x, c2.x, c3.x, c4.x) >= -margin
      && Math.min(c1.x, c2.x, c3.x, c4.x) <= cssW + margin
      && Math.max(c1.y, c2.y, c3.y, c4.y) >= -margin
      && Math.min(c1.y, c2.y, c3.y, c4.y) <= cssH + margin;
  }
  return true;
}

function drawPrimitive(ctx, prim, doc, T, view, scale, color, dpr) {
  if (prim.type === "region") {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const contour of prim.contours || []) {
      if (contour.length < 3) continue;
      const first = T(contour[0].x, contour[0].y);
      ctx.moveTo(first.x, first.y);
      for (let k = 1; k < contour.length; k++) {
        const pt = T(contour[k].x, contour[k].y);
        ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath();
    }
    ctx.fill("evenodd");
    return;
  }
  const ap = doc.apertures[prim.d];
  if (prim.type === "flash") {
    drawFlash(ctx, prim, ap, T, view, scale, color, dpr);
  } else if (prim.type === "line" || prim.type === "arc") {
    drawStroke(ctx, prim, ap, T, view, scale, color);
  }
}

function drawGrid(ctx, width, height, view, gridColor) {
  if (!gridColor) return;
  let step = 10;
  if (view.scale > 120) step = 1;
  else if (view.scale > 30) step = 2;
  else if (view.scale > 10) step = 5;
  const topLeft = screenToWorld(0, 0, view, width, height);
  const bottomRight = screenToWorld(width, height, view, width, height);
  const x0 = Math.floor(Math.min(topLeft.x, bottomRight.x) / step) * step;
  const x1 = Math.ceil(Math.max(topLeft.x, bottomRight.x) / step) * step;
  const y0 = Math.floor(Math.min(topLeft.y, bottomRight.y) / step) * step;
  const y1 = Math.ceil(Math.max(topLeft.y, bottomRight.y) / step) * step;
  const count = (x1 - x0) / step + (y1 - y0) / step;
  if (count > 400) return;
  ctx.save();
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = x0; x <= x1; x += step) {
    const p = worldToScreen(x, y0, view, width, height);
    const q = worldToScreen(x, y1, view, width, height);
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
  }
  for (let y = y0; y <= y1; y += step) {
    const p = worldToScreen(x0, y, view, width, height);
    const q = worldToScreen(x1, y, view, width, height);
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
  }
  ctx.stroke();
  ctx.restore();
}

function getSpatialIndex(doc) {
  if (doc._spatial !== undefined) return doc._spatial;
  if ((doc.primitives || []).length < 3000 || !doc.bbox) return (doc._spatial = null);
  return (doc._spatial = buildSpatialIndex(doc, apertureBounds));
}

function getMaxApRadius(doc) {
  if (doc._maxApRadius !== undefined) return doc._maxApRadius;
  let max = 0;
  for (const ap of Object.values(doc.apertures || {})) {
    const b = apertureBounds(ap);
    max = Math.max(max, Math.abs(b.minX), Math.abs(b.maxX), Math.abs(b.minY), Math.abs(b.maxY));
  }
  return (doc._maxApRadius = max);
}

function viewportWorldBounds(view, cssW, cssH, marginWorld) {
  const p0 = screenToWorld(0, 0, view, cssW, cssH);
  const p1 = screenToWorld(cssW, 0, view, cssW, cssH);
  const p2 = screenToWorld(0, cssH, view, cssW, cssH);
  const p3 = screenToWorld(cssW, cssH, view, cssW, cssH);
  return {
    minX: Math.min(p0.x, p1.x, p2.x, p3.x) - marginWorld,
    minY: Math.min(p0.y, p1.y, p2.y, p3.y) - marginWorld,
    maxX: Math.max(p0.x, p1.x, p2.x, p3.x) + marginWorld,
    maxY: Math.max(p0.y, p1.y, p2.y, p3.y) + marginWorld
  };
}

function canBatchLine(ap) {
  return !(ap && (ap.shape === "R" || ap.shape === "O") && ap.width && ap.height);
}

function drawLayerPrimitives(ctx, layer, view, T, dpr, cssW, cssH,
  startIndex = 0, startClearing = false, deadline = Infinity, clock = null) {
  const doc = layer.doc;
  const prims = doc.primitives || [];
  let indices = null;
  if (doc.bbox && prims.length >= 3000) {
    const world = viewportWorldBounds(view, cssW, cssH, getMaxApRadius(doc) + 24 / view.scale);
    const bb = doc.bbox;
    // When the viewport covers the entire layer, index build + dedup + sort is
    // pure overhead: walk primitives directly in file order.
    if (!(world.minX <= bb.minX && world.minY <= bb.minY
      && world.maxX >= bb.maxX && world.maxY >= bb.maxY)) {
      const index = getSpatialIndex(doc);
      if (index) indices = querySpatialIndex(index, world.minX, world.minY, world.maxX, world.maxY);
    }
  }
  const len = indices ? indices.length : prims.length;
  const at = (k) => (indices ? indices[k] : k);

  // Hoist the affine transform into scalars so the hot line/flash loops emit
  // zero temporary {x,y} objects (a major GC source with 300k+ primitives).
  const rad = (view.rotation || 0) * DEG;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const scale = view.scale;
  const cx = view.centerX;
  const cy = view.centerY;
  const hw = cssW / 2;
  const hh = cssH / 2;
  const mx = view.mirrorX ? -1 : 1;
  const my = view.mirrorY ? -1 : 1;
  const margin = 24;
  const apOf = (d) => doc.apertures[d];
  const padOfAp = (ap) => Math.max(4, (effectiveWidth(ap) * scale) / 2 + margin);

  let clearing = startClearing;
  let i = startIndex;
  let steps = 0;
  ctx.globalCompositeOperation = clearing ? "destination-out" : "source-over";
  // All standard-aperture flashes within a single polarity run are opaque and
  // commutative, so they can be deferred and emitted in one beginPath()+fill().
  let flashQueue = [];
  const flushFlashes = () => {
    const n = flashQueue.length;
    if (!n) return;
    ctx.fillStyle = clearing ? "#000000" : layer.color;
    ctx.beginPath();
    for (let k = 0; k < n; k += 3) {
      appendAperturePath(ctx, flashQueue[k + 2], flashQueue[k], flashQueue[k + 1], scale);
    }
    ctx.fill();
    flashQueue = [];
  };

  while (i < len) {
    if (((++steps) & 511) === 0 && clock && clock() >= deadline) {
      flushFlashes();
      return { done: false, next: i, clearing };
    }
    const p = prims[at(i)];
    const type = p.type;
    const isClear = p.polarity === "C";
    const color = isClear ? "#000000" : layer.color;

    if (type === "line") {
      const ap = apOf(p.d);
      const r = padOfAp(ap);
      const dx1 = p.x1 - cx, dy1 = p.y1 - cy;
      const dx2 = p.x2 - cx, dy2 = p.y2 - cy;
      const ax = hw + mx * (dx1 * cos - dy1 * sin) * scale;
      const ay = hh - my * (dx1 * sin + dy1 * cos) * scale;
      const bx = hw + mx * (dx2 * cos - dy2 * sin) * scale;
      const by = hh - my * (dx2 * sin + dy2 * cos) * scale;
      if (Math.max(ax, bx) < -r || Math.min(ax, bx) > cssW + r
        || Math.max(ay, by) < -r || Math.min(ay, by) > cssH + r) { i++; continue; }
      if (isClear !== clearing) {
        flushFlashes();
        ctx.globalCompositeOperation = isClear ? "destination-out" : "source-over";
        clearing = isClear;
      }
      if (canBatchLine(ap)) {
        const d = p.d;
        const pol = p.polarity;
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(0.75, effectiveWidth(ap) * scale);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        i++;
        while (i < len) {
          const q = prims[at(i)];
          if (q.type !== "line" || q.d !== d || q.polarity !== pol) break;
          const qr = padOfAp(apOf(q.d));
          const qx1 = q.x1 - cx, qy1 = q.y1 - cy;
          const qx2 = q.x2 - cx, qy2 = q.y2 - cy;
          const qax = hw + mx * (qx1 * cos - qy1 * sin) * scale;
          const qay = hh - my * (qx1 * sin + qy1 * cos) * scale;
          const qbx = hw + mx * (qx2 * cos - qy2 * sin) * scale;
          const qby = hh - my * (qx2 * sin + qy2 * cos) * scale;
          if (Math.max(qax, qbx) < -qr || Math.min(qax, qbx) > cssW + qr
            || Math.max(qay, qby) < -qr || Math.min(qay, qby) > cssH + qr) { i++; continue; }
          if (((++steps) & 511) === 0 && clock && clock() >= deadline) {
            ctx.stroke();
            flushFlashes();
            return { done: false, next: i, clearing };
          }
          ctx.moveTo(qax, qay);
          ctx.lineTo(qbx, qby);
          i++;
        }
        ctx.stroke();
        continue;
      }
      drawStroke(ctx, p, ap, T, view, scale, color);
      i++;
      continue;
    }

    if (type === "flash") {
      const ap = apOf(p.d);
      const r = padOfAp(ap);
      const dx = p.x - cx, dy = p.y - cy;
      const sx = hw + mx * (dx * cos - dy * sin) * scale;
      const sy = hh - my * (dx * sin + dy * cos) * scale;
      if (sx < -r || sx > cssW + r || sy < -r || sy > cssH + r) { i++; continue; }
      const info = simpleApertureInfo(ap);
      if (isClear !== clearing) {
        flushFlashes();
        ctx.globalCompositeOperation = isClear ? "destination-out" : "source-over";
        clearing = isClear;
      }
      if (info) {
        flashQueue.push(sx, sy, info);
      } else if (vectorizableMacro(ap)) {
        drawVectorMacro(ctx, ap, sx, sy, view, scale, color);
      } else {
        drawFlash(ctx, p, ap, T, view, scale, color, dpr);
      }
      i++;
      continue;
    }

    if (!isPrimitiveVisible(p, doc, T, view, cssW, cssH)) { i++; continue; }
    if (isClear !== clearing) {
      flushFlashes();
      ctx.globalCompositeOperation = isClear ? "destination-out" : "source-over";
      clearing = isClear;
    }
    drawPrimitive(ctx, p, doc, T, view, scale, color, dpr);
    i++;
  }
  flushFlashes();
  if (clearing) ctx.globalCompositeOperation = "source-over";
  return { done: true, next: len, clearing: false };
}

// Reused full-screen surfaces for diff masks / results (no per-frame GC churn).
let maskCanvasA = null, maskCanvasB = null, diffResultCanvas = null, diffCache = null;
const LITTLE_ENDIAN = (() => {
  const buf = new ArrayBuffer(4);
  new Uint32Array(buf)[0] = 0x0a0b0c0d;
  return new Uint8Array(buf)[3] === 0x0a;
})();

function getMaskCanvas(which, pxW, pxH) {
  let c = which === "A" ? maskCanvasA : maskCanvasB;
  if (!c) {
    c = document.createElement("canvas");
    if (which === "A") maskCanvasA = c;
    else maskCanvasB = c;
  }
  if (c.width !== pxW || c.height !== pxH) {
    c.width = pxW;
    c.height = pxH;
  }
  return c;
}

function diffKey(pxW, pxH, dpr, view, layerA, layerB, options) {
  return `${pxW}|${pxH}|${dpr}|${view.scale.toFixed(6)}|${view.rotation || 0}|${!!view.mirrorX}|${!!view.mirrorY}|${options.grid ? 1 : 0}|${options.gridColor || ""}|${layerA.id}:${layerA.color}|${layerB.id}:${layerB.color}`;
}

// Pixel-level XOR comparison of two rendered layers.
// alpha of each mask represents final imaged copper after %LPD/%LPC polarity.
export function renderDiffScene(canvas, layerA, layerB, view, options = {}) {
  panCache = null;
  cancelProgressive();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = Math.max(1, canvas.clientWidth);
  const cssH = Math.max(1, canvas.clientHeight);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
    diffCache = null;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (!layerA || !layerB) {
    diffCache = null;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pxW, pxH);
    return { onlyA: 0, onlyB: 0, both: 0 };
  }

  const key = diffKey(pxW, pxH, dpr, view, layerA, layerB, options);
  // Pan-only fast path for diff mode as well.
  if (!options.forceFull && diffCache && diffCache.key === key) {
    const shifted = worldToScreen(diffCache.centerX, diffCache.centerY, view, cssW, cssH);
    const dx = shifted.x - cssW / 2;
    const dy = shifted.y - cssH / 2;
    // Never copy the main canvas back into the cache: that re-sampling loop
    // causes ghosting/trails. Keep the cached bitmap immutable.
    if (Math.abs(dx) <= cssW * 0.25 && Math.abs(dy) <= cssH * 0.25) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pxW, pxH);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.drawImage(diffCache.canvas, dx, dy, cssW, cssH);
      return diffCache.stats;
    }
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pxW, pxH);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const T = makeTransform(view, cssW, cssH);
  if (options.grid) {
    drawGrid(ctx, cssW, cssH, view, options.gridColor || "rgba(128,128,128,0.16)");
  }

  const mask = (layer, which) => {
    const off = getMaskCanvas(which, pxW, pxH);
    const octx = off.getContext("2d", { willReadFrequently: true });
    if (!octx) return null;
    octx.setTransform(1, 0, 0, 1, 0, 0);
    octx.clearRect(0, 0, pxW, pxH);
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawLayerPrimitives(octx, layer, view, T, dpr, cssW, cssH);
    return octx.getImageData(0, 0, pxW, pxH).data;
  };
  const dataA = mask(layerA, "A");
  const dataB = mask(layerB, "B");
  if (!dataA || !dataB) return { onlyA: 0, onlyB: 0, both: 0 };

  if (!diffResultCanvas) diffResultCanvas = document.createElement("canvas");
  if (diffResultCanvas.width !== pxW || diffResultCanvas.height !== pxH) {
    diffResultCanvas.width = pxW;
    diffResultCanvas.height = pxH;
  }
  const rctx = diffResultCanvas.getContext("2d");
  if (!rctx) return { onlyA: 0, onlyB: 0, both: 0 };
  const out = rctx.createImageData(pxW, pxH);
  const o = out.data;
  const c = options.diffColors || {};
  const ra = c.onlyA ? c.onlyA[0] : 239, ga = c.onlyA ? c.onlyA[1] : 68, ba = c.onlyA ? c.onlyA[2] : 68;
  const rb = c.onlyB ? c.onlyB[0] : 59, gb = c.onlyB ? c.onlyB[1] : 130, bb = c.onlyB ? c.onlyB[2] : 246;
  const rc = c.both ? c.both[0] : 148, gc = c.both ? c.both[1] : 163, bc = c.both ? c.both[2] : 184;
  let onlyA = 0, onlyB = 0, both = 0;
  const threshold = 32;

  if (LITTLE_ENDIAN) {
    const pxA = new Uint32Array(dataA.buffer);
    const pxB = new Uint32Array(dataB.buffer);
    const pxO = new Uint32Array(o.buffer);
    const rgbBoth = (bc << 16) | (gc << 8) | rc;
    const rgbA = (ba << 16) | (ga << 8) | ra;
    const rgbB = (bb << 16) | (gb << 8) | rb;
    for (let i = 0; i < pxO.length; i++) {
      const a = pxA[i] >>> 24;
      const b = pxB[i] >>> 24;
      const onA = a >= threshold;
      const onB = b >= threshold;
      if (onA && onB) { pxO[i] = ((Math.round(Math.max(a, b) * 0.4) << 24) | rgbBoth) >>> 0; both++; }
      else if (onA) { pxO[i] = ((Math.round(a * 0.95) << 24) | rgbA) >>> 0; onlyA++; }
      else if (onB) { pxO[i] = ((Math.round(b * 0.95) << 24) | rgbB) >>> 0; onlyB++; }
    }
  } else {
    for (let i = 0; i < o.length; i += 4) {
      const a = dataA[i + 3];
      const b = dataB[i + 3];
      const onA = a >= threshold;
      const onB = b >= threshold;
      if (onA && onB) {
        o[i] = rc; o[i + 1] = gc; o[i + 2] = bc;
        o[i + 3] = Math.round(Math.max(a, b) * 0.4);
        both++;
      } else if (onA) {
        o[i] = ra; o[i + 1] = ga; o[i + 2] = ba;
        o[i + 3] = Math.round(a * 0.95);
        onlyA++;
      } else if (onB) {
        o[i] = rb; o[i + 1] = gb; o[i + 2] = bb;
        o[i + 3] = Math.round(b * 0.95);
        onlyB++;
      }
    }
  }
  rctx.putImageData(out, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(diffResultCanvas, 0, 0);
  ctx.restore();

  if (!diffCache) {
    diffCache = { canvas: document.createElement("canvas"), key: "", centerX: 0, centerY: 0, stats: null };
  }
  if (diffCache.canvas.width !== pxW || diffCache.canvas.height !== pxH) {
    diffCache.canvas.width = pxW;
    diffCache.canvas.height = pxH;
  }
  const dctx = diffCache.canvas.getContext("2d");
  if (dctx) {
    dctx.setTransform(1, 0, 0, 1, 0, 0);
    dctx.clearRect(0, 0, pxW, pxH);
    dctx.drawImage(canvas, 0, 0);
    diffCache.key = key;
    diffCache.centerX = view.centerX;
    diffCache.centerY = view.centerY;
    diffCache.stats = { onlyA, onlyB, both };
  }
  return { onlyA, onlyB, both };
}

// Progressive, time-budgeted compositing: at most ~8 ms of layer drawing per
// frame. A zoom/rotation first shows an affine-transformed preview of the
// previous frame, then sharpens layer by layer without ever freezing the UI.
let progressiveJob = null;
let progressiveRaf = 0;
let offscreen = null;

const now = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());

function getOffscreen(pxW, pxH) {
  if (!offscreen) offscreen = document.createElement("canvas");
  if (offscreen.width !== pxW || offscreen.height !== pxH) {
    offscreen.width = pxW;
    offscreen.height = pxH;
  }
  return offscreen;
}

function cancelProgressive() {
  if (progressiveRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(progressiveRaf);
  }
  progressiveRaf = 0;
  progressiveJob = null;
}

function drawPaddedPreview(ctx, cache, view, cssW, cssH, dpr) {
  if (!cache || !cache.canvas || !cache.view) return;
  const v0 = cache.view;
  const map = (sx, sy) => {
    const w = screenToWorld(sx, sy, v0, cssW, cssH);
    return worldToScreen(w.x, w.y, view, cssW, cssH);
  };
  const C = map(0, 0);
  const VX = map(1, 0);
  const VY = map(0, 1);
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.transform(VX.x - C.x, VX.y - C.y, VY.x - C.x, VY.y - C.y, C.x, C.y);
  ctx.drawImage(
    cache.canvas, 0, 0, cache.fullPxW, cache.fullPxH,
    -cache.padCss, -cache.padCss, cache.fullCssW, cache.fullCssH
  );
  ctx.restore();
}

function stepProgressive(budgetMs) {
  const job = progressiveJob;
  if (!job || job.done) return;
  const t0 = now();
  // Using the same view with a larger viewport size shifts worldToScreen by
  // (padCss, padCss), so every existing culling/render path covers the padded
  // bitmap with zero extra parameters.
  const T = makeTransform(job.view, job.fullCssW, job.fullCssH);
  const { pctx, off, octx, layers } = job;
  const deadline = t0 + budgetMs;

  while (job.next < layers.length) {
    const layer = layers[job.next];
    if (!job.cursor) {
      octx.globalCompositeOperation = "source-over";
      octx.setTransform(1, 0, 0, 1, 0, 0);
      octx.clearRect(0, 0, job.fullPxW, job.fullPxH);
    }
    octx.setTransform(job.cdpr, 0, 0, job.cdpr, 0, 0);
    // Resumable at primitive granularity: each frame queues only ~budgetMs of
    // drawing commands so the browser compositor never builds a backlog.
    const st = drawLayerPrimitives(octx, layer, job.view, T, job.cdpr,
      job.fullCssW, job.fullCssH, job.cursor || 0, !!job.clearing, deadline, now);
    if (!st.done) {
      job.cursor = st.next;
      job.clearing = st.clearing;
      break;
    }
    pctx.save();
    pctx.globalAlpha = layer.opacity;
    pctx.setTransform(1, 0, 0, 1, 0, 0);
    pctx.drawImage(off, 0, 0);
    pctx.restore();
    pctx.setTransform(job.cdpr, 0, 0, job.cdpr, 0, 0);

    job.next++;
    job.cursor = 0;
    job.clearing = false;
    if (now() - t0 >= budgetMs) break;
  }

  const ctx = job.canvas.getContext("2d");
  if (!ctx) { cancelProgressive(); return; }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, job.pxW, job.pxH);
  ctx.setTransform(job.dpr, 0, 0, job.dpr, 0, 0);
  if (job.preview) {
    // First frame shows only the aligned previous view; never blend old and
    // newly rendered layers in the same frame (that would look like ghosting).
    // When there are no visible layers left (e.g. master hide all), drawing the
    // preview would leave stale pixels behind because the empty partial is
    // composited with source-over and cannot erase them.
    if (job.next < layers.length) {
      drawPaddedPreview(ctx, job.preview, job.view, job.cssW, job.cssH, job.dpr);
      job.preview = null;
      if (typeof requestAnimationFrame === "function") {
        progressiveRaf = requestAnimationFrame(() => {
          progressiveRaf = 0;
          stepProgressive(job.budgetMs);
        });
      } else {
        stepProgressive(job.budgetMs);
      }
      return;
    }
    job.preview = null;
  }
  const srcPad = job.padCss * job.cdpr;
  const srcW = Math.round(job.cssW * job.cdpr);
  const srcH = Math.round(job.cssH * job.cdpr);
  ctx.drawImage(job.partial, srcPad, srcPad, srcW, srcH, 0, 0, job.cssW, job.cssH);

  if (job.next >= layers.length) {
    job.done = true;
    // The padded bitmap becomes the immutable pan cache (zero extra copy).
    panCache = {
      key: job.key,
      canvas: job.partial,
      view: job.view,
      padCss: job.padCss,
      fullCssW: job.fullCssW,
      fullCssH: job.fullCssH,
      fullPxW: job.fullPxW,
      fullPxH: job.fullPxH
    };
    progressiveJob = null;
  } else if (typeof requestAnimationFrame === "function") {
    progressiveRaf = requestAnimationFrame(() => {
      progressiveRaf = 0;
      stepProgressive(job.budgetMs);
    });
  } else {
    stepProgressive(job.budgetMs);
  }
}

export function isSceneRendering() {
  return !!(progressiveJob && !progressiveJob.done);
}

export function renderScene(canvas, layers, view, options = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cdpr = cacheDpr(dpr);
  const cssW = Math.max(1, canvas.clientWidth);
  const cssH = Math.max(1, canvas.clientHeight);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
    // While actively resizing the sidebar, keep the padded cache so layout
    // dragging only shifts a bitmap instead of rebuilding 30+ layers per frame.
    if (!options.deferRebuild || !panCache) {
      panCache = null;
      cancelProgressive();
    }
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const key = sceneKey(cssW, cssH, cdpr, view, layers, options);

  // Pan-only path: one clear + one drawImage from an immutable padded bitmap.
  // The cache is never re-sampled into itself, so no blur/ghost buildup.
  if (!options.forceFull && panCache && panCache.key === key) {
    const shifted = worldToScreen(panCache.view.centerX, panCache.view.centerY, view, cssW, cssH);
    const dx = shifted.x - cssW / 2;
    const dy = shifted.y - cssH / 2;
    if (Math.abs(dx) <= panCache.padCss && Math.abs(dy) <= panCache.padCss) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, pxW, pxH);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.drawImage(
        panCache.canvas, 0, 0, panCache.fullPxW, panCache.fullPxH,
        dx - panCache.padCss, dy - panCache.padCss, panCache.fullCssW, panCache.fullCssH
      );
      return;
    }
  }

  // While the user is actively dragging, NEVER rebuild the scene: keep showing
  // the already composited bitmap shifted as far as possible. The missing margin
  // is filled in on pointerup, so dragging stays at constant frame cost.
  if (options.deferRebuild && panCache) {
    const shifted = worldToScreen(panCache.view.centerX, panCache.view.centerY, view, cssW, cssH);
    const dx = shifted.x - cssW / 2;
    const dy = shifted.y - cssH / 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pxW, pxH);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.drawImage(
      panCache.canvas, 0, 0, panCache.fullPxW, panCache.fullPxH,
      dx - panCache.padCss, dy - panCache.padCss, panCache.fullCssW, panCache.fullCssH
    );
    return;
  }

  // A progressive job for this exact view is already scheduled by rAF.
  if (!options.sync && !options.forceFull && progressiveJob && progressiveJob.key === key) return;

  cancelProgressive();
  const padCss = panPadCss(cssW, cssH);
  const fullCssW = cssW + 2 * padCss;
  const fullCssH = cssH + 2 * padCss;
  const fullPxW = Math.round(fullCssW * cdpr);
  const fullPxH = Math.round(fullCssH * cdpr);
  const visible = layers.filter((l) => l.visible && l.opacity > 0);
  const partial = getSceneBuffer(fullPxW, fullPxH);
  const pctx = partial.getContext("2d");
  const off = getOffscreen(fullPxW, fullPxH);
  const octx = off.getContext("2d");
  if (!pctx || !octx) return;
  pctx.setTransform(1, 0, 0, 1, 0, 0);
  pctx.clearRect(0, 0, fullPxW, fullPxH);
  pctx.setTransform(cdpr, 0, 0, cdpr, 0, 0);
  if (options.grid) {
    drawGrid(pctx, fullCssW, fullCssH, view, options.gridColor || "rgba(128,128,128,0.16)");
  }
  const preview = options.forceFull ? null : panCache;
  panCache = null;
  progressiveJob = {
    key,
    canvas,
    layers: visible,
    view: { ...view },
    dpr, cdpr, cssW, cssH, pxW, pxH,
    padCss, fullCssW, fullCssH, fullPxW, fullPxH,
    partial, pctx, off, octx,
    next: 0,
    done: false,
    preview,
    budgetMs: options.sync ? 1e9 : 6
  };
  if (options.sync) {
    while (progressiveJob && !progressiveJob.done) stepProgressive(1e9);
  } else {
    stepProgressive(progressiveJob.budgetMs);
  }
}
