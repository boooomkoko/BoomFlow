// Local offline loader for Allegro .brd boards and single .dra footprints.
// Uses the bundled pure-JS (asm.js) converter (ui/vendor/fp-converter.js) so the
// plugin can parse files directly inside the sandboxed WebUI iframe.
// The footprint extraction logic below mirrors the desktop workbench's
// Rust implementation (brd_extract_footprints / brd_instance_detail).

const SNAPSHOT_SCHEMA = "boomflow.footprint-library-snapshot/v1";

let converterPromise = null;

function loadConverterScript() {
  if (typeof window !== "undefined" && typeof window.createFpConverter === "function") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-fp-converter="1"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("解析器脚本加载失败")), { once: true });
      return;
    }
    const s = document.createElement("script");
    s.src = "vendor/fp-converter.js";
    s.async = true;
    s.dataset.fpConverter = "1";
    s.addEventListener("load", () => resolve(), { once: true });
    s.addEventListener("error", () => reject(new Error("解析器脚本加载失败（vendor/fp-converter.js）")), { once: true });
    document.head.appendChild(s);
  });
}

async function ensureConverter() {
  if (!converterPromise) {
    converterPromise = (async () => {
      await loadConverterScript();
      if (typeof window.createFpConverter !== "function") {
        throw new Error("解析器初始化失败：createFpConverter 不存在");
      }
      const mod = await window.createFpConverter();
      return mod;
    })();
    converterPromise.catch(() => {
      converterPromise = null;
    });
  }
  return converterPromise;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round3(v) {
  return Math.round(num(v) * 1000) / 1000;
}

function normalizeDeg(deg) {
  let d = num(deg) % 360;
  if (d < 0) d += 360;
  return d;
}

// ---------------------------------------------------------------------------
// Pad geometry reconstruction (port of the desktop workbench parser helpers)
// ---------------------------------------------------------------------------

function svgTokens(svg) {
  const out = [];
  let cur = "";
  for (const ch of String(svg)) {
    if ("MLAZmlazHV CQST".replace(" ", "").includes(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      out.push(ch);
    } else if (/[0-9.\-+eE]/.test(ch)) {
      cur += ch;
    } else if (cur) {
      out.push(cur);
      cur = "";
    }
  }
  if (cur) out.push(cur);
  return out;
}

function isAlphaToken(t) {
  return typeof t === "string" && t.length === 1 && /[A-Za-z]/.test(t);
}

function padGeom(pad) {
  const shape = typeof pad.shape === "string" ? pad.shape : "";
  const size = Array.isArray(pad.size) ? pad.size : [];
  const sx = Math.abs(num(size[0]));
  const sy = Math.abs(num(size[1]));
  if (shape === "circle") {
    let w = sx;
    let h = sy;
    if (w <= 0) w = h;
    if (h <= 0) h = w;
    if (w <= 0 || h <= 0) return null;
    const rx = w / 2;
    const ry = h / 2;
    const n = 24;
    const ring = [];
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n;
      ring.push([rx * Math.cos(a), ry * Math.sin(a)]);
    }
    return { kind: "circle", w, h, ring };
  }
  const svg = typeof pad.svgpath === "string" ? pad.svgpath : "";
  if (!svg.trim()) {
    if (sx <= 0 || sy <= 0) return null;
    const hw = sx / 2;
    const hh = sy / 2;
    return {
      kind: "rect",
      w: sx,
      h: sy,
      ring: [
        [hw, -hh],
        [-hw, -hh],
        [-hw, hh],
        [hw, hh]
      ]
    };
  }
  const toks = svgTokens(svg);
  const pts = [];
  let arcR = null;
  let isOval = false;
  let cmd = "\0";
  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    if (isAlphaToken(t)) {
      cmd = t;
      if (cmd === "A") isOval = true;
      i += 1;
      continue;
    }
    const start = i;
    while (i < toks.length && !isAlphaToken(toks[i])) i += 1;
    const nums = toks
      .slice(start, i)
      .map((s) => parseFloat(s))
      .filter((v) => Number.isFinite(v));
    if (cmd === "M" || cmd === "L") {
      let k = 0;
      while (k + 1 < nums.length) {
        pts.push([nums[k], nums[k + 1]]);
        k += 2;
      }
    } else if (cmd === "A") {
      let k = 0;
      while (k + 6 < nums.length) {
        if (arcR === null) arcR = Math.abs(nums[k]);
        k += 7;
      }
    }
  }
  let maxAbsX = 0;
  let maxAbsY = 0;
  for (const p of pts) {
    if (Math.abs(p[0]) > maxAbsX) maxAbsX = Math.abs(p[0]);
    if (Math.abs(p[1]) > maxAbsY) maxAbsY = Math.abs(p[1]);
  }
  if (maxAbsX <= 0 && maxAbsY <= 0) return null;
  if (isOval) {
    const r = Math.abs(arcR === null ? Math.min(maxAbsX, maxAbsY) : arcR);
    const horizontalFirst = pts.length >= 2 && Math.abs(pts[0][1] - pts[1][1]) < 1e-6;
    const w = horizontalFirst ? 2 * maxAbsX + 2 * r : 2 * maxAbsX;
    const h = horizontalFirst ? 2 * maxAbsY : 2 * maxAbsY + 2 * r;
    if (w <= 0 || h <= 0) return null;
    const steps = 16;
    const ring = [];
    if (w >= h) {
      const rr = h / 2;
      const cx = w / 2 - rr;
      for (let k = 0; k <= steps; k++) {
        const a = -Math.PI / 2 + (Math.PI * k) / steps;
        ring.push([cx + rr * Math.cos(a), rr * Math.sin(a)]);
      }
      for (let k = 0; k <= steps; k++) {
        const a = Math.PI / 2 + (Math.PI * k) / steps;
        ring.push([-cx + rr * Math.cos(a), rr * Math.sin(a)]);
      }
    } else {
      const rr = w / 2;
      const cy = h / 2 - rr;
      for (let k = 0; k <= steps; k++) {
        const a = (Math.PI * k) / steps;
        ring.push([rr * Math.cos(a), cy + rr * Math.sin(a)]);
      }
      for (let k = 0; k <= steps; k++) {
        const a = Math.PI + (Math.PI * k) / steps;
        ring.push([rr * Math.cos(a), -cy + rr * Math.sin(a)]);
      }
    }
    return { kind: "oval", w, h, ring };
  }
  const w = 2 * maxAbsX;
  const h = 2 * maxAbsY;
  if (w <= 0 || h <= 0) return null;
  const hw = w / 2;
  const hh = h / 2;
  return {
    kind: "rect",
    w,
    h,
    ring: [
      [hw, -hh],
      [-hw, -hh],
      [-hw, hh],
      [hw, hh]
    ]
  };
}

