import { bf } from "./sdk.js";
import { parseGerber } from "./gerber-parser.js";
import { parseExcellon, isExcellon } from "./excellon-parser.js";
import { renderScene, renderDiffScene, fitView, screenToWorld, computeBounds } from "./gerber-render.js";
import { SCHEMES, assignColors, schemeLabel, hexToRgb } from "./color-schemes.js";
import { createColorPicker } from "./color-picker.js";

const $ = (id) => document.getElementById(id);
const canvas = $("canvas");
const stage = $("stage");
const sidebar = $("sidebar");
const sidebarResizer = $("sidebarResizer");
const bodyEl = document.querySelector(".gv-body");
const fileInput = $("fileInput");
const folderInput = $("folderInput");
const layerList = $("layerList");
const emptyState = $("emptyState");
const detailsBody = $("detailsBody");
const scaleWarning = $("scaleWarning");
const scaleAlert = $("scaleAlert");
const formatOverride = $("formatOverride");
const fmtIntDec = $("fmtIntDec");
const fmtZeroMode = $("fmtZeroMode");
const fmtAdvanced = $("fmtAdvanced");
const fmtApplyBtn = $("fmtApplyBtn");
const fmtAutoBtn = $("fmtAutoBtn");
const fmtOverrideMsg = $("fmtOverrideMsg");
const masterToggle = $("masterToggle");
const masterToggleWrap = $("masterToggleWrap");
const masterToggleLabel = $("masterToggleLabel");
const compareBtn = $("compareBtn");
const compareBar = $("compareBar");
const compareA = $("compareA");
const compareB = $("compareB");
const colorSchemeEl = $("colorScheme");
const recolorBtn = $("recolorBtn");
const themeSelect = $("themeSelect");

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
  colorScheme: "semantic",
  themeMode: "auto",
  resolvedTheme: "",
  hostTheme: null,
  recentColors: [],
  activeColorLayerId: null,
  compare: { active: false, aId: null, bId: null, savedVisibility: null, stats: null }
};

function isDarkTheme() {
  const explicit = document.documentElement.getAttribute("data-gv-theme");
  if (explicit === "dark") return true;
  if (explicit === "light") return false;
  if (document.documentElement.classList.contains("dark")) return true;
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--gv-bg").trim();
  const rgb = hexToRgb(bg);
  return !!rgb && (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) < 128;
}

function recolorLayers(layers, used = [], { onlyAuto = false } = {}) {
  if (!layers.length) return;
  const targets = onlyAuto ? layers.filter((l) => l.colorAuto !== false) : layers;
  if (!targets.length) return;
  const reserved = used.concat(
    onlyAuto ? layers.filter((l) => l.colorAuto === false).map((l) => l.color) : []
  );
  const colors = assignColors(targets, state.colorScheme, { dark: isDarkTheme(), used: reserved });
  for (let i = 0; i < targets.length; i++) {
    targets[i].color = colors[i];
    targets[i].colorAuto = true;
  }
}

const colorPicker = createColorPicker({
  getRecent: () => state.recentColors,
  addRecent: (hex) => {
    state.recentColors = [hex, ...state.recentColors.filter((c) => c !== hex)].slice(0, 12);
  },
  onPick: (hex) => {
    const layer = state.layers.find((l) => l.id === state.activeColorLayerId);
    if (!layer) return;
    layer.color = hex;
    layer.colorAuto = false;
    const btn = layerList.querySelector(`.gv-color-swatch[data-layer-id="${layer.id}"]`);
    if (btn) {
      btn.style.setProperty("--swatch", hex);
      btn.title = `图层颜色 ${hex}（点击选择）`;
      btn.setAttribute("aria-label", `图层颜色 ${hex}`);
    }
    scheduleRender();
  }
});

for (const s of SCHEMES) {
  const opt = document.createElement("option");
  opt.value = s.id;
  opt.textContent = s.label;
  colorSchemeEl.append(opt);
}
colorSchemeEl.value = state.colorScheme;

function applyColorScheme(scheme) {
  state.colorScheme = scheme;
  colorSchemeEl.value = scheme;
  colorPicker.close();
  if (!state.layers.length) return;
  recolorLayers(state.layers);
  renderLayerList();
  render();
}

