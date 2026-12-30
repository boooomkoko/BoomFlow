import { bf } from "./sdk.js";
import { parseGerber } from "./gerber-parser.js";
import { parseExcellon, isExcellon } from "./excellon-parser.js";
import { renderScene, renderDiffScene, fitView, screenToWorld, computeBounds } from "./gerber-render.js";

const $ = (id) => document.getElementById(id);
const canvas = $("canvas");
const stage = $("stage");
const fileInput = $("fileInput");
const layerList = $("layerList");
const emptyState = $("emptyState");
const detailsBody = $("detailsBody");
const masterToggle = $("masterToggle");
const masterToggleWrap = $("masterToggleWrap");
const masterToggleLabel = $("masterToggleLabel");
const compareBtn = $("compareBtn");
const compareBar = $("compareBar");
const compareA = $("compareA");
const compareB = $("compareB");

const PALETTE = [
  "#ef4444", "#3b82f6", "#22c55e", "#f59e0b",
  "#a855f7", "#06b6d4", "#ec4899", "#eab308",
  "#f97316", "#14b8a6"
];

const state = {
  layers: [],
  selectedId: null,
  view: { scale: 10, centerX: 0, centerY: 0, rotation: 0, mirrorX: false, mirrorY: false },
  baseScale: 10,
  grid: false,
  unit: "mm",
  nextId: 1,
  hostConnected: false,
  savedVisibility: null,
  compare: { active: false, aId: null, bId: null, savedVisibility: null, stats: null }
};

function guessColor(name, index) {
  const n = name.toLowerCase();
  if (/drill|drl|nc|rout|rou/.test(n)) return "#f59e0b";
  if (/outline|edge|board|gko|profile/.test(n)) return "#a855f7";
  if (/paste|soldermask|mask|gts|gbs|sm|sp/.test(n)) return "#22c55e";
  if (/silk|legend|gto|gbo/.test(n)) return "#f8fafc";
  if (/bottom|bot|gbl|b_|inner2|l2|l4/.test(n)) return "#3b82f6";
  if (/top|gnd|vcc|g1/.test(n)) return "#ef4444";
  return PALETTE[index % PALETTE.length];
}

function applyTheme(theme) {
  if (!theme) return;
  const root = document.documentElement;
  root.classList.toggle("dark", theme.mode === "dark");
  if (theme.styleClass) {
    for (const cls of Array.from(root.classList)) {
      if (cls.startsWith("style-")) root.classList.remove(cls);
    }
    root.classList.add(theme.styleClass);
  }
  for (const [k, v] of Object.entries(theme.vars || {})) {
    root.style.setProperty(k, v);
  }
}

function updateStatus() {
  const b = computeBounds(state.layers);
  const total = state.layers.reduce((sum, l) => sum + (l.doc.stats.total || 0), 0);
  $("layerCount").textContent = String(state.layers.length);
  const s = state.compare.stats;
  if (state.compare.active && s) {
    const diff = s.onlyA + s.onlyB;
    const rate = diff + s.both > 0 ? ((diff / (diff + s.both)) * 100).toFixed(1) : "0.0";
    $("statsText").textContent = `差异 ${rate}% · 仅A ${s.onlyA.toLocaleString()} px · 仅B ${s.onlyB.toLocaleString()} px · 重合 ${s.both.toLocaleString()} px`;
  } else {
    $("statsText").textContent = `${total.toLocaleString()} 图元 · ${state.layers.length} 图层`;
  }
  $("sizeText").textContent = state.layers.length
    ? `${b.width.toFixed(2)} × ${b.height.toFixed(2)} mm`
    : "—";
  const pct = state.baseScale > 0 ? Math.round((state.view.scale / state.baseScale) * 100) : 100;
  $("zoomText").textContent = state.layers.length
    ? `${pct}%  (${state.view.scale.toFixed(1)} px/mm)`
    : "—";
  $("gridBtn").classList.toggle("is-active", state.grid);
  $("mirrorBtn").classList.toggle("is-active", state.view.mirrorX);
  $("unitBtn").textContent = state.unit;
  compareBtn.disabled = state.layers.length < 2;
  compareBtn.classList.toggle("is-active", state.compare.active);
  emptyState.classList.toggle("is-hidden", state.layers.length > 0);
  syncMasterToggle();
}

