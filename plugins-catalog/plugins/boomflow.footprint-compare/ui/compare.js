// Footprint library comparison engine (ported from desktop rules).
// Pure ES module: runs inside the isolated bfplugin:// iframe, no host access.

export const SNAPSHOT_SCHEMA = "boomflow.footprint-library-snapshot/v1";
export const DEFAULT_TOL_MM = 0.01;

export const STATUS_LABELS = {
  added: "新增",
  removed: "删除",
  modified: "变更",
  same: "一致",
  unindexed: "未提取"
};

function num(v) {
  return typeof v === "number" && isFinite(v) ? v : 0;
}

export function fmt3(v) {
  const r = Math.round(num(v) * 1000) / 1000;
  if (r === 0) return "0";
  return r.toFixed(3);
}

function fmt2(v) {
  return num(v).toFixed(2);
}

function fmtAngle(v) {
  if (Math.abs(v - Math.round(v)) < 1e-3) return String(Math.round(v));
  return v.toFixed(1);
}

export function validateSnapshot(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "快照文件不是合法 JSON 对象" };
  }
  if (raw.schema !== SNAPSHOT_SCHEMA) {
    return { ok: false, error: "快照 schema 不匹配，期望 " + SNAPSHOT_SCHEMA };
  }
  if (!Array.isArray(raw.items)) {
    return { ok: false, error: "快照缺少 items 数组" };
  }
  return { ok: true };
}

export function snapshotSummary(raw) {
  const items = Array.isArray(raw && raw.items) ? raw.items : [];
  let withDetail = 0;
  for (const entry of items) {
    if (entry && entry.detail) withDetail++;
  }
  return {
    libraryPath: (raw && typeof raw.libraryPath === "string" && raw.libraryPath) || "",
    exportedAtMs: num(raw && raw.exportedAtMs),
    toolVersion: (raw && typeof raw.toolVersion === "string" && raw.toolVersion) || "",
    itemCount: items.length,
    detailCount: withDetail
  };
}

function itemKey(entry) {
  const item = (entry && entry.item) || {};
  let key = typeof item.nameKey === "string" ? item.nameKey.trim() : "";
  if (!key && typeof item.name === "string") key = item.name.trim().toLowerCase();
  if (!key && typeof item.name === "string") key = item.name;
  return key;
}

function indexSnapshot(raw) {
  const map = new Map();
  const items = Array.isArray(raw && raw.items) ? raw.items : [];
  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry.item || {};
    const key = itemKey(entry);
    if (!key || map.has(key)) continue;
    map.set(key, {
      key,
      name: typeof item.name === "string" ? item.name : key,
      item,
      detail: entry.detail && typeof entry.detail === "object" ? entry.detail : null
    });
  }
  return map;
}

function pinMap(detail) {
  const map = new Map();
  const pins = detail && Array.isArray(detail.pins) ? detail.pins : [];
  for (const pin of pins) {
    if (!pin || typeof pin !== "object") continue;
    let key = "";
    if (typeof pin.n === "string") key = pin.n.trim();
    else if (typeof pin.n === "number") key = String(pin.n);
    if (!key || map.has(key)) continue;
    map.set(key, pin);
  }
  return map;
}

function pinRotationDeg(pin) {
  const r = num(pin && pin.r);
  const m = ((r % 360) + 360) % 360;
  return m > 359.999 ? 0 : m;
}

function canonicalSeg(seg) {
  if (!Array.isArray(seg) || seg.length === 0) return null;
  if (typeof seg[0] !== "string") return null;
  let s = '["' + seg[0] + '"';
  for (let i = 1; i < seg.length; i++) {
    const x = seg[i];
    if (typeof x === "number" && isFinite(x)) s += "," + fmt3(x);
    else if (typeof x === "boolean") s += "," + (x ? "1" : "0");
  }
  return s + "]";
}

function canonicalSegList(list) {
  if (!Array.isArray(list)) return "";
  const out = [];
  for (const seg of list) {
    const s = canonicalSeg(seg);
    if (s) out.push(s);
  }
  return out.join(",");
}

function canonicalContours(contours) {
  if (!Array.isArray(contours)) return "";
  const parts = [];
  for (const contour of contours) {
    const items = [];
    if (Array.isArray(contour)) {
      for (const seg of contour) {
        if (Array.isArray(seg) && seg.length >= 2 && typeof seg[0] === "number" && typeof seg[1] === "number") {
          items.push("[" + fmt3(seg[0]) + "," + fmt3(seg[1]) + "]");
        } else {
          const s = canonicalSeg(seg);
          if (s) items.push(s);
        }
      }
    }
    parts.push("[" + items.join(",") + "]");
  }
  return parts.join(",");
}