colorSchemeEl.addEventListener("change", () => applyColorScheme(colorSchemeEl.value));
recolorBtn.addEventListener("click", () => applyColorScheme(state.colorScheme));

function hostPrefersDark() {
  const ht = state.hostTheme;
  if (ht && (ht.mode === "dark" || ht.mode === "light")) return ht.mode === "dark";
  return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
}

function applyResolvedTheme(recolor = true) {
  const root = document.documentElement;
  const mode = state.themeMode === "auto" ? (hostPrefersDark() ? "dark" : "light") : state.themeMode;
  const changed = mode !== state.resolvedTheme;
  state.resolvedTheme = mode;
  root.setAttribute("data-gv-theme", mode);
  root.classList.toggle("dark", mode === "dark");
  root.classList.toggle("light", mode === "light");

  // In auto mode inherit BoomFlow's shadcn tokens; explicit light/dark uses
  // the plugin's self-contained palette so host tokens cannot override it.
  if (state.themeMode === "auto" && state.hostTheme) {
    for (const [k, v] of Object.entries(state.hostTheme.vars || {})) {
      root.style.setProperty(k, v);
    }
    if (state.hostTheme.styleClass) {
      for (const cls of Array.from(root.classList)) {
        if (cls.startsWith("style-")) root.classList.remove(cls);
      }
      root.classList.add(state.hostTheme.styleClass);
    }
  }

  if (themeSelect) themeSelect.value = state.themeMode;
  cachedGridColor = "";
  if (changed && recolor && state.layers.length) {
    recolorLayers(state.layers, [], { onlyAuto: true });
    renderLayerList();
  }
  scheduleRender();
}

function applyTheme(theme) {
  state.hostTheme = theme || null;
  applyResolvedTheme();
}

themeSelect.addEventListener("change", () => {
  state.themeMode = themeSelect.value;
  applyResolvedTheme();
});

if (window.matchMedia) {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const onSystemTheme = () => {
    if (state.themeMode === "auto" && !state.hostTheme) applyResolvedTheme();
  };
  if (mq.addEventListener) mq.addEventListener("change", onSystemTheme);
}

let cachedGridColor = "";
function getGridColor() {
  if (!cachedGridColor) {
    cachedGridColor = getComputedStyle(document.documentElement).getPropertyValue("--gv-border").trim()
      || "rgba(128,128,128,0.16)";
  }
  return cachedGridColor;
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

let layoutDragging = false;
let renderScheduled = false;
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    render(false, dragging || layoutDragging);
  });
}