function syncMasterToggle() {
  const hasLayers = state.layers.length > 0;
  const locked = state.compare.active;
  masterToggle.disabled = !hasLayers || locked;
  masterToggleWrap.classList.toggle("is-disabled", !hasLayers || locked);
  if (locked) {
    masterToggle.checked = true;
    masterToggleLabel.textContent = "比对中";
    return;
  }
  const anyVisible = state.layers.some((l) => l.visible);
  masterToggle.checked = hasLayers && anyVisible;
  masterToggleLabel.textContent = anyVisible ? "全部显示" : "全部隐藏";
  if (anyVisible) {
    state.savedVisibility = Object.fromEntries(state.layers.map((l) => [l.id, l.visible]));
  }
}

function render() {
  const opts = {
    grid: state.grid,
    gridColor: getComputedStyle(document.documentElement).getPropertyValue("--gv-border").trim() || "rgba(128,128,128,0.16)"
  };
  if (state.compare.active) {
    const a = state.layers.find((l) => l.id === state.compare.aId);
    const b = state.layers.find((l) => l.id === state.compare.bId);
    state.compare.stats = renderDiffScene(canvas, a, b, state.view, {
      ...opts,
      diffColors: { onlyA: [239, 68, 68], onlyB: [59, 130, 246], both: [148, 163, 184] }
    });
  } else {
    state.compare.stats = null;
    renderScene(canvas, state.layers, state.view, opts);
  }
  updateStatus();
}

function renderDetails() {
  const layer = state.layers.find((l) => l.id === state.selectedId) || state.layers[0];
  if (!layer) {
    detailsBody.textContent = "导入文件后显示格式与光圈信息";
    return;
  }
  const doc = layer.doc;
  const fmt = doc.format;
  const lines = [`文件: ${doc.name}`];
  if (doc.kind === "excellon") {
    lines.push(`格式: Excellon NC Drill  FILE_FORMAT=${fmt.xInt}:${fmt.xDec}  ${fmt.leadingZerosStripped ? "LZ" : "TZ"}  单位: ${doc.unit}${fmt.incremental ? "  增量坐标" : ""}`);
    lines.push(`孔位: ${doc.stats.drill} 孔${doc.stats.slot ? ` / ${doc.stats.slot} 槽段 (直线 ${doc.stats.line}, 圆弧 ${doc.stats.arc})` : ""}${doc.drillType ? `  类型: ${doc.drillType}` : ""}`);
    const tools = doc.tools.slice(0, 40);
    if (tools.length) {
      lines.push("刀具 (T-code):");
      for (const t of tools) {
        lines.push(`  T${String(t.code).padStart(2, "0")}  Ø ${t.diameter.toFixed(4)} mm  ×${doc.stats.apertureUsage[t.code] || 0}`);
      }
    }
  } else {
    lines.push(`格式: %FS${fmt.leadingZerosStripped ? "L" : "T"}${fmt.incremental ? "I" : "A"}X${fmt.xInt}${fmt.xDec}Y${fmt.yInt}${fmt.yDec}%  单位: ${doc.unit}${doc.imageNegative ? "  图像负片 (IPNEG)" : ""}`);
    lines.push(`图元: ${doc.stats.total} (线 ${doc.stats.line} / 弧 ${doc.stats.arc} / 曝光 ${doc.stats.flash} / 区域 ${doc.stats.region})`);
    lines.push(`极性: ${doc.layers.length ? doc.layers.map((l) => l.name).join(", ") : "默认 LPD"}${Object.keys(doc.macros || {}).length ? `  · 光圈宏 ${Object.keys(doc.macros).length} 个` : ""}`);
    const aps = Object.values(doc.apertures).slice(0, 40);
    if (aps.length) {
      lines.push("光圈 (D-code):");
      for (const ap of aps) {
        let desc = ap.shape;
        if (ap.shape === "C") desc = `Ø ${ap.diameter.toFixed(4)} mm`;
        else if (ap.shape === "R" || ap.shape === "O") desc = `${ap.width.toFixed(4)} × ${ap.height.toFixed(4)} mm`;
        else if (ap.shape === "P") desc = `${ap.vertices} 边 Ø ${ap.diameter.toFixed(4)} mm`;
        else if (ap.shape === "Y") desc = `宏 ${ap.macroName} (${ap.shapes.length} 原语)`;
        lines.push(`  D${ap.code}  ${desc}  ×${doc.stats.apertureUsage[ap.code] || 0}`);
      }
    }
  }
  const bb = doc.bbox;
  if (bb && Number.isFinite(bb.minX)) {
    lines.push(`坐标范围: X ${bb.minX.toFixed(3)} ~ ${bb.maxX.toFixed(3)} mm, Y ${bb.minY.toFixed(3)} ~ ${bb.maxY.toFixed(3)} mm (${bb.width.toFixed(3)} × ${bb.height.toFixed(3)} mm)`);
    const others = computeBounds(state.layers.filter((l) => l.id !== layer.id && l.visible));
    if (Number.isFinite(others.minX) && (
      bb.maxX < others.minX || bb.minX > others.maxX || bb.maxY < others.minY || bb.minY > others.maxY
    )) {
      lines.push("提示: 该层坐标范围与当前显示的其它层不重叠，请核对单位 / 坐标原点是否一致");
    }
  }
  if (doc.stats.warningCount) {
    lines.push(`警告 (${doc.stats.warningCount}):`);
    for (const w of doc.stats.warnings.slice(0, 12)) lines.push(`  ${w}`);
  }
  detailsBody.textContent = lines.join("\n");
}

