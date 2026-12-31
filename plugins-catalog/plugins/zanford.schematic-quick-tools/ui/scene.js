import { drawingPalette } from "./colors.js";

export function bounds(points, pad = 10) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const pair of points) {
    if (!pair || !Number.isFinite(pair[0]) || !Number.isFinite(pair[1])) continue;
    const [x, y] = pair;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return Number.isFinite(left)
    ? { x: left - pad, y: top - pad, w: right - left + 2 * pad, h: bottom - top + 2 * pad }
    : { x: 0, y: 0, w: 600, h: 415 };
}
export function partBounds(p, margin = 5) {
  return bounds([p.origin, ...p.pins.map((pin) => pin.pos)], margin);
}
export function sheetScene(sheet, options = {}) {
  const preset = options.preset || "capture",
    palette = drawingPalette(preset, options.native);
  const shapes = [],
    anchors = [],
    blocks = [],
    aliases = [],
    connectors = [];
  const line = (points, color, width = 0.9) => {
    if (points.length > 1) shapes.push({ kind: "line", points, color, width });
  };
  const rect = (x, y, w, h, color, fill = "none", width = 0.9) =>
    shapes.push({ kind: "rect", x, y, w, h, color, fill, width });
  const circle = (x, y, r, color, fill = color) =>
    shapes.push({ kind: "circle", x, y, r, color, fill });
  const text = (x, y, value, size, color, anchor = "start", max = 250) => {
    if (value == null || value === "") return;
    const label = String(value).replace(/[\r\n\t]/g, " ");
    const span = Math.min(
      max,
      Array.from(label).reduce((s, c) => s + (c.charCodeAt(0) < 128 ? 0.56 : 1), 0) * size
    );
    const left = anchor === "start" ? x : anchor === "end" ? x - span : x - span / 2;
    anchors.push([left, y - size], [left + span, y + 1]);
    shapes.push({ kind: "text", x: left, y, value: label, size, color, max });
  };
  const endPoints = new Map();
  const seen = new Set();
  for (const points of sheet.wires || []) {
    if (!points.length) continue;
    anchors.push(...points);
    line(points, palette.wire, 0.82);
    for (const pos of [points[0], points.at(-1)]) {
      const key = pos.join(",");
      const n = (endPoints.get(key) || 0) + 1;
      endPoints.set(key, n);
      if (n === 3) circle(...pos, 1.7, palette.node);
    }
  }
  for (const part of sheet.parts) {
    const hot = part.pins.filter((k) => k.pos);
    if (!part.origin && !hot.length) continue;
    anchors.push(part.origin, ...hot.map((k) => k.pos));
    const a = hot[0]?.pos,
      b = hot[1]?.pos;
    const ref = part.ref || part.refdes || "?",
      kind = ref.toUpperCase().match(/^[A-Z]+/)?.[0];
    const full = partBounds(part, 4);
    const start = shapes.length;
    if (
      hot.length === 2 &&
      ["R", "C", "L", "D", "FB", "F"].includes(kind) &&
      Math.hypot(a[0] - b[0], a[1] - b[1]) > 5
    ) {
      const length = Math.hypot(a[0] - b[0], a[1] - b[1]);
      const dx = (b[0] - a[0]) / length,
        dy = (b[1] - a[1]) / length;
      const cx = (a[0] + b[0]) / 2,
        cy = (a[1] + b[1]) / 2;
      const point = (u, v) => [cx + dx * u - dy * v, cy + dy * u + dx * v];
      const w = Math.min(length * 0.32, 14),
        h = Math.min(length * 0.18, 4.6);
      const leads = kind === "C" ? 1.8 : w;
      line([a, point(-leads, 0)], palette.pin);
      line([point(leads, 0), b], palette.pin);
      if (kind === "C") {
        for (const side of [-1, 1])
          line([point(side * leads, -h), point(side * leads, h)], palette.part, 1.5);
      } else if (kind === "R" && preset === "capture") {
        line(
          Array.from({ length: 9 }, (_, i) =>
            point(-w + (i * w) / 4, i === 0 || i === 8 ? 0 : (i % 2 ? 1 : -1) * h)
          ),
          palette.part
        );
      } else if (kind === "L") {
        line(
          Array.from({ length: 49 }, (_, i) =>
            point(-w + (i * w) / 24, -h * Math.abs(Math.sin((i * Math.PI) / 12)))
          ),
          palette.part
        );
      } else if (kind === "D") {
        line([point(-w, -h), point(w, 0), point(-w, h), point(-w, -h)], palette.part);
        line([point(w, -h), point(w, h)], palette.part);
      } else {
        line([point(-w, -h), point(w, -h), point(w, h), point(-w, h), point(-w, -h)], palette.part);
        if (kind === "FB") line([point(-w + 2, 0), point(w - 2, 0)], palette.part);
      }
      const vertical = Math.abs(dy) > 0.8;
      text(
        vertical ? cx + 8 : cx,
        vertical ? cy - 1 : cy - h - 2,
        ref,
        7.8,
        palette.reference,
        vertical ? "start" : "middle",
        48
      );
      text(
        vertical ? cx + 8 : cx,
        vertical ? cy + 7 : cy + h + 8,
        part.value,
        6.3,
        palette.value,
        vertical ? "start" : "middle",
        vertical ? 58 : 91
      );
    } else if (hot.length === 1) {
      circle(...a, 2.9, palette.part);
      text(a[0] + 6, a[1] + 2, ref, 7, palette.reference);
    } else {
      const r = bounds(hot.length ? hot.map((k) => k.pos) : [part.origin], 0);
      const body =
        r.w >= 18 && r.h >= 14 ? { x: r.x + 7, y: r.y + 6, w: r.w - 14, h: r.h - 12 } : full;
      rect(body.x, body.y, body.w, body.h, palette.part, palette.chip);
      text(body.x, body.y - 4, ref, 8, palette.reference);
      text(
        body.x,
        body.y + body.h + 10,
        part.value,
        6.8,
        palette.value,
        "start",
        Math.max(52, body.w)
      );
      for (const pin of hot) {
        const [x, y] = pin.pos;
        const horizontal = x <= body.x || x >= body.x + body.w;
        const left = x < body.x + body.w / 2,
          sign = left ? 1 : -1;
        const xx = Math.max(body.x, Math.min(body.x + body.w, x)),
          yy = Math.max(body.y, Math.min(body.y + body.h, y));
        line(
          [
            [x, y],
            [xx, yy]
          ],
          palette.pin
        );
        if (horizontal) {
          text(
            xx + sign * 3,
            yy + 2,
            pin.name || pin.number,
            5.8,
            palette.signal,
            left ? "start" : "end",
            Math.max(11, body.w * 0.42)
          );
          if (pin.name) text(x, y - 1.8, pin.number, 4.6, palette.pinNumber, "middle", 11);
        } else text(x, yy + (y <= yy ? 6 : -2), pin.number, 4.5, palette.signal, "middle", 9);
      }
    }
    for (const pin of hot) {
      const [x, y] = pin.pos;
      if (pin.state === "open") rect(x - 3, y - 3, 6, 6, palette.open, "none", 1.3);
      if (pin.state === "nc") {
        line(
          [
            [x - 2, y - 2],
            [x + 2, y + 2]
          ],
          palette.nc
        );
        line(
          [
            [x - 2, y + 2],
            [x + 2, y - 2]
          ],
          palette.nc
        );
      }
      if (pin.net && !seen.has(pin.net) && !/^N\d+$/i.test(pin.net) && pin.state === "connected") {
        seen.add(pin.net);
        const left = x <= full.x + full.w / 2;
        const tx = x + (left ? -4 : 4);
        text(tx, y - 3, pin.net, 5.5, palette.alias, left ? "end" : "start", 76);
      }
    }
    for (let i = start; i < shapes.length; i++) shapes[i].key = part.key;
  }
  for (const raw of sheet.blocks || []) {
    const pins = (raw.pins || [])
      .filter((p) => p.pos)
      .map((p) => ({ name: p.name || p.number || "", x: p.pos[0], y: p.pos[1] }));
    if (!pins.length) continue;
    const area = bounds(
      pins.map((p) => [p.x, p.y]),
      7
    );
    anchors.push([area.x, area.y], [area.x + area.w, area.y + area.h]);
    rect(area.x, area.y, area.w, area.h, palette.block, "none");
    text(area.x, area.y - 4, raw.label, 8, palette.blockName);
    for (const p of pins) text(p.x + 3, p.y - 2, p.name, 5.5, palette.portText, "start", 82);
    blocks.push({
      refdes: raw.label,
      schematic: raw.schematic || "",
      pins,
      bbox: [area.x, area.y, area.x + area.w, area.y + area.h]
    });
  }
  const view = bounds(anchors, 25);
  const grid = [];
  if (options.grid !== false) {
    const ad = preset === "ad",
      step = ad ? 10 : 20;
    const tone = palette.grid.startsWith("#") ? palette.grid.slice(0, 7) : "#e6eef9";
    for (
      let x = Math.ceil(view.x / step) * step, n = 0;
      x < view.x + view.w && n < 500;
      x += step, n++
    )
      grid.push({
        kind: "line",
        points: [
          [x, view.y],
          [x, view.y + view.h]
        ],
        color: tone,
        width: x % 100 === 0 ? 0.35 : 0.14
      });
    for (
      let y = Math.ceil(view.y / step) * step, n = 0;
      y < view.y + view.h && n < 500;
      y += step, n++
    )
      grid.push({
        kind: "line",
        points: [
          [view.x, y],
          [view.x + view.w, y]
        ],
        color: tone,
        width: y % 100 === 0 ? 0.35 : 0.14
      });
  }
  const frame = [
    { kind: "rect", ...view, color: palette.border, fill: palette.paper, width: 0.8 },
    ...grid,
    {
      kind: "rect",
      x: view.x + 8,
      y: view.y + 8,
      w: view.w - 16,
      h: view.h - 16,
      color: palette.border,
      fill: "none",
      width: 0.55
    }
  ];
  if (!anchors.length) text(view.x + 18, view.y + 32, "无可映射的器件或连线", 9, palette.text);
  return { view, shapes: [...frame, ...shapes], blocks, aliases, connectors, palette };
}