function render(force = false, deferRebuild = false) {
  const opts = {
    grid: state.grid,
    gridColor: getGridColor(),
    forceFull: force,
    deferRebuild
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
  if (!deferRebuild) updateStatus();
}

let lastFmtLayerId = null;

function gerberHintBbox(excludeId = null) {
  const boxes = state.layers
    .filter((l) => l.id !== excludeId && l.doc.kind !== "excellon" && l.doc.bbox
      && Number.isFinite(l.doc.bbox.width) && l.doc.bbox.width > 0
      && Number.isFinite(l.doc.bbox.height) && l.doc.bbox.height > 0)
    .map((l) => l.doc.bbox);
  if (!boxes.length) return null;
  // Use the dominant (modal) layer extent rather than the union of all Gerber
  // layers. Allegro drill-map / tool-table artwork often draws legends outside
  // the board, inflating the union by 5x and causing a false drill scale alert
  // on a perfectly correct .drl file. Ties favour the smaller cluster.
  const buckets = new Map();
  for (const b of boxes) {
    const key = `${Math.round(b.width)}x${Math.round(b.height)}`;
    const e = buckets.get(key) || { w: 0, h: 0, count: 0 };
    e.w += b.width;
    e.h += b.height;
    e.count++;
    buckets.set(key, e);
  }
  let best = null;
  for (const e of buckets.values()) {
    if (!best || e.count > best.count
      || (e.count === best.count && e.w + e.h < best.w + best.h)) best = e;
  }
  return { width: best.w / best.count, height: best.h / best.count };
}

function drillScaleIssue(layer) {
  if (!layer || !layer.doc || layer.doc.kind !== "excellon" || layer.formatOverride) return null;
  const bb = layer.doc.bbox;
  if (!bb || !Number.isFinite(bb.width) || bb.width <= 0 || bb.height <= 0) return null;
  const fmt = layer.doc.format;
  const zeroText = fmt.fixedWidth ? "定长" : fmt.leadingZerosStripped ? "LZ" : "TZ";
  const hint = gerberHintBbox(layer.id);
  const maxEdge = Math.max(bb.width, bb.height);
  if (hint) {
    const ratio = Math.max(bb.width / hint.width, bb.height / hint.height,
      hint.width / bb.width, hint.height / bb.height);
    if (ratio > 1.5) {
      const dir = (bb.width > hint.width || bb.height > hint.height) ? "放大" : "缩小";
      return `⚠ 钻孔尺度与板框不一致（约 ${ratio.toFixed(1)} 倍，${dir}）：当前 FILE_FORMAT=${fmt.xInt}:${fmt.xDec} ${zeroText}，钻孔 ${bb.width.toFixed(1)}×${bb.height.toFixed(1)} mm，板框 ${hint.width.toFixed(1)}×${hint.height.toFixed(1)} mm。请在下方手动指定正确格式，或核对单位 / 坐标原点。`;
  }
} else if (maxEdge > (layer.doc.unit === "INCH" ? 80 : 2000)) {
    return `⚠ 钻孔跨度异常（${maxEdge.toFixed(0)} mm）：当前 FILE_FORMAT=${fmt.xInt}:${fmt.xDec} ${zeroText}，请在下方手动指定正确格式，避免静默显示错图。`;
  }
  return null;
}

function updateScaleAlert() {
  const bad = state.layers.filter((l) => l.visible && drillScaleIssue(l));
  scaleAlert.hidden = !bad.length;
  if (bad.length) {
    scaleAlert.textContent = `⚠ 钻孔尺度异常 (${bad.length})`;
    // Expose the manual format control immediately instead of hiding it behind
    // a collapsed details section, and keep it scrolled into view in short panels.
    if (!$("details").open) {
      $("details").open = true;
      requestAnimationFrame(() => formatOverride.scrollIntoView({ block: "nearest" }));
    }
  }
}

function hasExplicitExcellonFormat(text) {
  return /(?:FILE_FORMAT|FORMAT)\s*=?\s*\{?\d+\s*:\s*\d+/i.test(String(text || ""));
}

// Drill and route files generated from one board share the same nc_param.txt
// fixed-point format. Propagate a user-confirmed (locked) format to every other
// headerless Excellon layer, and re-check newly imported layers against the
// Gerber board outline. Layers with an explicit ;FILE_FORMAT always keep theirs.
function syncExcellonFormats(addedLayers = []) {
  const addedIds = new Set(addedLayers.map((l) => l.id));
  const hintBbox = gerberHintBbox();
  const locked = [...state.layers].reverse().find(
    (l) => l.doc && l.doc.kind === "excellon" && l.formatOverride
  );
  const peer = locked ? {
    xInt: locked.formatOverride.xInt,
    xDec: locked.formatOverride.xDec,
    zeroMode: locked.formatOverride.zeroMode,
    source: locked.name
  } : null;
  for (const layer of state.layers) {
    if (!layer.doc || layer.doc.kind !== "excellon" || !layer.rawText || layer.formatOverride) continue;
    if (hasExplicitExcellonFormat(layer.rawText)) continue;
    if (!peer && !addedIds.has(layer.id)) continue;
    const old = layer.doc;
    const doc = parseExcellon(layer.rawText, layer.name, hintBbox, null, peer);
    const oldWarns = old.stats && old.stats.warnings ? old.stats.warnings.join("|") : "";
    const newWarns = doc.stats && doc.stats.warnings ? doc.stats.warnings.join("|") : "";
    if (doc.format.xInt !== old.format.xInt || doc.format.xDec !== old.format.xDec
      || !!doc.format.fixedWidth !== !!old.format.fixedWidth
      || doc.format.leadingZerosStripped !== old.format.leadingZerosStripped
      || newWarns !== oldWarns) {
      layer.doc = doc;
    }
  }
}

function applyFormatOverride(layer, override) {
  if (!layer || !layer.doc || layer.doc.kind !== "excellon" || !layer.rawText) return;
  const doc = parseExcellon(layer.rawText, layer.name, gerberHintBbox(layer.id), override);
  layer.doc = doc;
  layer.formatOverride = override;
  fmtOverrideMsg.textContent = override
    ? `已按 ${override.xInt}:${override.xDec} ${override.zeroMode === "fixed" ? "定长" : override.zeroMode} 重新解析`
    : "已恢复自动推断";
  fmtOverrideMsg.classList.remove("is-error");
  lastFmtLayerId = null;
  syncExcellonFormats();
  renderDetails();
  renderLayerList();
  fit();
}

function renderDetails() {
  const layer = state.layers.find((l) => l.id === state.selectedId) || state.layers[0];
  if (!layer) {
    detailsBody.textContent = "导入文件后显示格式与光圈信息";
    scaleWarning.hidden = true;
    formatOverride.hidden = true;
    updateScaleAlert();
    return;
  }
  const isDrill = layer.doc.kind === "excellon";
  const issue = drillScaleIssue(layer);
  formatOverride.hidden = !isDrill;
  if (isDrill && lastFmtLayerId !== layer.id) {
    // When the inferred scale is suspect, leave the format field blank so that
    // clicking "apply" cannot silently lock in the wrong inferred format.
    fmtIntDec.value = issue && !layer.formatOverride ? "" : `${layer.doc.format.xInt}:${layer.doc.format.xDec}`;
    fmtZeroMode.value = layer.doc.format.fixedWidth ? "fixed" : layer.doc.format.leadingZerosStripped ? "LZ" : "TZ";
    fmtOverrideMsg.textContent = layer.formatOverride
      ? `已按 ${layer.formatOverride.xInt}:${layer.formatOverride.xDec} 显示（手动）`
      : "若钻孔比板框大 10 倍，填 5:5 后点应用";
    fmtOverrideMsg.classList.remove("is-error");
    lastFmtLayerId = layer.id;
  }
  scaleWarning.hidden = !issue;
  if (issue) scaleWarning.textContent = issue;
  updateScaleAlert();
  const doc = layer.doc;
  const fmt = doc.format;
  const lines = [`文件: ${doc.name}`];
  if (doc.kind === "excellon") {
    lines.push(`格式: Excellon NC Drill  FILE_FORMAT=${fmt.xInt}:${fmt.xDec}  ${fmt.fixedWidth ? "定长" : fmt.leadingZerosStripped ? "LZ" : "TZ"}  单位: ${doc.unit}${fmt.incremental ? "  增量坐标" : ""}${layer.formatOverride ? "  [手动指定]" : ""}`);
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
    const otherLayers = state.layers.filter((l) => l.id !== layer.id && l.visible);
    if (otherLayers.length) {
      const others = computeBounds(otherLayers);
      if (Number.isFinite(others.minX) && (
        bb.maxX < others.minX || bb.minX > others.maxX || bb.maxY < others.minY || bb.minY > others.maxY
      )) {
        lines.push("提示: 该层坐标范围与当前显示的其它层不重叠，请核对单位 / 坐标原点是否一致");
      }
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
  colorPicker.close();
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
  colorSchemeEl.disabled = comparing || !state.layers.length;
  recolorBtn.disabled = comparing || !state.layers.length;
  for (const layer of state.layers) {
    const el = document.createElement("div");
    el.className = "gv-layer";
    el.dataset.layerId = String(layer.id);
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

    const color = document.createElement("button");
    color.type = "button";
    color.className = "gv-color-swatch";
    color.dataset.layerId = String(layer.id);
    color.style.setProperty("--swatch", layer.color);
    color.disabled = comparing;
    color.title = comparing ? "比对模式使用固定差异三色" : `图层颜色 ${layer.color}（点击选择）`;
    color.setAttribute("aria-label", `图层颜色 ${layer.color}`);
    color.addEventListener("click", (e) => {
      e.stopPropagation();
      state.activeColorLayerId = layer.id;
      colorPicker.open(color, layer.color);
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
      scheduleRender();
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
  scheduleRender();
}

// Off-main-thread parsing keeps the UI responsive while reading 30+ large files.
let parseWorker = null;
let workerBroken = false;
let workerReqSeq = 0;
let pendingParse = null;

function getParseWorker() {
  if (workerBroken) return null;
  if (parseWorker) return parseWorker;
  try {
    const w = new Worker("./parse-worker.js", { type: "module" });
    w.onerror = () => {
      workerBroken = true;
      if (pendingParse) { const rej = pendingParse.reject; pendingParse = null; rej(new Error("parser worker failed")); }
      try { w.terminate(); } catch (_) {}
      parseWorker = null;
    };
    parseWorker = w;
    return w;
  } catch (_) {
    workerBroken = true;
    return null;
  }
}

function parseInWorker(worker, name, text) {
  return new Promise((resolve, reject) => {
    const id = ++workerReqSeq;
    const onMessage = (e) => {
      if (!e.data || e.data.id !== id) return;
      worker.removeEventListener("message", onMessage);
      if (pendingParse && pendingParse.id === id) pendingParse = null;
      if (e.data.ok) resolve(e.data.doc);
      else reject(new Error(e.data.error || "parse failed"));
    };
    worker.addEventListener("message", onMessage);
    pendingParse = { id, reject: (err) => { worker.removeEventListener("message", onMessage); reject(err); } };
    try {
      worker.postMessage({ id, name, text });
    } catch (err) {
      worker.removeEventListener("message", onMessage);
      pendingParse = null;
      reject(err);
    }
  });
}

const IMPORT_EXT = /^(art|gbr|ger|gko|g\d{1,2}|gm\d{0,2}|gml|drl|rou|xln|nc|drill|tap|cnc|ncf|ncr|pho|fab|out|pth|npth|drd|sol|mas|msk|pad|plk|scr|sts)$/;
// Note: .txt and other text/config/report files (e.g. Allegro nc_param.txt,
// drill logs) are deliberately excluded: they are not artwork and can be
// misidentified as Excellon/Gerber by content sniffing.
const SKIP_EXT = /^(exe|dll|zip|rar|7z|pdf|png|jpe?g|gif|bmp|ico|json|xml|ya?ml|md|txt|text|cfg|conf|ini|csv|tsv|dat|asc|nfo|doc|docx|xls|xlsx|ppt|pptx|rtf|sql|par|rpt|lst|lis|bat|cmd|ps1|sh|py|mjs|js|css|html?|db|sqlite|log|tmp|bak|lock|gbrjob|dsn|brd)$/;

function isImportCandidate(name, strict) {
  const m = /\.([^.]+)$/.exec(String(name || "").trim().toLowerCase());
  const ext = m ? m[1] : "";
  if (SKIP_EXT.test(ext)) return false;
  if (!strict) return true;
  return ext ? IMPORT_EXT.test(ext) : false;
}

function getDropEntries(dt) {
  const items = dt && dt.items ? Array.from(dt.items) : [];
  return items
    .filter((it) => it.kind === "file" && typeof it.webkitGetAsEntry === "function")
    .map((it) => it.webkitGetAsEntry())
    .filter(Boolean);
}

async function collectDroppedFiles(entries, dt) {
  if (!entries.length) return Array.from((dt && dt.files) || []);
  const out = [];
  async function walk(entry) {
    if (entry.isFile) {
      try {
        out.push(await new Promise((res, rej) => entry.file(res, rej)));
      } catch (_) {}
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child);
      }
    }
  }
  for (const entry of entries) await walk(entry);
  return out;
}

async function addFiles(fileList, options = {}) {
  const strict = !!options.strict;
  const files = Array.from(fileList || [])
    .filter((f) => isImportCandidate(f.name, strict))
    .sort((a, b) => String(a.webkitRelativePath || a.name).localeCompare(
      String(b.webkitRelativePath || b.name), undefined, { numeric: true }
    ));
  if (!files.length) {
    $("statsText").textContent = strict ? "所选目录未发现光绘 / 钻孔文件" : "0 图元";
    return;
  }
  let worker = getParseWorker();
  let added = 0;
  const existingColors = state.layers.map((l) => l.color);
  const addedLayers = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    $("statsText").textContent = `正在解析 ${i + 1}/${files.length}: ${file.name}`;
    // Give the browser a frame between big files so the UI stays responsive.
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      const text = await file.text();
      const parseMain = () => (isExcellon(text, file.name) ? parseExcellon(text, file.name) : parseGerber(text, file.name));
      let doc;
      if (worker) {
        try {
          doc = await parseInWorker(worker, file.name, text);
        } catch (parseErr) {
          // Worker creation can succeed while its script load fails later
          // (e.g. CSP restriction); retry this file on the main thread.
          if (!workerBroken) throw parseErr;
          worker = null;
          doc = parseMain();
        }
      } else {
        doc = parseMain();
      }
      if (!doc.primitives.length && !doc.stats.warningCount) continue;
      const layer = {
        id: `L${state.nextId++}`,
        name: file.name,
        doc,
        visible: true,
        opacity: 0.92,
        color: "#ef4444",
        colorAuto: true
      };
      state.layers.push(layer);
      addedLayers.push(layer);
      if (doc.kind === "excellon") layer.rawText = text;
      state.selectedId = layer.id;
      added++;
    } catch (err) {
      if (state.hostConnected && !strict) {
        await bf.log("error", `Failed to parse ${file.name}: ${err && err.message ? err.message : String(err)}`);
      }
    }
  }
  if (added) {
    // Headerless Excellon files are re-checked against the Gerber board scale and
    // inherit the format confirmed on a sibling .drl/.rou from the same board.
    syncExcellonFormats(addedLayers);
    recolorLayers(addedLayers, existingColors);
    renderCompareBar();
    renderLayerList();
    renderDetails();
    fit();
    if (state.hostConnected) await bf.log("info", `Imported ${added} Gerber/drill file(s)`);
  } else if (strict) {
    $("statsText").textContent = "所选目录未发现可解析的光绘 / 钻孔文件";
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

// Left layer panel width resizer: drag left/right to resize the canvas area.
const DEFAULT_SIDEBAR_WIDTH = 248;
const MIN_SIDEBAR_WIDTH = 156;
const MAX_SIDEBAR_WIDTH = 560;

function applySidebarWidth(px) {
  const limit = Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, window.innerWidth * 0.6));
  const w = Math.round(Math.max(MIN_SIDEBAR_WIDTH, Math.min(limit, px)));
  document.documentElement.style.setProperty("--gv-sidebar-width", `${w}px`);
  return w;
}

let resizerStartX = 0;
let resizerStartWidth = DEFAULT_SIDEBAR_WIDTH;
sidebarResizer.addEventListener("pointerdown", (e) => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  if (getComputedStyle(bodyEl).flexDirection === "column") return;
  e.preventDefault();
  layoutDragging = true;
  resizerStartX = e.clientX;
  resizerStartWidth = sidebar.getBoundingClientRect().width || DEFAULT_SIDEBAR_WIDTH;
  sidebarResizer.classList.add("is-resizing");
  document.body.classList.add("gv-is-resizing");
  try { sidebarResizer.setPointerCapture(e.pointerId); } catch (_) {}
});
sidebarResizer.addEventListener("pointermove", (e) => {
  if (!layoutDragging) return;
  applySidebarWidth(resizerStartWidth + (e.clientX - resizerStartX));
});
const endSidebarResize = () => {
  if (!layoutDragging) return;
  layoutDragging = false;
  sidebarResizer.classList.remove("is-resizing");
  document.body.classList.remove("gv-is-resizing");
  applySidebarWidth(sidebar.getBoundingClientRect().width);
  scheduleRender();
};
sidebarResizer.addEventListener("pointerup", endSidebarResize);
sidebarResizer.addEventListener("pointercancel", endSidebarResize);
sidebarResizer.addEventListener("lostpointercapture", endSidebarResize);
sidebarResizer.addEventListener("dblclick", () => {
  applySidebarWidth(DEFAULT_SIDEBAR_WIDTH);
  scheduleRender();
});
sidebarResizer.addEventListener("keydown", (e) => {
  const step = e.shiftKey ? 48 : 16;
  const cur = sidebar.getBoundingClientRect().width || DEFAULT_SIDEBAR_WIDTH;
  let next = null;
  if (e.key === "ArrowLeft") next = cur - step;
  else if (e.key === "ArrowRight") next = cur + step;
  else if (e.key === "Home") next = DEFAULT_SIDEBAR_WIDTH;
  if (next === null) return;
  e.preventDefault();
  applySidebarWidth(next);
  scheduleRender();
});

// Toolbar actions
$("importBtn").addEventListener("click", () => fileInput.click());
$("emptyImportBtn").addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  void addFiles(fileInput.files);
  fileInput.value = "";
});
$("folderBtn").addEventListener("click", () => folderInput.click());
$("emptyFolderBtn").addEventListener("click", () => folderInput.click());
folderInput.addEventListener("change", () => {
  void addFiles(folderInput.files, { strict: true });
  folderInput.value = "";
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
  colorPicker.close();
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
  const entries = getDropEntries(e.dataTransfer);
  const droppedDir = entries.some((en) => en.isDirectory);
  void collectDroppedFiles(entries, e.dataTransfer).then((files) => addFiles(files, { strict: droppedDir }));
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
    scheduleRender();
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
  if (!dragging) return;
  dragging = false;
  canvas.classList.remove("is-panning");
  // No forced full redraw on release: the padded pan cache already covers the
  // viewport, so forcing a rebuild would flash/stall right after dragging.
  scheduleRender();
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
  else if (k === "t") {
    state.themeMode = state.resolvedTheme === "dark" ? "light" : "dark";
    applyResolvedTheme();
  }
  else if (k === "c") { if (state.compare.active) exitCompare(); else enterCompare(); }
});