function padGeomsDigest(detail) {
  const geoms = detail && detail.padGeoms && typeof detail.padGeoms === "object" ? detail.padGeoms : {};
  const entries = Object.keys(geoms)
    .sort()
    .map((k) => k + "=" + canonicalContours(geoms[k]) + ";");
  return entries.join("");
}

function graphicsItems(detail) {
  const paths = [];
  const shapes = [];
  const texts = [];
  const rawPaths = detail && Array.isArray(detail.paths) ? detail.paths : [];
  for (const p of rawPaths) {
    const layer = String((p && p.l) || "").trim().toUpperCase();
    paths.push(layer + "|" + canonicalSegList(p && p.s));
  }
  const rawShapes = detail && Array.isArray(detail.shapes) ? detail.shapes : [];
  for (const s of rawShapes) {
    const layer = String((s && s.l) || "").trim().toUpperCase();
    const outer = canonicalSegList(s && s.o);
    const voids = Array.isArray(s && s.v) ? s.v.map((v) => canonicalSegList(v)) : [];
    shapes.push(layer + "|" + outer + "|" + voids.join(";"));
  }
  const rawTexts = detail && Array.isArray(detail.texts) ? detail.texts : [];
  for (const t of rawTexts) {
    const layer = String((t && t.l) || "").trim().toUpperCase();
    const text = (t && typeof t.t === "string" && t.t) || "";
    texts.push(layer + "|" + text + "|" + fmt3(t && t.x) + "," + fmt3(t && t.y) + "|" + fmt3(t && t.r));
  }
  return { paths, shapes, texts };
}

function graphicsDigest(detail) {
  const g = graphicsItems(detail);
  g.paths.sort();
  g.shapes.sort();
  g.texts.sort();
  return "P:" + g.paths.join("\n") + "\nS:" + g.shapes.join("\n") + "\nT:" + g.texts.join("\n");
}

function detailBBox(detail, item) {
  const bb = detail && Array.isArray(detail.bBox) ? detail.bBox : null;
  if (bb && bb.length === 4) {
    return [num(bb[0]), num(bb[1]), num(bb[2]), num(bb[3])];
  }
  const ibb = item && Array.isArray(item.bBoxMm) ? item.bBoxMm : [0, 0, 0, 0];
  if (num(ibb[2]) > num(ibb[0]) || num(ibb[3]) > num(ibb[1])) {
    return [num(ibb[0]), num(ibb[1]), num(ibb[2]), num(ibb[3])];
  }
  return [0, 0, num(item && item.widthMm), num(item && item.heightMm)];
}

function heightOf(detail, key) {
  const v = detail && detail[key];
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
}

function summarizePins(nums) {
  if (nums.length > 8) return nums.slice(0, 8).join(", ") + " 等 " + nums.length + " 个";
  return nums.join(", ");
}

