import { bounds, partBounds, sheetScene } from "./scene.js";
function node(tag, attrs, txt) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(key, v);
  if (txt != null) el.textContent = txt;
  return el;
}
const vb = (r) => [r.x, r.y, r.w, r.h].join(" ");
function viewport(el, label, onPick) {
  const svg = node("svg", { "aria-label": label, tabindex: 0 });
  let whole, focus, camera, drag;
  el.replaceChildren(svg);
  const set = (r) => {
    if (r) {
      svg.setAttribute("viewBox", vb(r));
      camera = r;
    }
  };
  function zoom(k, at) {
    if (!camera) return;
    const { x, y, w, h } = camera,
      [cx, cy] = at || [x + w / 2, y + h / 2];
    if (w * k < 3 || w * k > whole.w * 3.5) return;
    set({ x: cx + (x - cx) * k, y: cy + (y - cy) * k, w: k * w, h: k * h });
  }
  const fit = () => set(whole),
    close = () => set(focus || whole);
  svg.addEventListener(
    "wheel",
    (e) => {
      const m = svg.getScreenCTM();
      if (!camera || !m) return;
      e.preventDefault();
      const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
      zoom(Math.exp(Math.max(-0.48, Math.min(0.48, e.deltaY * 0.003))), [p.x, p.y]);
    },
    { passive: false }
  );
  svg.onpointerdown = (e) => {
    if (!camera || e.button > 1) return;
    svg.focus();
    svg.setPointerCapture(e.pointerId);
    drag = {
      key: e.target.closest("[data-id]")?.dataset.id,
      x: e.clientX,
      y: e.clientY,
      c: camera
    };
  };
  svg.onpointermove = (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y,
      k = svg.getScreenCTM()?.a;
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (drag.moved && k) set({ ...camera, x: drag.c.x - dx / k, y: drag.c.y - dy / k });
  };
  svg.onpointerup = () => {
    const d = drag;
    drag = null;
    if (d?.key && !d.moved) onPick(d.key);
  };
  svg.onpointercancel = () => (drag = null);
  svg.ondblclick = (e) => (e.target.closest("[data-id]") ? close() : fit());
  svg.onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "0") fit();
    else if (["+", "-", "="].includes(e.key)) zoom(e.key === "-" ? 1.25 : 0.8);
    else if (e.key === "Enter" && e.target.dataset.id) onPick(e.target.dataset.id);
    else return;
    e.preventDefault();
  };
  return {
    svg,
    zoom,
    fit,
    close,
    reset(all, area, near = false) {
      whole = all;
      focus = area;
      set(near && area ? area : all);
    }
  };
}
function ink(o) {
  const common = { stroke: o.color, "stroke-width": o.width || 0.85, fill: o.fill || "none" };
  if (o.kind === "line")
    return node("polyline", { ...common, points: o.points.map((a) => a.join(",")).join(" ") });
  if (o.kind === "rect")
    return node("rect", { ...common, x: o.x, y: o.y, width: o.w, height: o.h });
  if (o.kind === "circle") return node("circle", { ...common, cx: o.x, cy: o.y, r: o.r });
  return node(
    "text",
    {
      x: o.x,
      y: o.y,
      "font-size": o.size,
      "font-family": "Arial,Microsoft YaHei,sans-serif",
      fill: o.color,
      textLength: o.value.length * o.size * 0.6 > o.max ? o.max : undefined,
      lengthAdjust: "spacingAndGlyphs"
    },
    o.value
  );
}
export function viewer(el, onPick) {
  const v = viewport(el, "原理图器件与导线", onPick);
  return {
    ...v,
    show(sheet, selected, pin, options, near = false) {
      v.svg.replaceChildren();
      if (!sheet) return;
      const model = sheetScene(sheet, options),
        groups = new Map();
      el.style.background = options.preset === "pads" ? "#08121b" : "#e3e5e7";
      for (const a of model.shapes) {
        if (!a.key) {
          v.svg.append(ink(a));
          continue;
        }
        if (!groups.has(a.key)) {
          const g = node("g", { "data-id": a.key, tabindex: 0, role: "button" });
          groups.set(a.key, g);
          v.svg.append(g);
        }
        groups.get(a.key).append(ink(a));
      }
      let area;
      for (const p of sheet.parts) {
        const group = groups.get(p.key);
        if (!group) continue;
        group.setAttribute("aria-label", "定位 " + p.ref);
        group.prepend(node("title", {}, [p.ref, p.value, p.footprint].join(" · ")));
        const r = partBounds(p, 4);
        group.append(
          node("rect", { x: r.x, y: r.y, width: r.w, height: r.h, fill: "transparent" })
        );
        if (p.key === selected?.key) {
          area = partBounds(p, 48);
          group.append(
            node("rect", {
              x: r.x,
              y: r.y,
              width: r.w,
              height: r.h,
              stroke: model.palette.focus,
              fill: "#ffc54325",
              "stroke-width": 2,
              "vector-effect": "non-scaling-stroke"
            })
          );
          if (pin?.pos)
            group.append(
              node("circle", {
                cx: pin.pos[0],
                cy: pin.pos[1],
                r: 4,
                fill: "none",
                stroke: model.palette.open,
                "stroke-width": 2,
                "vector-effect": "non-scaling-stroke"
              })
            );
        }
      }
      v.reset(model.view, area, near);
    }
  };
}
export function boardViewer(el, onPick) {
  const v = viewport(el, "PCB 全板焊盘位置", onPick);
  const label = document.createElement("small");
  el.append(label);
  let board,
    active,
    bottom = false;
  function paint() {
    v.svg.replaceChildren();
    if (!board) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const pos = active?.place,
      items = board.parts.filter((p) => p.place);
    const corners = (p) => [
      [p.place.x, -p.place.y],
      ...(p.pads || []).flatMap(([, x, y, w, h]) => [
        [x - w / 2, -y - h / 2],
        [x + w / 2, -y + h / 2]
      ])
    ];
    const all = bounds(items.flatMap(corners), 0);
    const unit = String(board.units).toLowerCase().includes("mil") ? 28 : 0.7;
    const pad = Math.max(unit * 0.4, Math.max(all.w, all.h) * 0.055);
    const mirror = 2 * all.x + all.w;
    const side = bottom ? "BOTTOM" : "TOP";
    v.svg.dataset.mirrored = String(bottom);
    const world = node("g", {
      transform: bottom ? "translate(" + mirror + " 0) scale(-1 1)" : undefined
    });
    v.svg.append(world);
    let area;
    const layer = items
      .filter((p) => p.place.side === side)
      .sort((a, b) => Number(a === active) - Number(b === active));
    for (const p of layer) {
      const r = bounds(corners(p), unit * 0.1);
      const g = node("g", {
        "data-id": p.ref,
        tabindex: 0,
        role: "button",
        "aria-label": "板端 " + p.ref
      });
      g.append(node("title", {}, p.ref + " · " + (p.value || "") + " · " + p.footprint));
      g.append(
        node("rect", {
          x: r.x,
          y: r.y,
          width: r.w,
          height: r.h,
          stroke: active === p ? "#ff6079" : "#b6dfce",
          "stroke-width": active === p ? 2 : 0.55,
          "vector-effect": "non-scaling-stroke",
          fill: active === p ? "#eb395251" : "#003424"
        })
      );
      for (const [, x, y, w, h] of p.pads || [])
        g.append(
          node("rect", {
            x: x - w / 2,
            y: -y - h / 2,
            width: w,
            height: h,
            fill: active === p ? "#ff9c94" : "#e6b657"
          })
        );
      world.append(g);
      if (p === active) {
        const x = bottom ? mirror - r.x - r.w : r.x;
        area = { x: x - unit * 1.8, y: r.y - unit * 1.8, w: r.w + unit * 3.6, h: r.h + unit * 3.6 };
        const t = node(
          "text",
          {
            x: x + r.w / 2,
            y: r.y - unit * 0.17,
            fill: "#fff",
            "paint-order": "stroke",
            "font-size": Math.max(unit * 0.5, all.w * 0.026),
            stroke: "#27191f",
            "stroke-width": unit * 0.09,
            "text-anchor": "middle",
            "pointer-events": "none"
          },
          p.ref
        );
        v.svg.append(t);
      }
    }
    label.textContent = [
      bottom ? "背面镜像" : "正面",
      active?.ref || "请选择板端候选",
      pos
        ? pos.side === side
          ? pos.x + " / " + pos.y + " " + (board.units || "") + " · " + (pos.angle ?? 0) + "°"
          : "目标在另一面"
        : active
          ? "未放置"
          : ""
    ]
      .filter(Boolean)
      .join(" · ");
    v.reset({ x: all.x - pad, y: all.y - pad, w: all.w + 2 * pad, h: all.h + 2 * pad }, area);
  }
  return {
    ...v,
    show(pcb, p) {
      board = pcb;
      active = p;
      bottom = p?.place?.side === "BOTTOM";
      paint();
    },
    flip() {
      bottom = !bottom;
      paint();
    }
  };
}