function renderCompareBar() {
  compareBar.classList.toggle("is-open", state.compare.active);
  if (!state.compare.active) return;
  const fill = (sel, selectedId, otherId) => {
    sel.textContent = "";
    for (const l of state.layers) {
      const opt = document.createElement("option");
      opt.value = l.id;
      opt.textContent = l.name;
      opt.disabled = l.id === otherId;
      sel.appendChild(opt);
    }
    if (selectedId) sel.value = selectedId;
  };
  fill(compareA, state.compare.aId, state.compare.bId);
  fill(compareB, state.compare.bId, state.compare.aId);
}

function enterCompare() {
  if (state.layers.length < 2) return;
  if (!state.compare.active) {
    state.compare.savedVisibility = Object.fromEntries(state.layers.map((l) => [l.id, l.visible]));
  }
  const selected = state.layers.find((l) => l.id === state.selectedId) || state.layers[0];
  const other = state.layers.find((l) => l.id !== selected.id);
  state.compare.active = true;
  state.compare.aId = selected.id;
  state.compare.bId = other.id;
  renderCompareBar();
  renderLayerList();
  render();
}

function exitCompare() {
  if (!state.compare.active) return;
  state.compare.active = false;
  const saved = state.compare.savedVisibility;
  for (const l of state.layers) {
    l.visible = saved ? saved[l.id] !== false : true;
  }
  state.compare.savedVisibility = null;
  state.compare.stats = null;
  renderCompareBar();
  renderLayerList();
  render();
}