// Mirrors desktop compare_detail_values: returns human-readable diff reasons.
export function compareDetailValues(oldDetail, newDetail, oldItem, newItem, tolMm) {
  const reasons = [];
  const tol = Math.max(0.0001, num(tolMm) || DEFAULT_TOL_MM);

  const oldPins = pinMap(oldDetail);
  const newPins = pinMap(newDetail);
  const addedPins = [];
  const removedPins = [];
  for (const k of newPins.keys()) {
    if (!oldPins.has(k)) addedPins.push(k);
  }
  for (const k of oldPins.keys()) {
    if (!newPins.has(k)) removedPins.push(k);
  }
  if (addedPins.length) reasons.push("新增引脚：" + summarizePins(addedPins));
  if (removedPins.length) reasons.push("删除引脚：" + summarizePins(removedPins));

  for (const [pinNum, op] of oldPins) {
    const np = newPins.get(pinNum);
    if (!np) continue;
    const ox = num(op.x);
    const oy = num(op.y);
    const nx = num(np.x);
    const ny = num(np.y);
    const dist = Math.hypot(nx - ox, ny - oy);
    if (dist > tol) {
      const dx = nx - ox;
      const dy = ny - oy;
      reasons.push(
        "引脚 " + pinNum + " 偏移 " + dist.toFixed(3) + "mm (Δ" +
        (dx >= 0 ? "+" : "") + dx.toFixed(2) + ", " + dy.toFixed(2) + ")"
      );
    }
    const orot = pinRotationDeg(op);
    const nrot = pinRotationDeg(np);
    let drot = ((nrot - orot) % 360 + 360) % 360;
    if (drot > 180) drot -= 360;
    if (Math.abs(drot) > 0.2) {
      reasons.push("引脚 " + pinNum + " 旋转 " + fmtAngle(orot) + "°→" + fmtAngle(nrot) + "°");
    }
    const ops = String(op.ps || "").trim();
    const nps = String(np.ps || "").trim();
    if (ops.toLowerCase() !== nps.toLowerCase()) {
      reasons.push("引脚 " + pinNum + " 焊盘 " + (ops || "?") + "→" + (nps || "?"));
    }
    const oth = !!op.th;
    const nth = !!np.th;
    if (oth !== nth) {
      reasons.push("引脚 " + pinNum + " 类型 " + (oth ? "TH" : "SMD") + "→" + (nth ? "TH" : "SMD"));
    }
  }

  const ob = detailBBox(oldDetail, oldItem);
  const nb = detailBBox(newDetail, newItem);
  const ow = Math.max(0, ob[2] - ob[0]);
  const oh = Math.max(0, ob[3] - ob[1]);
  const nw = Math.max(0, nb[2] - nb[0]);
  const nh = Math.max(0, nb[3] - nb[1]);
  if (Math.abs(ow - nw) > tol || Math.abs(oh - nh) > tol) {
    reasons.push("外形 " + fmt2(ow) + "×" + fmt2(oh) + " → " + fmt2(nw) + "×" + fmt2(nh) + " mm");
  }
  if (Math.abs(ob[0] - nb[0]) > tol || Math.abs(ob[1] - nb[1]) > tol) {
    const dx = nb[0] - ob[0];
    const dy = nb[1] - ob[1];
    reasons.push("外框原点偏移 (Δ" + (dx >= 0 ? "+" : "") + dx.toFixed(3) + ", " + dy.toFixed(3) + ")mm");
  }

  const ohMax = heightOf(oldDetail, "heightMax");
  const nhMax = heightOf(newDetail, "heightMax");
  if (ohMax && nhMax && ohMax !== nhMax) reasons.push("最大高度 " + ohMax + "→" + nhMax);
  const ohMin = heightOf(oldDetail, "heightMin");
  const nhMin = heightOf(newDetail, "heightMin");
  if (ohMin && nhMin && ohMin !== nhMin) reasons.push("最小高度 " + ohMin + "→" + nhMin);

  const ost = String((oldDetail && oldDetail.symbolType) || "").trim();
  const nst = String((newDetail && newDetail.symbolType) || "").trim();
  if (ost && nst && ost.toLowerCase() !== nst.toLowerCase()) {
    reasons.push("符号类型 " + ost + "→" + nst);
  }

  if (graphicsDigest(oldDetail) !== graphicsDigest(newDetail)) {
    const og = graphicsItems(oldDetail);
    const ng = graphicsItems(newDetail);
    if (og.paths.length !== ng.paths.length || og.shapes.length !== ng.shapes.length || og.texts.length !== ng.texts.length) {
      reasons.push(
        "图形数量：路径 " + og.paths.length + "→" + ng.paths.length +
        " / 形状 " + og.shapes.length + "→" + ng.shapes.length +
        " / 文字 " + og.texts.length + "→" + ng.texts.length
      );
    } else {
      reasons.push("丝印/装配图形或文字存在差异");
    }
  }
  if (padGeomsDigest(oldDetail) !== padGeomsDigest(newDetail)) {
    reasons.push("焊盘几何存在差异");
  }

  if (reasons.length > 20) {
    const extra = reasons.length - 20;
    reasons.length = 20;
    reasons.push("另有 " + extra + " 项差异");
  }
  return reasons;
}

function isReady(entry) {
  if (!entry || !entry.detail) return false;
  const item = entry.item || {};
  return item.indexed !== false && !item.loadError;
}

