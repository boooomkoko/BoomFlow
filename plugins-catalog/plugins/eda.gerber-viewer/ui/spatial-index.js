// Uniform-grid spatial index over primitive world-space bounding boxes.
// Built lazily per document; turns zoomed-in viewport culling from O(N) into O(K)
// while preserving file order so %LPD/%LPC polarity sequence stays exact.

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function buildSpatialIndex(doc, apertureBoundsFn) {
  const prims = doc.primitives || [];
  const n = prims.length;
  const b = doc.bbox;
  if (!n || !b || !Number.isFinite(b.minX) || !Number.isFinite(b.maxX)) return null;

  const spanX = Math.max(1e-9, b.maxX - b.minX);
  const spanY = Math.max(1e-9, b.maxY - b.minY);
  const targetCells = clamp(Math.floor(n / 12), 16, 4096);
  const cols = clamp(Math.round(Math.sqrt((targetCells * spanX) / spanY)), 2, 64);
  const rows = clamp(Math.round(Math.sqrt((targetCells * spanY) / spanX)), 2, 64);
  const cellW = spanX / cols;
  const cellH = spanY / rows;

  const bounds = new Float64Array(n * 4);
  const buckets = new Array(cols * rows);
  const overflow = [];
  const apCache = new Map();

  function apRadius(ap) {
    if (!ap) return { rx: 0, ry: 0 };
    let r = apCache.get(ap);
    if (!r) {
      const ab = apertureBoundsFn(ap);
      r = {
        rx: Math.max(Math.abs(ab.minX), Math.abs(ab.maxX)),
        ry: Math.max(Math.abs(ab.minY), Math.abs(ab.maxY))
      };
      apCache.set(ap, r);
    }
    return r;
  }

  const maxCellsPerPrim = Math.min(256, Math.floor(cols * rows * 0.35));

  for (let i = 0; i < n; i++) {
    const p = prims[i];
    let minX, minY, maxX, maxY;
    if (p.type === "region") {
      const bb = p._bbox || regionBBox(p);
      if (!bb) { overflow.push(i); continue; }
      minX = bb.minX; minY = bb.minY; maxX = bb.maxX; maxY = bb.maxY;
    } else {
      const r = apRadius(doc.apertures[p.d]);
      if (p.type === "flash") {
        minX = p.x - r.rx; maxX = p.x + r.rx;
        minY = p.y - r.ry; maxY = p.y + r.ry;
      } else if (p.type === "line") {
        minX = Math.min(p.x1, p.x2) - r.rx; maxX = Math.max(p.x1, p.x2) + r.rx;
        minY = Math.min(p.y1, p.y2) - r.ry; maxY = Math.max(p.y1, p.y2) + r.ry;
      } else if (p.type === "arc" && Number.isFinite(p.r)) {
        const R = Math.abs(p.r) + Math.max(r.rx, r.ry);
        minX = p.cx - R; maxX = p.cx + R;
        minY = p.cy - R; maxY = p.cy + R;
      } else {
        minX = maxX = Number.isFinite(p.x) ? p.x : b.minX;
        minY = maxY = Number.isFinite(p.y) ? p.y : b.minY;
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
      overflow.push(i);
      continue;
    }
    const o = i * 4;
    bounds[o] = minX; bounds[o + 1] = minY; bounds[o + 2] = maxX; bounds[o + 3] = maxY;

    const c0 = clamp(Math.floor((minX - b.minX) / cellW), 0, cols - 1);
    const c1 = clamp(Math.floor((maxX - b.minX) / cellW), 0, cols - 1);
    const r0 = clamp(Math.floor((minY - b.minY) / cellH), 0, rows - 1);
    const r1 = clamp(Math.floor((maxY - b.minY) / cellH), 0, rows - 1);
    const cells = (c1 - c0 + 1) * (r1 - r0 + 1);
    if (cells > maxCellsPerPrim) {
      overflow.push(i);
      continue;
    }
    for (let cy = r0; cy <= r1; cy++) {
      for (let cx = c0; cx <= c1; cx++) {
        const k = cy * cols + cx;
        let arr = buckets[k];
        if (!arr) arr = buckets[k] = [];
        arr.push(i);
      }
    }
  }

  return {
    cols, rows, cellW, cellH,
    minX: b.minX, minY: b.minY,
    bounds, buckets, overflow,
    stamps: new Int32Array(n), seq: 0
  };
}

function regionBBox(p) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of p.contours || []) {
    for (const pt of c) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  return p._bbox = Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

// Returns primitive indices in ascending (file) order within the viewport.
export function querySpatialIndex(idx, minX, minY, maxX, maxY) {
  if (!idx) return null;
  const { cols, rows, cellW, cellH, minX: ox, minY: oy, bounds, buckets, overflow, stamps } = idx;
  if (idx.seq >= 2147483000) {
    stamps.fill(0);
    idx.seq = 0;
  }
  const seq = ++idx.seq;
  const out = [];
  const hit = (i) => {
    if (stamps[i] === seq) return;
    stamps[i] = seq;
    const o = i * 4;
    if (bounds[o + 2] < minX || bounds[o] > maxX || bounds[o + 3] < minY || bounds[o + 1] > maxY) return;
    out.push(i);
  };
  for (let k = 0; k < overflow.length; k++) hit(overflow[k]);
  const c0 = clamp(Math.floor((minX - ox) / cellW), 0, cols - 1);
  const c1 = clamp(Math.floor((maxX - ox) / cellW), 0, cols - 1);
  const r0 = clamp(Math.floor((minY - oy) / cellH), 0, rows - 1);
  const r1 = clamp(Math.floor((maxY - oy) / cellH), 0, rows - 1);
  for (let cy = r0; cy <= r1; cy++) {
    for (let cx = c0; cx <= c1; cx++) {
      const arr = buckets[cy * cols + cx];
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) hit(arr[k]);
    }
  }
  out.sort((a, b) => a - b);
  return out;
}