fmtApplyBtn.addEventListener("click", () => {
  const layer = state.layers.find((l) => l.id === state.selectedId) || state.layers[0];
  if (!layer || !layer.doc || layer.doc.kind !== "excellon" || !layer.rawText) return;
  const m = /^\s*(\d{1,2})\s*:\s*(\d{1,2})\s*$/.exec(fmtIntDec.value);
  if (!m) {
    fmtOverrideMsg.textContent = "格式应为 整数位:小数位，例如 5:5";
    fmtOverrideMsg.classList.add("is-error");
    return;
  }
  const xInt = parseInt(m[1], 10), xDec = parseInt(m[2], 10);
  if (xInt < 1 || xInt > 6 || xDec < 0 || xDec > 6 || xInt + xDec > 12) {
    fmtOverrideMsg.textContent = "整数位 1–6、小数位 0–6，且总位数不超过 12";
    fmtOverrideMsg.classList.add("is-error");
    return;
  }
  applyFormatOverride(layer, { xInt, xDec, zeroMode: fmtZeroMode.value });
});
fmtIntDec.addEventListener("keydown", (e) => { if (e.key === "Enter") fmtApplyBtn.click(); });
fmtAdvanced.addEventListener("toggle", () => {
  if (fmtAdvanced.open) requestAnimationFrame(() => fmtZeroMode.scrollIntoView({ block: "nearest" }));
});
fmtAutoBtn.addEventListener("click", () => {
  const layer = state.layers.find((l) => l.id === state.selectedId) || state.layers[0];
  if (layer && layer.doc && layer.doc.kind === "excellon") applyFormatOverride(layer, null);
});
scaleAlert.addEventListener("click", () => {
  const bad = state.layers.find((l) => l.visible && drillScaleIssue(l));
  if (!bad) return;
  state.selectedId = bad.id;
  $("details").open = true;
  renderLayerList();
  renderDetails();
  formatOverride.scrollIntoView({ block: "nearest" });
});

if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => scheduleRender()).observe(stage);
} else {
  window.addEventListener("resize", () => scheduleRender());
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

// Initialize theme tokens immediately (offline preview has no host handshake).
applyResolvedTheme(false);
void bootstrap();
