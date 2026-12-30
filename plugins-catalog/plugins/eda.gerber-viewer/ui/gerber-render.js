// Canvas 2D renderer for parsed RS-274X Gerber / Excellon documents.
// Aperture drawing is composited offscreen so macro exposure-off, thermal gaps,
// holes and rotations follow the Ucamco spec without erasing unrelated copper.

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const MAX_APERTURE_CACHE = 160;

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

function drawFlash(ctx, prim, ap, T, view, scale, color, dpr) {
  const target = T(prim.x, prim.y);
  const sprite = getApertureCanvas(ap, scale, color, dpr);
  if (sprite) {
    ctx.save();
    ctx.translate(target.x, target.y);
    if (view.rotation) ctx.rotate((view.rotation || 0) * DEG);
    if (view.mirrorX || view.mirrorY) ctx.scale(view.mirrorX ? -1 : 1, view.mirrorY ? -1 : 1);
    ctx.drawImage(sprite.canvas, -sprite.originX, -sprite.originY, sprite.cssW, sprite.cssH);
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

function drawLayerMask(ctx, layer, view, T, dpr, color) {
  const doc = layer.doc;
  const prims = doc.primitives || [];
  let clearing = false;
  for (const p of prims) {
    const isClear = p.polarity === "C";
    if (isClear !== clearing) {
      ctx.globalCompositeOperation = isClear ? "destination-out" : "source-over";
      clearing = isClear;
    }
    drawPrimitive(ctx, p, doc, T, view, view.scale, isClear ? "#000000" : color, dpr);
  }
  if (clearing) ctx.globalCompositeOperation = "source-over";
}

// Pixel-level XOR comparison of two rendered layers.
// alpha of each mask represents final imaged copper after %LPD/%LPC polarity.
export function renderDiffScene(canvas, layerA, layerB, view, options = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = Math.max(1, canvas.clientWidth);
  const cssH = Math.max(1, canvas.clientHeight);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pxW, pxH);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const T = (x, y) => worldToScreen(x, y, view, cssW, cssH);
  if (options.grid) {
    drawGrid(ctx, cssW, cssH, view, options.gridColor || "rgba(128,128,128,0.16)");
  }
  if (!layerA || !layerB) return { onlyA: 0, onlyB: 0, both: 0 };

  const mask = (layer) => {
    const off = document.createElement("canvas");
    off.width = pxW;
    off.height = pxH;
    const octx = off.getContext("2d", { willReadFrequently: true });
    if (!octx) return null;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawLayerMask(octx, layer, view, T, dpr, "#ffffff");
    return octx.getImageData(0, 0, pxW, pxH).data;
  };
  const dataA = mask(layerA);
  const dataB = mask(layerB);
  if (!dataA || !dataB) return { onlyA: 0, onlyB: 0, both: 0 };

  const out = ctx.createImageData(pxW, pxH);
  const o = out.data;
  const c = options.diffColors || {};
  const ra = c.onlyA ? c.onlyA[0] : 239, ga = c.onlyA ? c.onlyA[1] : 68, ba = c.onlyA ? c.onlyA[2] : 68;
  const rb = c.onlyB ? c.onlyB[0] : 59, gb = c.onlyB ? c.onlyB[1] : 130, bb = c.onlyB ? c.onlyB[2] : 246;
  const rc = c.both ? c.both[0] : 148, gc = c.both ? c.both[1] : 163, bc = c.both ? c.both[2] : 184;
  let onlyA = 0, onlyB = 0, both = 0;
  const threshold = 32;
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
  const result = document.createElement("canvas");
  result.width = pxW;
  result.height = pxH;
  const rctx = result.getContext("2d");
  if (!rctx) return { onlyA, onlyB, both };
  rctx.putImageData(out, 0, 0);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(result, 0, 0);
  ctx.restore();
  return { onlyA, onlyB, both };
}

export function renderScene(canvas, layers, view, options = {}) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = Math.max(1, canvas.clientWidth);
  const cssH = Math.max(1, canvas.clientHeight);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW;
    canvas.height = pxH;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pxW, pxH);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const T = (x, y) => worldToScreen(x, y, view, cssW, cssH);

  if (options.grid) {
    drawGrid(ctx, cssW, cssH, view, options.gridColor || "rgba(128,128,128,0.16)");
  }

  for (const layer of layers) {
    if (!layer.visible || layer.opacity <= 0) continue;
    const off = document.createElement("canvas");
    off.width = pxW;
    off.height = pxH;
    const octx = off.getContext("2d");
    if (!octx) continue;
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const doc = layer.doc;
    const prims = doc.primitives || [];
    // %LPD / %LPC take effect in file order.
    let clearing = false;
    for (const p of prims) {
      const isClear = p.polarity === "C";
      if (isClear !== clearing) {
        octx.globalCompositeOperation = isClear ? "destination-out" : "source-over";
        clearing = isClear;
      }
      drawPrimitive(octx, p, doc, T, view, view.scale, isClear ? "#000000" : layer.color, dpr);
    }
    if (clearing) octx.globalCompositeOperation = "source-over";

    ctx.save();
    ctx.globalAlpha = layer.opacity;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(off, 0, 0);
    ctx.restore();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
}