function padPos(pad) {
  const arr = pad && Array.isArray(pad.pos) ? pad.pos : null;
  if (!arr || arr.length < 2) return null;
  const x = Number(arr[0]);
  const y = Number(arr[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

// ---------------------------------------------------------------------------
// Footprint instance -> detail JSON (same schema as desktop FootprintDetailData)
// ---------------------------------------------------------------------------

function instanceDetail(name, fp) {
  const center = Array.isArray(fp.center) ? fp.center : [];
  const cx = num(center[0]);
  const cy = num(center[1]);
  const angle = fp.bbox && typeof fp.bbox === "object" ? num(fp.bbox.angle) : 0;
  const mirrored = fp.layer === "B";
  const theta = (-angle * Math.PI) / 180;
  const sr = Math.sin(theta);
  const cr = Math.cos(theta);

  const order = [];
  const groups = new Map();
  const pads = Array.isArray(fp.pads) ? fp.pads : [];
  for (const pad of pads) {
    const layers = Array.isArray(pad.layers) ? pad.layers : [];
    const hasF = layers.some((l) => l === "F");
    const hasB = layers.some((l) => l === "B");
    if (!hasF && !hasB) continue;
    const pos = padPos(pad) || [cx, cy];
    const dx = pos[0] - cx;
    const dy = pos[1] - cy;
    let lx = dx * cr - dy * sr;
    const ly = dx * sr + dy * cr;
    if (mirrored) lx = -lx;
    const padAngle = Number.isFinite(Number(pad.angle)) ? Number(pad.angle) : angle;
    const localRot = normalizeDeg(mirrored ? angle - padAngle : padAngle - angle);
    const pin = pad.pin == null ? "" : String(pad.pin).trim();
    let drill = null;
    if (Array.isArray(pad.drillsize)) {
      const w = Math.abs(num(pad.drillsize[0]));
      const h = Math.abs(pad.drillsize.length > 1 ? num(pad.drillsize[1]) : w);
      if (w > 0) drill = [w, h];
    }
    const isTh = pad.type === "th" || !!drill;
    const key = pin + "|" + Math.round(lx * 1000) + "|" + Math.round(ly * 1000);
    const existing = groups.get(key);
    if (existing) {
      existing.et = existing.et || hasF;
      existing.eb = existing.eb || hasB;
      existing.th = existing.th || isTh;
      if (!existing.drill) existing.drill = drill;
      const curIsF = Array.isArray(existing.pad.layers) && existing.pad.layers.some((l) => l === "F");
      if (hasF && !curIsF) existing.pad = pad;
    } else {
      order.push(key);
      groups.set(key, {
        pin,
        lx,
        ly,
        rot: localRot,
        et: hasF,
        eb: hasB,
        th: isTh,
        drill,
        pad
      });
    }
  }

  const pins = [];
  const padGeoms = {};
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let hasEb = false;

  for (const key of order) {
    const g = groups.get(key);
    if (!g) continue;
    hasEb = hasEb || g.eb;
    const pMap = {};
    let ps = "pad";
    const gm = padGeom(g.pad);
    if (gm) {
      const ring = gm.ring.map((p) => (mirrored ? [-p[0], p[1]] : [p[0], p[1]]));
      const thRad = (g.rot * Math.PI) / 180;
      const s = Math.sin(thRad);
      const c = Math.cos(thRad);
      let rminX = Infinity;
      let rminY = Infinity;
      let rmaxX = -Infinity;
      let rmaxY = -Infinity;
      for (const p of ring) {
        const x = p[0] * c - p[1] * s;
        const y = p[0] * s + p[1] * c;
        p[0] = x;
        p[1] = y;
        if (x < rminX) rminX = x;
        if (y < rminY) rminY = y;
        if (x > rmaxX) rmaxX = x;
        if (y > rmaxY) rmaxY = y;
      }
      const geomKey =
        (mirrored ? "m:" : "") + gm.kind + ":" + gm.w.toFixed(3) + "x" + gm.h.toFixed(3) + ":" + g.rot.toFixed(1);
      if (!Object.prototype.hasOwnProperty.call(padGeoms, geomKey)) {
        const contour = [];
        if (ring.length) contour.push([round3(ring[0][0]), round3(ring[0][1])]);
        for (let i = 1; i < ring.length; i++) {
          contour.push(["L", round3(ring[i][0]), round3(ring[i][1])]);
        }
        padGeoms[geomKey] = [contour];
      }
      if (g.et) pMap.ET = geomKey;
      if (g.eb) pMap.EB = geomKey;
      ps = gm.kind + " " + gm.w.toFixed(2) + "x" + gm.h.toFixed(2);
      if (g.lx + rminX < minX) minX = g.lx + rminX;
      if (g.ly + rminY < minY) minY = g.ly + rminY;
      if (g.lx + rmaxX > maxX) maxX = g.lx + rmaxX;
      if (g.ly + rmaxY > maxY) maxY = g.ly + rmaxY;
    } else {
      if (g.lx - 0.2 < minX) minX = g.lx - 0.2;
      if (g.ly - 0.2 < minY) minY = g.ly - 0.2;
      if (g.lx + 0.2 > maxX) maxX = g.lx + 0.2;
      if (g.ly + 0.2 > maxY) maxY = g.ly + 0.2;
    }
    const hole = g.drill ? { t: "circle_drill", w: g.drill[0], h: g.drill[1], ox: 0, oy: 0 } : null;
    pins.push({
      n: g.pin,
      x: round3(g.lx),
      y: round3(g.ly),
      r: round3(g.rot),
      ps,
      th: !!g.th,
      p: pMap,
      h: hole
    });
  }

  const bBox = Number.isFinite(minX) ? [round3(minX), round3(minY), round3(maxX), round3(maxY)] : [0, 0, 0, 0];
  const layers = ["ETCH/TOP"];
  if (hasEb) layers.push("ETCH/BOTTOM");
  return {
    name,
    symbolType: "PACKAGE",
    sourceKind: "dra",
    units: "mm",
    heightMax: null,
    heightMin: null,
    layers,
    textBlocks: [],
    padGeoms,
    pins,
    paths: Array.isArray(fp.paths) ? fp.paths : [],
    shapes: Array.isArray(fp.shapes) ? fp.shapes : [],
    texts: Array.isArray(fp.texts) ? fp.texts : [],
    bBox
  };
}

function extractFootprints(data) {
  const compByRef = new Map();
  const comps = data && Array.isArray(data.components) ? data.components : [];
  for (const c of comps) {
    const r = c && typeof c.ref === "string" ? c.ref.trim() : "";
    const fp = c && typeof c.footprint === "string" ? c.footprint.trim() : "";
    if (!r || !fp) continue;
    if (!compByRef.has(r)) compByRef.set(r, fp);
  }
  const fps =
    data && data.pcbdata && Array.isArray(data.pcbdata.footprints) ? data.pcbdata.footprints : [];
  const groups = new Map();
  for (const fp of fps) {
    const r = fp && typeof fp.ref === "string" ? fp.ref.trim() : "";
    const name = compByRef.get(r);
    if (!name) continue;
    const key = name.toLowerCase();
    const isFront = fp.layer === "F";
    const existing = groups.get(key);
    if (existing) {
      const existingFront = existing.fp.layer === "F";
      if (isFront && !existingFront) groups.set(key, { name, fp });
    } else {
      groups.set(key, { name, fp });
    }
  }
  const out = [];
  for (const key of Array.from(groups.keys()).sort()) {
    const g = groups.get(key);
    out.push({ name: g.name, nameKey: key, detail: instanceDetail(g.name, g.fp) });
  }
  return out;
}

function buildItem(entry, fileLabel) {
  const detail = entry.detail || {};
  const pins = Array.isArray(detail.pins) ? detail.pins : [];
  const bb = Array.isArray(detail.bBox) && detail.bBox.length >= 4 ? detail.bBox.map(num) : [0, 0, 0, 0];
  let thCount = 0;
  for (const p of pins) if (p && p.th) thCount++;
  const smdCount = pins.length - thCount;
  const name = entry.name || "footprint";
  return {
    id: entry.nameKey || name.toLowerCase(),
    name,
    nameKey: entry.nameKey || name.toLowerCase(),
    draPath: fileLabel || null,
    draSize: 0,
    draMtimeMs: 0,
    psmPath: null,
    psmSize: 0,
    psmMtimeMs: 0,
    sourceKind: "dra_only",
    psmOutdated: false,
    duplicateDraPaths: [],
    duplicatePsmPaths: [],
    indexed: true,
    indexedFrom: "dra",
    loadError: null,
    units: detail.units || "mm",
    symbolType: detail.symbolType || "PACKAGE",
    widthMm: round3(bb[2] - bb[0]),
    heightMm: round3(bb[3] - bb[1]),
    bBoxMm: bb,
    pinCount: pins.length,
    thCount,
    smdCount,
    mountType: thCount > 0 ? (smdCount > 0 ? "mixed" : "th") : "smd",
    estimatedPitchMm: null,
    padstacks: [],
    missingPadstacks: [],
    hasPlaceBound: false,
    placeBoundHeightMax: null,
    placeBoundHeightMin: null,
    hasSilk: false,
    hasAssembly: false,
    hasRefDesSilk: false,
    hasRefDesAssy: false,
    hasSolderMask: false,
    hasPaste: false,
    silkOverPadCount: 0,
    missingMaskPinCount: 0,
    missingPastePinCount: 0,
    pathCount: 0,
    shapeCount: 0,
    textCount: 0,
    issues: [],
    preview: null
  };
}

function makeSnapshot(items, libraryPath) {
  let detailCount = 0;
  for (const it of items) if (it.detail) detailCount++;
  return {
    schema: SNAPSHOT_SCHEMA,
    exportedAtMs: Date.now(),
    toolVersion: "builtin-brd-parser",
    libraryPath: libraryPath || "",
    itemCount: items.length,
    detailCount,
    items
  };
}

async function runConverter(mode, fileName, bytes, outPath) {
  const mod = await ensureConverter();
  const FS = mod.FS;
  const inputPath = "/" + fileName;
  try {
    FS.writeFile(inputPath, bytes);
    mod.callMain([mode, inputPath, outPath]);
    if (!FS.analyzePath(outPath).exists) {
      throw new Error("解析器未生成输出文件");
    }
    const text = FS.readFile(outPath, { encoding: "utf8" });
    return JSON.parse(text);
  } finally {
    try {
      if (FS.analyzePath(inputPath).exists) FS.unlink(inputPath);
    } catch {
      // ignore cleanup errors
    }
    try {
      if (FS.analyzePath(outPath).exists) FS.unlink(outPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

export function isBrdFileName(name) {
  return typeof name === "string" && name.trim().toLowerCase().endsWith(".brd");
}

export function isDraFileName(name) {
  return typeof name === "string" && name.trim().toLowerCase().endsWith(".dra");
}

export async function loadBrdSnapshot(file, onProgress) {
  if (!file) throw new Error("未选择 .brd 文件");
  if (onProgress) onProgress("正在读取 " + file.name + " …");
  const buf = await file.arrayBuffer();
  if (onProgress) onProgress("正在解析 .brd 封装（本地离线解析，文件较大时可能需要数秒）…");
  let data;
  try {
    data = await runConverter("--fp-json", "in.brd", new Uint8Array(buf), "/fp.json");
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    throw new Error("解析 .brd 失败：" + msg + "（若为旧版 16.x 格式可能暂不支持）");
  }
  const extracted = extractFootprints(data);
  if (extracted.length === 0) {
    throw new Error("未从 .brd 中提取到任何封装（未找到元件/封装实例）");
  }
  const items = extracted.map((e) => ({
    item: buildItem(e, file.name),
    detail: e.detail
  }));
  return makeSnapshot(items, file.name);
}

export async function loadDraSnapshot(file, onProgress) {
  if (!file) throw new Error("未选择 .dra 文件");
  if (onProgress) onProgress("正在读取 " + file.name + " …");
  const buf = await file.arrayBuffer();
  if (onProgress) onProgress("正在解析 .dra 封装…");
  let detail;
  try {
    detail = await runConverter("--dra-detail", "in.dra", new Uint8Array(buf), "/dra.json");
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    throw new Error("解析 .dra 失败：" + msg);
  }
  // The converter names the symbol after the virtual input file ("in.dra"), so every
  // .dra would share the same name. Always use the real file stem as the footprint name.
  const stem = String(file.name).replace(/\.dra$/i, "").trim() || "footprint";
  const name = stem;
  const nameKey = name.toLowerCase();
  if (detail && typeof detail === "object") detail.name = name;
  const entry = { name, nameKey, detail };
  const items = [{ item: buildItem(entry, file.name), detail }];
  return makeSnapshot(items, file.name);
}

function completenessScore(entry) {
  const item = entry && entry.item ? entry.item : {};
  const detail = entry && entry.detail ? entry.detail : {};
  const pinCount = Number(item.pinCount) || 0;
  const graphics =
    (Array.isArray(detail.paths) ? detail.paths.length : 0) +
    (Array.isArray(detail.shapes) ? detail.shapes.length : 0) +
    (Array.isArray(detail.texts) ? detail.texts.length : 0);
  return pinCount * 100000 + graphics;
}

// Merge multiple snapshots into one side library; duplicate footprint names keep the
// most complete entry (more pins, then more graphics/texts), preserving first-seen order.
export function mergeSnapshots(snapshots, libraryPath) {
  const merged = new Map();
  const list = Array.isArray(snapshots) ? snapshots : [];
  for (const snap of list) {
    const items = snap && Array.isArray(snap.items) ? snap.items : [];
    for (const entry of items) {
      if (!entry || !entry.item) continue;
      const item = entry.item;
      const key = String(item.nameKey || item.name || "").trim().toLowerCase();
      if (!key) continue;
      const existing = merged.get(key);
      if (!existing || completenessScore(entry) > completenessScore(existing)) {
        merged.set(key, entry);
      }
    }
  }
  return makeSnapshot(Array.from(merged.values()), libraryPath || "");
}

export async function loadFilesSnapshot(files, onProgress) {
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  if (list.length === 0) throw new Error("未选择文件");
  if (list.some((f) => isBrdFileName(f.name)) && list.length > 1) {
    throw new Error(".brd 单板仅支持单选；可单独选择 1 个 .brd，或改选多个 .dra 合并对比");
  }
  const snapshots = [];
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    const prefix = list.length > 1 ? "(" + (i + 1) + "/" + list.length + ") " : "";
    const report = (msg) => {
      if (onProgress) onProgress(prefix + msg);
    };
    try {
      if (isBrdFileName(file.name)) {
        snapshots.push(await loadBrdSnapshot(file, report));
      } else if (isDraFileName(file.name)) {
        snapshots.push(await loadDraSnapshot(file, report));
      } else {
        throw new Error("不支持的文件类型（仅支持 .brd / .dra）");
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      throw new Error("文件 " + file.name + " 解析失败：" + msg);
    }
    await new Promise((r) => setTimeout(r, 0));
  }
  if (snapshots.length === 1) return snapshots[0];
  const names = list.map((f) => f.name).join(" + ");
  return mergeSnapshots(snapshots, names);
}