export function compareLibraries(oldSnap, newSnap, tolMm) {
  const tol = Math.min(1, Math.max(0.0001, num(tolMm) || DEFAULT_TOL_MM));
  const oldMap = indexSnapshot(oldSnap);
  const newMap = indexSnapshot(newSnap);
  const keys = Array.from(new Set([...oldMap.keys(), ...newMap.keys()])).sort();

  const items = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  let same = 0;
  let unindexed = 0;

  for (const key of keys) {
    const o = oldMap.get(key) || null;
    const n = newMap.get(key) || null;
    const name = (o && o.name) || (n && n.name) || key;
    let status;
    let reasons = [];
    if (!o && n) {
      status = "added";
      reasons = ["新库新增封装"];
    } else if (o && !n) {
      status = "removed";
      reasons = ["新库已删除该封装"];
    } else if (o && n) {
      if (!isReady(o) || !isReady(n)) {
        status = "unindexed";
        reasons = ["尚未索引或缓存缺失"];
        if (!isReady(o)) {
          if (o.item && o.item.loadError) reasons.push("旧库：" + o.item.loadError);
          else reasons.push("旧库：缺少几何数据");
        }
        if (!isReady(n)) {
          if (n.item && n.item.loadError) reasons.push("新库：" + n.item.loadError);
          else reasons.push("新库：缺少几何数据");
        }
      } else {
        const r = compareDetailValues(o.detail, n.detail, o.item, n.item, tol);
        if (r.length === 0) {
          status = "same";
        } else {
          status = "modified";
          reasons = r;
        }
      }
    } else {
      continue;
    }
    if (status === "added") added++;
    else if (status === "removed") removed++;
    else if (status === "modified") modified++;
    else if (status === "same") same++;
    else unindexed++;

    const oi = o ? o.item : null;
    const ni = n ? n.item : null;
    items.push({
      name,
      nameKey: key,
      status,
      reasons,
      oldItem: oi,
      newItem: ni,
      oldDetail: o ? o.detail : null,
      newDetail: n ? n.detail : null,
      oldPinCount: num(oi && oi.pinCount),
      newPinCount: num(ni && ni.pinCount),
      oldWidthMm: num(oi && oi.widthMm),
      oldHeightMm: num(oi && oi.heightMm),
      newWidthMm: num(ni && ni.widthMm),
      newHeightMm: num(ni && ni.heightMm)
    });
  }

  return {
    items,
    totalOld: oldMap.size,
    totalNew: newMap.size,
    added,
    removed,
    modified,
    same,
    unindexed,
    tolMm: tol
  };
}

// Pin-level diff used by the compare canvas highlight and inspector pin list.
// kind is normalized to onlyOld / onlyNew / changed / same; subKind keeps detail.
export function computePinDiff(oldDetail, newDetail, tolMm, oldItem, newItem) {
  const tol = Math.max(0.0001, num(tolMm) || DEFAULT_TOL_MM);
  const oldPins = pinMap(oldDetail);
  const newPins = pinMap(newDetail);
  const entries = [];
  const map = new Map();
  const onlyPinIdxA = [];
  const changedPinIdxA = [];
  const samePinIdxA = [];
  const onlyPinIdxB = [];
  const changedPinIdxB = [];
  const samePinIdxB = [];

  for (const [pinNum, op] of oldPins) {
    const np = newPins.get(pinNum);
    if (!np) {
      const idx = entries.length;
      const e = { num: pinNum, kind: "onlyOld", subKind: "removed", side: "old", oldPin: op, newPin: null };
      entries.push(e);
      map.set(pinNum, e);
      onlyPinIdxA.push(idx);
      continue;
    }
    const dist = Math.hypot(num(np.x) - num(op.x), num(np.y) - num(op.y));
    let drot = ((pinRotationDeg(np) - pinRotationDeg(op)) % 360 + 360) % 360;
    if (drot > 180) drot -= 360;
    const padChanged = String(op.ps || "").trim().toLowerCase() !== String(np.ps || "").trim().toLowerCase();
    const typeChanged = !!op.th !== !!np.th;
    let subKind = "same";
    if (dist > tol) subKind = "moved";
    else if (Math.abs(drot) > 0.2) subKind = "rotated";
    else if (padChanged) subKind = "pad";
    else if (typeChanged) subKind = "type";
    const kind = subKind === "same" ? "same" : "changed";
    const idx = entries.length;
    const e = { num: pinNum, kind, subKind, side: "both", oldPin: op, newPin: np, dist };
    entries.push(e);
    map.set(pinNum, e);
    if (kind === "same") {
      samePinIdxA.push(idx);
      samePinIdxB.push(idx);
    } else {
      changedPinIdxA.push(idx);
      changedPinIdxB.push(idx);
    }
  }
  for (const [pinNum, np] of newPins) {
    if (!oldPins.has(pinNum)) {
      const idx = entries.length;
      const e = { num: pinNum, kind: "onlyNew", subKind: "added", side: "new", oldPin: null, newPin: np };
      entries.push(e);
      map.set(pinNum, e);
      onlyPinIdxB.push(idx);
    }
  }

  const oldBb = detailBBox(oldDetail, oldItem);
  const newBb = detailBBox(newDetail, newItem);
  const deltaWMm = Math.max(0, newBb[2] - newBb[0]) - Math.max(0, oldBb[2] - oldBb[0]);
  const deltaHMm = Math.max(0, newBb[3] - newBb[1]) - Math.max(0, oldBb[3] - oldBb[1]);

  return {
    entries,
    map,
    deltaWMm,
    deltaHMm,
    onlyPinIdxA,
    changedPinIdxA,
    samePinIdxA,
    onlyPinIdxB,
    changedPinIdxB,
    samePinIdxB
  };
}