function renderLayerList() {
  layerList.textContent = "";
  const comparing = state.compare.active;
  for (const layer of state.layers) {
    const el = document.createElement("div");
    el.className = "gv-layer";
    if (!layer.visible) el.classList.add("is-hidden");
    if (layer.id === state.selectedId) el.classList.add("is-selected");
    const roleA = comparing && layer.id === state.compare.aId;
    const roleB = comparing && layer.id === state.compare.bId;
    if (roleA) el.classList.add("is-compare-a");
    else if (roleB) el.classList.add("is-compare-b");
    else if (comparing) el.classList.add("is-compare-dim");

    const row = document.createElement("div");
    row.className = "gv-layer-row";

    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = layer.visible;
    chk.disabled = comparing;
    chk.title = comparing ? "比对模式下由 A / B 选择控制" : "显示/隐藏图层";
    chk.addEventListener("change", () => {
      layer.visible = chk.checked;
      const visible = state.layers.filter((l) => l.visible);
      if (visible.length && (visible.length === 1 || contentOutOfView(computeBounds(visible)))) fit();
      else render();
      renderLayerList();
    });

    const color = document.createElement("input");
    color.type = "color";
    color.value = layer.color;
    color.disabled = comparing;
    color.title = comparing ? "比对模式使用固定差异三色" : "图层颜色";
    color.addEventListener("input", () => {
      layer.color = color.value;
      render();
    });

    const name = document.createElement("span");
    name.className = "gv-layer-name";
    name.textContent = layer.name;
    name.title = layer.doc.kind === "excellon"
      ? `${layer.name} — ${layer.doc.stats.drill} 孔 / ${layer.doc.stats.slot} 槽`
      : `${layer.name} — ${layer.doc.stats.total} 图元`;
    name.addEventListener("click", () => {
      state.selectedId = layer.id;
      renderDetails();
      renderLayerList();
    });

    let badge = null;
    if (roleA || roleB) {
      badge = document.createElement("span");
      badge.className = `gv-layer-badge ${roleA ? "is-a" : "is-b"}`;
      badge.textContent = roleA ? "A" : "B";
    }

    const del = document.createElement("button");
    del.className = "gv-layer-del";
    del.type = "button";
    del.title = "移除图层";
    del.textContent = "×";
    del.addEventListener("click", () => {
      const removedId = layer.id;
      state.layers = state.layers.filter((l) => l.id !== removedId);
      if (state.savedVisibility) delete state.savedVisibility[removedId];
      if (state.compare.savedVisibility) delete state.compare.savedVisibility[removedId];
      if (state.selectedId === removedId) state.selectedId = null;
      if (comparing) {
        if (state.layers.length < 2) {
          state.compare.active = false;
          state.compare.aId = null;
          state.compare.bId = null;
          state.compare.savedVisibility = null;
          renderCompareBar();
        } else {
          if (state.compare.aId === removedId) state.compare.aId = state.layers[0].id;
          if (state.compare.bId === removedId || state.compare.aId === state.compare.bId) {
            state.compare.bId = state.layers.find((l) => l.id !== state.compare.aId).id;
          }
          renderCompareBar();
        }
      }
      renderLayerList();
      renderDetails();
      if (state.layers.length) fit();
      else render();
    });

    if (badge) row.append(chk, color, name, badge, del);
    else row.append(chk, color, name, del);

    const meta = document.createElement("div");
    meta.className = "gv-layer-meta";
    const tag = document.createElement("span");
    const d = layer.doc;
    tag.textContent = d.kind === "excellon"
      ? `${d.unit} · ${d.stats.drill} 孔${d.stats.slot ? ` / ${d.stats.slot} 槽` : ""}`
      : `${d.unit} · ${d.stats.total} 图元`;
    const op = document.createElement("input");
    op.type = "range";
    op.min = "0.1";
    op.max = "1";
    op.step = "0.05";
    op.value = String(layer.opacity);
    op.disabled = comparing;
    op.title = comparing ? "比对模式使用固定差异三色" : "不透明度";
    op.addEventListener("input", () => {
      layer.opacity = parseFloat(op.value);
      render();
    });
    meta.append(tag, op);

    el.append(row, meta);
    layerList.appendChild(el);
  }
}

function fit(rotation = state.view.rotation) {
  const w = Math.max(1, stage.clientWidth);
  const h = Math.max(1, stage.clientHeight);
  state.view = fitView(state.layers, w, h, rotation, true);
  state.baseScale = state.view.scale || 1;
  render();
}

