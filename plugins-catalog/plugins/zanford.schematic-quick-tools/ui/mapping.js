const text = (s) => s.trim().toUpperCase();
const prefix = (ref) => ref.match(/^[A-Z_]+/)?.[0] || "";
const valid = /^[A-Z_]+\d+$/;
// Compare the nominal value in SI units without dropping voltage, tolerance,
// or other suffixes. Part numbers and unknown units stay literal.
export function normalizedValue(ref, raw) {
  const [main, ...suffix] = raw
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, "")
    .replace(/[µμ]/g, "u")
    .split("/");
  const kind = prefix(text(ref));
  let v = main;
  if (kind === "R") {
    v = v.replace(/(?:Ω|ohms?)$/i, "").replace(/^(\d+)([RkKM])(\d+)$/, "$1.$3$2");
  }
  const scales = {
    "": 0,
    R: 0,
    r: 0,
    k: 3,
    K: 3,
    M: 6,
    m: -3,
    u: -6,
    U: -6,
    n: -9,
    N: -9,
    p: -12,
    P: -12
  };
  const match = /^(\d*\.?\d+)([RrkKMmuUnNpP]?)([FfHh]?)$/.exec(v);
  if (
    match &&
    ((kind === "R" && !match[3]) ||
      (kind === "C" && match[3].toUpperCase() === "F") ||
      (kind === "L" && match[3].toUpperCase() === "H"))
  ) {
    return [
      kind,
      Number(match[1] + "e" + scales[match[2]]).toPrecision(12),
      ...suffix.map(text)
    ].join("/");
  }
  return text(raw.normalize("NFKC"));
}
export function valueReview(ref, a, b) {
  if (!a.trim() || !b.trim()) return "Value 未提供";
  if (normalizedValue(ref, a) === normalizedValue(ref, b)) return "";
  const strip = (s) => s.replace(/\/(?:NC|DNP|DNI)$/i, "");
  if (normalizedValue(ref, strip(a)) === normalizedValue(ref, strip(b))) return "装配标记不同";
  return "Value 不一致";
}
const signature = (pkg, pins) =>
  JSON.stringify([
    text(pkg),
    pins.map(([n, net]) => [text(n), text(net)]).sort((a, b) => a[0].localeCompare(b[0]))
  ]);
