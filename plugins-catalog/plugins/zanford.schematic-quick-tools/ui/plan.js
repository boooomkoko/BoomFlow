import { sheetScene, partBounds } from "./scene.js";
export const W = 1600,
  H = 1131,
  ROW_Y = 161,
  ROW_H = 32,
  ROWS = 28;
export const paperSizes = { A4: [297, 210], A3: [420, 297], A2: [594, 420] };
const natural = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const norm = (v) => v.trim().toUpperCase();
const number = (n) => String(n).padStart(2, "0");
const box = (x, y, w, h) => ({ x, y, w, h });
const pinBox = ([x, y], pad) => box(x - pad, y - pad, pad * 2, pad * 2);
const zoom = (rect, margin) => {
  const x = Math.max(0, rect.x - margin),
    y = Math.max(0, rect.y - margin);
  return box(
    x,
    y,
    Math.min(W - x, rect.x + rect.w + margin - x),
    Math.min(H - y, rect.y + rect.h + margin - y)
  );
};
function drawing(sheet, page) {
  const v = page.view;
  const s = Math.min((W - 22) / v.w, (H - 65) / v.h);
  return { sheet, page, s, x: (W - v.w * s) / 2 - v.x * s, y: 24 + (H - v.h * s) / 2 - v.y * s };
}
function project(scene, rect) {
  const { x, y, s } = scene;
  return box(x + rect.x * s, y + rect.y * s, rect.w * s, rect.h * s);
}
function link(page, rect, to, label) {
  const x = Math.max(0, rect.x),
    y = Math.max(0, rect.y);
  const w = Math.min(W, rect.x + rect.w) - x,
    h = Math.min(H, rect.y + rect.h) - y;
  if (w > 0 && h > 0) page.links.push({ rect: box(x, y, w, h), to, label });
}
function cells(labels, widths) {
  return labels.map((text, i) => ({ text, w: widths[i] }));
}
function addIndex(pages, title, subtitle, columns, rows) {
  const destinations = [];
  for (let i = 0; i < rows.length; i += ROWS) {
    const page = {
      title: title + "  " + number(1 + i / ROWS) + " / " + number(Math.ceil(rows.length / ROWS)),
      subtitle,
      actions: [],
      links: [],
      table: { columns, rows: rows.slice(i, i + ROWS), offset: i }
    };
    const pageNumber = pages.length;
    pages.push(page);
    page.table.rows.forEach((r, j) => {
      let x = 42;
      const y = ROW_Y + j * ROW_H;
      for (const cell of r.cells) {
        if (cell.text) link(page, box(x, y, cell.w, ROW_H), cell.to ?? r.to, r.label);
        x += cell.w;
      }
      destinations.push({
        page: pageNumber,
        box: box(25, Math.max(45, y - 120), W - 50, Math.min(300, H - y + 120))
      });
    });
  }
  return destinations;
}
export function buildPdfPlan(doc, data, options) {
  const sheets = options.page === undefined ? data.sheets : [data.sheets[options.page]];
  if (!sheets.length || sheets.some((s) => !s)) throw Error("没有可导出的图页。");
  const title = (doc.designName || data.path)
    .split(/[\\/]/)
    .pop()
    .replace(/\.dsn$/i, "");
  const pages = sheets.map((sheet) => {
    if (sheet.incomplete || sheet.parts.some((p) => !p.origin))
      throw Error("存在未读取的引脚或器件，请重新扫描后导出。");
    const page = sheetScene(sheet, options);
    return {
      title: sheet.rawPageName,
      subtitle: [sheet.schematicName, sheet.hierPath].filter(Boolean).join(" · "),
      links: [],
      actions: [],
      schematic: drawing(sheet, page)
    };
  });
  const drawings = pages.length;
  const places = [];
  const groups = new Map();
  const nets = new Map();
  const sourceLinks = [];
  const node = (name, pg, rect, label, pin) => {
    if (!name?.trim()) return;
    const key = norm(name);
    const existing = nets.get(key) ?? [];
    const to = { page: pg, box: zoom(rect, 88) };
    existing.push({ name, key, rect, to, label, pin });
    nets.set(key, existing);
  };
  for (let i = 0; i < drawings; i++) {
    const row = pages[i],
      scene = row.schematic,
      { sheet, page } = scene;
    const group =
      sheet.schematicName + (sheet.hierPath?.startsWith("/") ? " · " + sheet.hierPath : "");
    const items = groups.get(group) ?? [];
    items.push({ title: number(i + 1) + "  " + row.title, to: { page: i } });
    groups.set(group, items);
    for (const p of sheet.parts) {
      const rect = project(scene, partBounds(p, 3));
      const label = [p.ref, p.value, p.footprint, p.partName].filter(Boolean).join(" · ");
      places.push({
        ref: p.ref,
        part: p,
        sheet: sheet.rawPageName,
        rect,
        label,
        to: { page: i, box: zoom(rect, 70) }
      });
      for (const pin of p.pins) {
        if (pin.state === "nc" || pin.state === "open") continue;
        node(pin.net, i, project(scene, pinBox(pin.pos, 3.3)), p.ref + "." + pin.number, true);
      }
    }
    for (const c of page.connectors) {
      const [x, y, x2, y2] = c.bbox;
      const rect = project(scene, box(x, y, Math.max(6, x2 - x), Math.max(6, y2 - y)));
      node(c.net || c.name, i, rect, c.name, false);
    }
    for (const a of page.aliases) {
      const length = Math.max(10, a.text.length * a.fontSize * 0.56);
      const rect =
        a.rotation % 2
          ? box(a.x, a.y, a.fontSize, length)
          : box(a.x, a.y - 6, length, a.fontSize + 2);
      node(a.text, i, project(scene, rect), a.text, false);
    }
    for (const b of page.blocks) {
      const candidates = sheets
        .map((s, index) => ({ s, index }))
        .filter(
          ({ s, index }) =>
            index !== i &&
            (norm(s.schematicName) === norm(b.schematic) ||
              norm(s.hierPath || "").endsWith("/" + norm(b.refdes)))
        );
      const exact = candidates.filter(({ s }) =>
        norm(s.hierPath || "").endsWith("/" + norm(b.refdes))
      );
      const choices = exact.length ? exact : candidates;
      if (!choices.length || new Set(choices.map((c) => c.s.hierPath)).size > 1) continue;
      const child = choices[0].index;
      const [x, y, r, t] = b.bbox;
      const rect = project(scene, box(x, y, r - x, t - y));
      for (const dest of choices) sourceLinks.push({ parent: i, child: dest.index });
      for (const pin of b.pins) {
        const ports = choices.flatMap((dest) => {
          const target = pages[dest.index].schematic;
          return target.page.connectors
            .filter((c) => c.kind === "port" && norm(c.name) === norm(pin.name))
            .map((c) => ({ target, index: dest.index, c }));
        });
        if (ports.length !== 1) continue;
        const port = ports[0],
          a = project(scene, pinBox([pin.x, pin.y], 5));
        const childPin = project(port.target, pinBox([port.c.locX, port.c.locY], 9));
        link(
          row,
          a,
          { page: port.index, box: zoom(childPin, 98) },
          pin.name + " · " + port.target.sheet.rawPageName
        );
        link(
          pages[port.index],
          childPin,
          { page: i, box: zoom(a, 98) },
          pin.name + " · 返回 " + row.title
        );
      }
      link(row, rect, { page: child }, "进入 " + b.refdes + " · " + pages[child].title);
    }
  }
  places.sort((a, b) => natural.compare(a.ref, b.ref) || a.to.page - b.to.page);
  const entries = [...nets.values()].sort((a, b) => natural.compare(a[0].name, b[0].name));
  const bookmarks = [
    {
      title: "图页 · " + drawings,
      to: { page: 0 },
      children: [...groups.entries()].map(([name, items]) => ({
        title: name,
        to: items[0].to,
        children: items
      }))
    }
  ];
  if (places.length)
    bookmarks.push({
      title: "器件 · " + places.length,
      to: places[0].to,
      children: places.map((p) => ({
        title: p.ref + "  " + p.part.value + "  /  " + p.sheet,
        to: p.to
      }))
    });
  if (entries.length)
    bookmarks.push({
      title: "网络 · " + entries.length,
      to: entries[0][0].to,
      children: entries.map((list) => ({
        title: list[0].name,
        to: list[0].to,
        children: list.map((n) => ({ title: n.label + "  /  " + pages[n.to.page].title, to: n.to }))
      }))
    });
  let partsStart = -1,
    netsStart = -1;
  const netIndex = new Map();
  if (options.appendix && places.length) {
    partsStart = pages.length;
    const widths = [154, 334, 240, 350, 104, 334];
    const targets = addIndex(
      pages,
      "器件索引",
      "点击任意一行，回到对应原理图位置",
      cells(["位号", "Value", "PCB 封装", "器件类型", "引脚", "原理图页"], widths),
      places.map(({ part: p, label, sheet, to }) => ({
        label,
        to,
        cells: cells(
          [p.ref, p.value, p.footprint, p.partName || "—", String(p.pins.length), sheet],
          widths
        )
      }))
    );
    places.forEach((p, i) => link(pages[p.to.page], p.rect, targets[i], p.label));
    bookmarks.push({ title: "器件索引", to: { page: partsStart } });
  }
  if (options.appendix && entries.length) {
    netsStart = pages.length;
    const rows = [],
      first = new Map();
    for (const list of entries) {
      const { name, key } = list[0];
      const pins = list.filter((n) => n.pin);
      const targets = pins.length ? pins : list;
      first.set(key, rows.length);
      for (let i = 0; i < targets.length; i += 8) {
        const cells = [
          { text: name + (i ? " (续)" : ""), w: 356 },
          { text: String(pins.length), w: 88 }
        ];
        for (const n of targets.slice(i, i + 8))
          cells.push({ text: n.pin ? n.label : "图页 " + number(n.to.page + 1), w: 134, to: n.to });
        rows.push({ label: name, to: targets[i].to, cells });
      }
    }
    const index = addIndex(
      pages,
      "网络索引",
      "点击位号与引脚，跳到对应连接点",
      cells(["网络名称", "引脚", "端点与图页"], [356, 88, 1072]),
      rows
    );
    for (const [key, i] of first) netIndex.set(key, index[i]);
    bookmarks.push({ title: "网络索引", to: { page: netsStart } });
  }
  for (const list of entries) {
    list.forEach((n, index) => {
      const next = list[(index + 1) % list.length];
      const before = list.length > 1 ? [next] : [];
      const remote = list.find((p) => p.to.page !== n.to.page);
      const to = n.pin
        ? (netIndex.get(n.key) ?? remote?.to ?? before[0]?.to)
        : (remote?.to ?? netIndex.get(n.key) ?? before[0]?.to);
      if (to)
        link(pages[n.to.page], n.rect, to, n.name + " · " + n.label + " → " + pages[to.page].title);
    });
  }
  pages.forEach((p, i) => {
    const nav = (text, n) => p.actions.push({ text, to: { page: n } });
    const parent = sourceLinks.filter((s) => s.child === i);
    if (parent.length === 1) nav("返回上层", parent[0].parent);
    else if (i !== 0) nav("回到首页", 0);
    if (partsStart !== -1 && i !== partsStart) nav("器件索引", partsStart);
    if (netsStart !== -1 && i !== netsStart) nav("网络索引", netsStart);
    if (i > 0) nav("上一页", i - 1);
    if (i + 1 < pages.length) nav("下一页", i + 1);
    p.actions.forEach((a, index) =>
      link(p, box(W - 122 - (p.actions.length - index) * 100, 8, 96, 33), a.to, a.text)
    );
    // The smallest annotation wins at a pin touching the component body.
    p.links.sort((a, b) => b.rect.w * b.rect.h - a.rect.w * a.rect.h);
  });
  return {
    title,
    pages,
    bookmarks,
    drawings,
    components: places.length,
    nets: entries.length,
    options
  };
}