// True when all visible content lies clearly outside the current viewport.
function contentOutOfView(b) {
  if (!b || !Number.isFinite(b.minX)) return false;
  const w = Math.max(1, stage.clientWidth);
  const h = Math.max(1, stage.clientHeight);
  const swap = Math.abs(Math.round(((state.view.rotation || 0) % 180) / 90)) % 2 === 1;
  const halfW = ((swap ? h : w) / Math.max(0.001, state.view.scale)) * 0.6;
  const halfH = ((swap ? w : h) / Math.max(0.001, state.view.scale)) * 0.6;
  return b.maxX < state.view.centerX - halfW
    || b.minX > state.view.centerX + halfW
    || b.maxY < state.view.centerY - halfH
    || b.minY > state.view.centerY + halfH;
}

function zoomBy(factor, anchorX, anchorY) {
  if (!state.layers.length) return;
  const w = Math.max(1, stage.clientWidth);
  const h = Math.max(1, stage.clientHeight);
  const ax = anchorX === undefined ? w / 2 : anchorX;
  const ay = anchorY === undefined ? h / 2 : anchorY;
  const before = screenToWorld(ax, ay, state.view, w, h);
  const nextScale = Math.max(0.02, Math.min(20000, state.view.scale * factor));
  state.view.scale = nextScale;
  const after = screenToWorld(ax, ay, state.view, w, h);
  state.view.centerX += before.x - after.x;
  state.view.centerY += before.y - after.y;
  render();
}

async function addFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let added = 0;
  for (const file of files) {
    try {
      const text = await file.text();
      const doc = isExcellon(text, file.name)
        ? parseExcellon(text, file.name)
        : parseGerber(text, file.name);
      if (!doc.primitives.length && !doc.stats.warningCount) continue;
      const layer = {
        id: `L${state.nextId++}`,
        name: file.name,
        doc,
        visible: true,
        opacity: 0.92,
        color: guessColor(file.name, state.layers.length)
      };
      state.layers.push(layer);
      state.selectedId = layer.id;
      added++;
    } catch (err) {
      if (state.hostConnected) {
        await bf.log("error", `Failed to parse ${file.name}: ${err && err.message ? err.message : String(err)}`);
      }
    }
  }
  if (added) {
    renderCompareBar();
    renderLayerList();
    renderDetails();
    fit();
    if (state.hostConnected) await bf.log("info", `Imported ${added} Gerber/drill file(s)`);
  }
}

// Master visibility switch in the layer panel header
masterToggle.addEventListener("change", () => {
  if (masterToggle.checked) {
    const saved = state.savedVisibility;
    for (const layer of state.layers) {
      layer.visible = saved ? saved[layer.id] !== false : true;
    }
    state.savedVisibility = null;
  } else {
    state.savedVisibility = Object.fromEntries(state.layers.map((l) => [l.id, l.visible]));
    for (const layer of state.layers) layer.visible = false;
  }
  const visible = state.layers.filter((l) => l.visible);
  if (visible.length && (visible.length === 1 || contentOutOfView(computeBounds(visible)))) fit();
  else render();
  renderLayerList();
});

// Compare mode controls
compareBtn.addEventListener("click", () => {
  if (state.compare.active) exitCompare();
  else enterCompare();
});
$("compareExitBtn").addEventListener("click", () => exitCompare());
compareA.addEventListener("change", () => {
  state.compare.aId = compareA.value;
  renderCompareBar();
  renderLayerList();
  render();
});
compareB.addEventListener("change", () => {
  state.compare.bId = compareB.value;
  renderCompareBar();
  renderLayerList();
  render();
});