function unique(items, key, label) {
  const map = new Map();
  for (const item of items) {
    const k = key(item);
    if (!k || map.has(k)) throw new Error(label + "重复或为空，无法建立唯一对应关系 " + k);
    map.set(k, item);
  }
  return map;
}
export function parseRenameLog(input) {
  const map = new Map();
  for (const raw of input.split(/\r?\n/)) {
    const line = text(raw.split(";")[0]);
    if (!line) continue;
    const m =
      /^OLD\s+(\S+)\s+NEW\s+(\S+)$/.exec(line) ??
      /^CHANGEREF\s+(\S+)\s+(\S+)$/.exec(line) ??
      /^([A-Z_]+\d+)[,\s]+([A-Z_]+\d+)$/.exec(line);
    if (!m) {
      if (/^(OLD|CHANGEREF|PINSWAP|GATESWAP)\b/.test(line)) throw new Error("不支持的记录 " + line);
      continue;
    }
    if (map.has(m[1]) || !valid.test(m[1]) || !valid.test(m[2]))
      throw new Error("重复或无效记录 " + line);
    map.set(m[1], m[2]);
  }
  if (!map.size) throw new Error("未找到 OLD … NEW …、CHANGEREF 或旧位号和新位号两列记录");
  unique([...map.values()], (v) => v, "日志目标位号");
  return map;
}
function indexPair(sch, pcb) {
  if (!sch.path || !pcb.board || !pcb.parts.length || sch.sheets.some((s) => s.incomplete)) {
    throw new Error("工程或引脚数据不完整");
  }
  const cap = sch.sheets.flatMap((s) =>
    s.parts.map((p) => ({
      ref: text(p.ref),
      value: p.value ?? "",
      materialKey: JSON.stringify([p.material ?? {}, p.extraText ?? ""]),
      partName: p.partName ?? "",
      page: s.rawPageName,
      key: p.occId ? "occ:" + p.occId : "",
      uncertain:
        !p.footprint ||
        p.pins.some(
          (pin) =>
            !pin.number || (pin.state === "connected" && !pin.net) || pin.state === "implicit"
        ),
      sig: signature(
        p.footprint,
        p.pins.map((pin) => [pin.number, pin.net])
      ),
      hasNet: p.pins.some((pin) => pin.net)
    }))
  );
  const parts = pcb.parts.map((p) => ({
    ...p,
    ref: text(p.ref),
    sig: signature(p.footprint, p.pins)
  }));
  if (!cap.length || cap.length !== parts.length)
    throw new Error("器件总数不一致，请先核对网表与装配版本");
  const byOld = unique(cap, (p) => p.ref, "原理图位号");
  const byNew = unique(parts, (p) => p.ref, "板端位号");
  const byId = unique(
    parts.filter((p) => p.uid),
    (p) => p.uid,
    "板端 REUSE_ID"
  );
  unique(cap, (p) => p.key, "Capture 实例 ID");
  return { cap, parts, byOld, byNew, byId };
}
export function makeBaseline(sch, pcb) {
  const { cap, byNew } = indexPair(sch, pcb);
  const links = cap.map((c) => {
    const p = byNew.get(c.ref);
    if (!p?.uid || c.uncertain || c.sig !== p.sig)
      throw new Error(c.ref + " 位号、封装或引脚网络不一致，不能创建基准");
    return { ref: c.ref, key: c.key, uid: p.uid, signature: c.sig };
  });
  return { path: sch.path, board: pcb.board, created: new Date().toISOString(), links };
}
export function planChanges(sch, pcb, mode, base, log = "", choices = {}) {
  const { cap, parts, byOld, byNew, byId } = indexPair(sch, pcb);
  const logged = mode === "log" ? parseRenameLog(log) : new Map();
  for (const [old, next] of logged) {
    if (!byOld.has(old) || !byNew.has(next))
      throw new Error("日志与当前工程不匹配 " + old + " → " + next);
  }
  if (
    mode === "baseline" &&
    (!base ||
      base.path !== sch.path ||
      base.board !== pcb.board ||
      base.links.length !== cap.length)
  ) {
    throw new Error("缺少同一 DSN 和 BRD 的基准，请选择改号记录或无快照分析");
  }
  const links = unique(mode === "baseline" ? base.links : [], (l) => l.key, "基准实例");
  const netKey = (ref, sig) => prefix(ref) + "|" + JSON.stringify(JSON.parse(sig)[1]);
  const groups = new Map();
  const capCounts = new Map();
  for (const p of parts) {
    const k = netKey(p.ref, p.sig);
    const group = groups.get(k) ?? [];
    group.push(p);
    groups.set(k, group);
  }
  for (const c of cap) {
    const k = prefix(c.ref) + "|" + c.sig;
    capCounts.set(k, 1 + (capCounts.get(k) ?? 0));
    const vk = k + "|" + normalizedValue(c.ref, c.value);
    capCounts.set(vk, 1 + (capCounts.get(vk) ?? 0));
  }
  const rows = cap.map((c) => {
    const link = links.get(c.key);
    let p = byNew.get(logged.get(c.ref) ?? c.ref);
    let conflict = "";
    let candidates = [];
    let source = "原位号";
    if (mode === "baseline") {
      source = "REUSE_ID";
      p = link && byId.get(link.uid);
      if (!link || !p || link.ref !== c.ref || link.signature !== c.sig) conflict = "基准已失效";
    } else if (mode === "infer") {
      source = "前缀 + 逐脚网络";
      const matches = groups.get(netKey(c.ref, c.sig)) ?? [];
      const compatible = matches.filter((b) => b.sig === c.sig);
      const exact = compatible.filter((b) => !valueReview(c.ref, c.value, b.value ?? ""));
      candidates = matches
        .map((b) => b.ref)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const chosen = choices[c.key];
      if (chosen && candidates.includes(chosen)) {
        p = byNew.get(chosen);
        source = "手动核对";
      } else if (!matches.length) {
        conflict = "没有同前缀同网络的候选";
      } else if (!compatible.length) {
        p = matches[0];
        conflict = "封装不一致";
      } else if (
        c.hasNet &&
        exact.length === 1 &&
        capCounts.get(prefix(c.ref) + "|" + c.sig + "|" + normalizedValue(c.ref, c.value)) === 1
      ) {
        p = exact[0];
        source = "前缀 + 网络 + 封装 + Value";
      } else if (
        !c.hasNet ||
        compatible.length !== 1 ||
        capCounts.get(prefix(c.ref) + "|" + c.sig) !== 1
      ) {
        p = undefined;
        conflict = "需要手动核对";
      } else p = compatible[0];
    } else if (logged.has(c.ref)) source = "改号记录";
    const next = p?.ref ?? "";
    const review = p
      ? valueReview(c.ref, c.value, p.value ?? "") ||
        (p.partName && c.partName && text(p.partName) !== text(c.partName) ? "器件类型不同" : "")
      : "";
    if (p && (!p.footprint || !JSON.parse(c.sig)[0] || text(p.footprint) !== JSON.parse(c.sig)[0]))
      conflict = "封装不一致";
    if (!conflict && (!p || c.uncertain || c.sig !== p.sig)) conflict = "引脚网络不符或未读全";
    if (
      !conflict &&
      (!valid.test(next) ||
        !valid.test(c.ref) ||
        next.replace(/\d+$/, "") !== c.ref.replace(/\d+$/, ""))
    )
      conflict = "位号格式或前缀不兼容";
    return {
      refdes: c.ref,
      newRefdes: next,
      objectKey: c.key,
      value: c.value,
      materialKey: c.materialKey,
      boardValue: p?.value ?? "",
      partName: c.partName,
      boardName: p?.partName ?? "",
      review,
      source,
      conflict,
      candidates,
      signature: c.sig,
      footprint: JSON.parse(c.sig)[0],
      boardFootprint: p?.footprint ?? "",
      boardSignature: p?.sig ?? "",
      page: c.page,
      uid: p?.uid ?? ""
    };
  });
  return rows.sort((a, b) => a.refdes.localeCompare(b.refdes, undefined, { numeric: true }));
}
export function selectedChanges(rows, selected) {
  const items = rows.filter((row) => selected.has(row.objectKey));
  const used = new Set();
  for (const row of rows) {
    const take = selected.has(row.objectKey);
    if (take && (row.conflict || !row.newRefdes || row.newRefdes === row.refdes))
      throw new Error("请重新核对 " + row.refdes);
    const final = take ? row.newRefdes : row.refdes;
    if (used.has(final))
      throw new Error("位号 " + final + " 被占用，请同时选中相关换号项或取消勾选");
    used.add(final);
  }
  if (items.length !== selected.size) throw new Error("实例已变更，请重新读取");
  return items;
}
export function planKey(rows) {
  return JSON.stringify([...rows].sort((a, b) => a.objectKey.localeCompare(b.objectKey)));
}
// A board location or a reference alone cannot prove interchangeability.
// Only offer a reciprocal draft for a complete, populated two-pin passive pair.
export function swapCandidates(sch, pcb, row) {
  const parts = sch.sheets.flatMap((s) => s.parts);
  const a = parts.find((p) => "occ:" + p.occId === row.objectKey);
  if (!a || !["C", "R", "L", "FB"].includes(prefix(row.refdes))) return [];
  const evidence = (p) => {
    if (p.pins.length !== 2 || p.pins.some((pin) => pin.state !== "connected" || !pin.net))
      return null;
    if (!p.value || !p.partName || !p.footprint || p.pins[0].net === p.pins[1].net) return null;
    if (
      /(?:^|[\s_/-])(?:NC|DNI|DNP|NM|NO[\s_-]*STUFF|UNPOP)(?:$|[\s_/-])/i.test(
        p.value + " " + p.extraText
      )
    )
      return null;
    const m = p.material;
    if (!m || (!m.mpn && !m.code)) return null;
    for (const f of [m.dnp, m.nc]) if (f && !/^(?:0|false|no|off)$/i.test(f.trim())) return null;
    return JSON.stringify(
      [m.code, m.maker, m.mpn, m.tolerance, m.rating, m.variant].map((v) => text(v ?? ""))
    );
  };
  const key = evidence(a);
  if (!key) return [];
  const validBoard = pcb.parts.filter(
    (b) =>
      row.candidates.includes(text(b.ref)) &&
      b.partName &&
      text(b.partName) === text(a.partName ?? "") &&
      signature(b.footprint, b.pins) === row.signature &&
      !valueReview(a.ref, a.value, b.value ?? "")
  );
  if (validBoard.length < 2 || !validBoard.some((p) => text(p.ref) === row.refdes)) return [];
  return validBoard.flatMap((b) => {
    const target = text(b.ref);
    if (target === row.refdes) return [];
    const other = parts.find((p) => text(p.ref) === target);
    if (
      !other ||
      key !== evidence(other) ||
      text(other.partName ?? "") !== text(a.partName ?? "") ||
      valueReview(other.ref, a.value, other.value) ||
      signature(
        other.footprint,
        other.pins.map((p) => [p.number, p.net])
      ) !== row.signature
    )
      return [];
    return [{ target, key: "occ:" + other.occId, code: a.material?.code, mpn: a.material?.mpn }];
  });
}
export function swapDraft(rows, choices, picked, row, target) {
  const other = rows.find((r) => r.refdes === target);
  if (
    !other ||
    other.objectKey === row.objectKey ||
    !other.candidates.includes(row.refdes) ||
    !row.candidates.includes(target)
  )
    throw new Error("候选已变化，请重新读取");
  const keys = [row.objectKey, other.objectKey];
  if (
    rows.some(
      (r) =>
        !keys.includes(r.objectKey) &&
        picked.has(r.objectKey) &&
        [target, row.refdes].includes(r.newRefdes)
    )
  )
    throw new Error("目标已在其他勾选项中使用");
  return {
    choices: { ...choices, [row.objectKey]: target, [other.objectKey]: row.refdes },
    picked: new Set([...picked, ...keys])
  };
}