// Toolbar actions
$("importBtn").addEventListener("click", () => fileInput.click());
$("emptyImportBtn").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  void addFiles(fileInput.files);
  fileInput.value = "";
});
$("fitBtn").addEventListener("click", () => fit());
$("zoomInBtn").addEventListener("click", () => zoomBy(1.3));
$("zoomOutBtn").addEventListener("click", () => zoomBy(1 / 1.3));
$("rotateBtn").addEventListener("click", () => fit((state.view.rotation + 90) % 360));
$("mirrorBtn").addEventListener("click", () => {
  state.view.mirrorX = !state.view.mirrorX;
  render();
});
$("gridBtn").addEventListener("click", () => {
  state.grid = !state.grid;
  render();
});
$("unitBtn").addEventListener("click", () => {
  state.unit = state.unit === "mm" ? "inch" : "mm";
  updateStatus();
});
$("clearBtn").addEventListener("click", () => {
  state.layers = [];
  state.selectedId = null;
  state.savedVisibility = null;
  state.compare = { active: false, aId: null, bId: null, savedVisibility: null, stats: null };
  state.view = { scale: 10, centerX: 0, centerY: 0, rotation: 0, mirrorX: false, mirrorY: false };
  state.baseScale = 10;
  renderCompareBar();
  renderLayerList();
  renderDetails();
  render();
});

// Drag & drop
stage.addEventListener("dragover", (e) => {
  e.preventDefault();
  stage.classList.add("is-dragover");
});
stage.addEventListener("dragleave", (e) => {
  if (!stage.contains(e.relatedTarget)) stage.classList.remove("is-dragover");
});
stage.addEventListener("drop", (e) => {
  e.preventDefault();
  stage.classList.remove("is-dragover");
  void addFiles(e.dataTransfer && e.dataTransfer.files);
});

// Zoom / pan / cursor readout
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
  zoomBy(factor, e.clientX - rect.left, e.clientY - rect.top);
}, { passive: false });

let dragging = false;
let lastX = 0;
let lastY = 0;
canvas.addEventListener("pointerdown", (e) => {
  if (!state.layers.length) return;
  dragging = true;
  lastX = e.clientX;
  lastY = e.clientY;
  canvas.classList.add("is-panning");
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener("pointermove", (e) => {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, rect.width);
  const h = Math.max(1, rect.height);
  if (dragging) {
    // Use the exact inverse of worldToScreen so panning stays aligned under
    // 90-degree rotations and horizontal/vertical mirroring.
    const p0 = screenToWorld(lastX - rect.left, lastY - rect.top, state.view, w, h);
    const p1 = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, state.view, w, h);
    lastX = e.clientX;
    lastY = e.clientY;
    state.view.centerX -= p1.x - p0.x;
    state.view.centerY -= p1.y - p0.y;
    render();
    return;
  }
  const p = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, state.view, w, h);
  if (state.unit === "inch") {
    $("cursorPos").textContent = `X: ${(p.x / 25.4).toFixed(4)} in   Y: ${(p.y / 25.4).toFixed(4)} in`;
  } else {
    $("cursorPos").textContent = `X: ${p.x.toFixed(3)} mm   Y: ${p.y.toFixed(3)} mm`;
  }
});
const endDrag = () => {
  dragging = false;
  canvas.classList.remove("is-panning");
};
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);

document.addEventListener("keydown", (e) => {
  if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === "f") fit();
  else if (k === "+") zoomBy(1.3);
  else if (k === "-") zoomBy(1 / 1.3);
  else if (k === "r") fit((state.view.rotation + 90) % 360);
  else if (k === "g") { state.grid = !state.grid; render(); }
  else if (k === "c") { if (state.compare.active) exitCompare(); else enterCompare(); }
});

if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => render()).observe(stage);
} else {
  window.addEventListener("resize", () => render());
}

async function bootstrap() {
  try {
    const info = await bf.ready(2500);
    state.hostConnected = true;
    applyTheme(info && info.theme ? info.theme : bf.theme.get());
    bf.theme.onChange(applyTheme);
    $("hostStatus").textContent = "BoomFlow 已连接 · 零权限沙箱";
  } catch {
    $("hostStatus").textContent = "离线预览模式";
  }
  render();
}

void bootstrap();
