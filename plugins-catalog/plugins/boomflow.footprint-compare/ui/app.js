// BoomFlow WebUI plugin: boomflow.footprint-compare
// Runs inside an opaque sandboxed iframe (bfplugin://) with connect-src 'none'.
// Host communication goes exclusively through ./sdk.js (@boomflow/sdk).

import { bf } from "./sdk.js";
import { loadFilesSnapshot } from "./brd-loader.js";
import {
  DEFAULT_TOL_MM,
  SNAPSHOT_SCHEMA,
  STATUS_LABELS,
  compareLibraries,
  computePinDiff,
  snapshotSummary,
  validateSnapshot
} from "./compare.js";
import {
  LAYER_DEFS,
  alignedBBox,
  compileFootprint,
  defaultLayerVisibility,
  drawMiniThumbnail,
  makeFitView,
  makeSideBySideFitView,
  renderCompareCanvas,
  unionBBox
} from "./canvas.js";

const PREFS_KEY = "prefs";

const state = {
  oldSnap: null,
  newSnap: null,
  oldMeta: null,
  newMeta: null,
  result: null,
  selectedKey: null,
  statusFilter: "all",
  search: "",
  tolMm: DEFAULT_TOL_MM,
  mode: "overlay",
  alignMode: "origin",
  layerVis: defaultLayerVisibility(),
  showPinLabels: true,
  highlightDiff: true,
  overlaySameGray: false,
  blinkIntervalMs: 700,
  blinkPlaying: true,
  blinkShowOld: true,
  swipePos: 0.5,
  view: null,
  isDark: false,
  compiled: { key: null, old: null, new: null },
  compiledCache: new Map(),
  pinDiffCache: new Map(),
  thumbFps: new Map()
};

let blinkTimer = null;
let canvasRaf = 0;
let searchTimer = 0;
let thumbObserver = null;

function scheduleCanvasRender() {
  if (canvasRaf) return;
  canvasRaf = requestAnimationFrame(() => {
    canvasRaf = 0;
    renderCanvasOnly();
  });
}

const $ = (id) => document.getElementById(id);
const el = {
  pillHost: $("pill-host"),
  pillTheme: $("pill-theme"),
  pillStorage: $("pill-storage"),
  banner: $("banner"),
  fileOld: $("file-old"),
  fileNew: $("file-new"),
  oldFileName: $("old-file-name"),
  newFileName: $("new-file-name"),
  btnSample: $("btn-sample"),
  btnReset: $("btn-reset"),
  kpiRow: document.querySelector(".kpi-row"),
  kpiAdded: $("kpi-added"),
  kpiRemoved: $("kpi-removed"),
  kpiModified: $("kpi-modified"),
  kpiSame: $("kpi-same"),
  unindexedRow: $("unindexed-row"),
  kpiUnindexed: $("kpi-unindexed"),
  inputSearch: $("input-search"),
  filterTabs: $("filter-tabs"),
  aPath: $("a-path"),
  aStats: $("a-stats"),
  aGrid: $("a-grid"),
  aEmpty: $("a-empty"),
  bPath: $("b-path"),
  bStats: $("b-stats"),
  bGrid: $("b-grid"),
  bEmpty: $("b-empty"),
  modeTabs: $("mode-tabs"),
  btnSameGray: $("btn-same-gray"),
  blinkControls: $("blink-controls"),
  btnBlinkPlay: $("btn-blink-play"),
  blinkSpeed: $("blink-speed"),
  btnHoldA: $("btn-hold-a"),
  btnHoldB: $("btn-hold-b"),
  zoomLabel: $("zoom-label"),
  btnZoomOut: $("btn-zoom-out"),
  btnZoomIn: $("btn-zoom-in"),
  btnFit: $("btn-fit"),
  summaryBadge: $("summary-badge"),
  summaryName: $("summary-name"),
  summaryReason: $("summary-reason"),
  summaryDelta: $("summary-delta"),
  canvasWrap: $("canvas-wrap"),
  canvas: $("fp-canvas"),
  labelA: $("label-a"),
  labelB: $("label-b"),
  labelBlink: $("label-blink"),
  canvasEmpty: $("canvas-empty"),
  canvasEmptyText: $("canvas-empty-text"),
  inspName: $("insp-name"),
  inspBadge: $("insp-badge"),
  metaOldPins: $("meta-old-pins"),
  metaNewPins: $("meta-new-pins"),
  metaOldSize: $("meta-old-size"),
  metaNewSize: $("meta-new-size"),
  reasonsCount: $("reasons-count"),
  reasonsList: $("reasons-list"),
  btnLayersAll: $("btn-layers-all"),
  btnLayersDefault: $("btn-layers-default"),
  layerToggles: $("layer-toggles"),
  optPinLabels: $("opt-pin-labels"),
  alignTabs: $("align-tabs"),
  inputTol: $("input-tol"),
  pinStatOnlyOld: $("pin-stat-only-old"),
  pinStatChanged: $("pin-stat-changed"),
  pinStatSame: $("pin-stat-same"),
  pinDiffList: $("pin-diff-list")
};

function safeLog(level, message, details) {
  try {
    void bf.log(level, message, details).catch(() => {});
  } catch {
    /* host not connected */
  }
}

function showBanner(text, kind) {
  if (!text) {
    el.banner.className = "banner";
    el.banner.textContent = "";
    return;
  }
  el.banner.className = "banner show" + (kind ? " " + kind : "");
  el.banner.textContent = text;
}

// ---------------------------------------------------------------------------
// Demo sample snapshots
// ---------------------------------------------------------------------------

function padRect(w, h) {
  const hw = w / 2;
  const hh = h / 2;
  return [[[-hw, -hh], ["L", hw, -hh], ["L", hw, hh], ["L", -hw, hh]]];
}

function makeItem(name, extra) {
  return {
    id: name.toLowerCase(),
    name,
    nameKey: name.toLowerCase(),
    draPath: null,
    draSize: 1024,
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
    units: "mm",
    symbolType: "PACKAGE",
    widthMm: 0,
    heightMm: 0,
    bBoxMm: [0, 0, 0, 0],
    pinCount: 0,
    thCount: 0,
    smdCount: 0,
    mountType: "SMD",
    estimatedPitchMm: null,
    padstacks: [],
    missingPadstacks: [],
    hasPlaceBound: true,
    placeBoundHeightMax: null,
    placeBoundHeightMin: null,
    hasSilk: true,
    hasAssembly: true,
    hasRefDesSilk: true,
    hasRefDesAssy: true,
    hasSolderMask: true,
    hasPaste: true,
    silkOverPadCount: 0,
    missingMaskPinCount: 0,
    missingPastePinCount: 0,
    pathCount: 0,
    shapeCount: 0,
    textCount: 0,
    issues: [],
    preview: null,
    ...extra
  };
}

function makeChipDetail(name, pins, padW, padH, bb) {
  const padGeoms = { "0": padRect(padW, padH) };
  return {
    name,
    symbolType: "PACKAGE",
    sourceKind: "dra",
    units: "mm",
    heightMax: "0.55",
    heightMin: "0.45",
    bBox: bb,
    layers: ["ETCH/TOP", "SILKSCREEN_TOP", "ASSEMBLY_TOP"],
    textBlocks: [],
    padGeoms,
    pins: pins.map((p) => ({
      n: p.n,
      x: p.x,
      y: p.y,
      r: 0,
      ps: p.ps || "SMD_0603",
      th: !!p.th,
      p: { ET: "0", SMT: "0", PMT: "0" },
      h: null
    })),
    paths: [
      {
        l: "SILKSCREEN_TOP",
        s: [
          ["L", bb[0], bb[1], bb[2], bb[1], 0.12],
          ["L", bb[2], bb[1], bb[2], bb[3], 0.12],
          ["L", bb[2], bb[3], bb[0], bb[3], 0.12],
          ["L", bb[0], bb[3], bb[0], bb[1], 0.12]
        ]
      }
    ],
    shapes: [
      {
        l: "PLACE_BOUND_TOP",
        o: [
          ["L", bb[0] - 0.2, bb[1] - 0.2, bb[2] + 0.2, bb[1] - 0.2],
          ["L", bb[2] + 0.2, bb[1] - 0.2, bb[2] + 0.2, bb[3] + 0.2],
          ["L", bb[2] + 0.2, bb[3] + 0.2, bb[0] - 0.2, bb[3] + 0.2],
          ["L", bb[0] - 0.2, bb[3] + 0.2, bb[0] - 0.2, bb[1] - 0.2]
        ]
      }
    ],
    texts: [{ l: "SILKSCREEN_TOP", t: name, x: 0, y: bb[3] + 0.6, r: 0, j: "CENTER", m: true, h: 0.6, pw: 0.1, tb: "1" }]
  };
}

function makeSoicDetail(pin1Y, pin8Ps, width) {
  const pins = [];
  for (let i = 0; i < 4; i++) {
    pins.push({ n: String(i + 1), x: -width / 2 - 0.5, y: pin1Y - i * 1.27, ps: "SOIC_PAD" });
  }
  for (let i = 0; i < 4; i++) {
    pins.push({ n: String(8 - i), x: width / 2 + 0.5, y: -1.905 + i * 1.27, ps: i === 3 ? pin8Ps : "SOIC_PAD" });
  }
  const bb = [-(width / 2 + 1.0), -3.1, width / 2 + 1.0, 3.1];
  const detail = makeChipDetail("SOIC-8", pins, 0.65, 0.45, bb);
  detail.padGeoms["1"] = padRect(0.9, 0.55);
  detail.pins[7].p = { ET: "1", SMT: "1", PMT: "1" };
  detail.heightMax = "1.75";
  return detail;
}

function makeSot23Detail() {
  const pins = [
    { n: "1", x: -1.0, y: -0.95, ps: "SOT23_PAD" },
    { n: "2", x: -1.0, y: 0.95, ps: "SOT23_PAD" },
    { n: "3", x: 1.0, y: 0, ps: "SOT23_PAD" }
  ];
  const detail = makeChipDetail("Q_SOT23", pins, 0.6, 0.7, [-1.45, -1.2, 1.45, 1.2]);
  detail.heightMax = "1.0";
  return detail;
}

function buildSampleSnapshots() {
  const chipPins = [
    { n: "1", x: -0.5, y: 0 },
    { n: "2", x: 0.5, y: 0 }
  ];
  const sodPins = [
    { n: "1", x: -1.4, y: 0 },
    { n: "2", x: 1.4, y: 0 }
  ];
  const rDetail = makeChipDetail("R0402", chipPins, 0.55, 0.65, [-1.0, -0.6, 1.0, 0.6]);
  const oldItems = [
    {
      item: makeItem("R0402", { pinCount: 2, widthMm: 2.0, heightMm: 1.2, bBoxMm: [-1.0, -0.6, 1.0, 0.6] }),
      detail: rDetail
    },
    {
      item: makeItem("SOIC-8", { pinCount: 8, widthMm: 6.0, heightMm: 6.2, bBoxMm: [-4.0, -3.1, 4.0, 3.1] }),
      detail: makeSoicDetail(1.905, "SOIC_PAD", 3.9)
    },
    {
      item: makeItem("D_SOD123", { pinCount: 2, widthMm: 3.6, heightMm: 1.8, bBoxMm: [-1.8, -0.9, 1.8, 0.9] }),
      detail: makeChipDetail("D_SOD123", sodPins, 0.9, 1.1, [-1.8, -0.9, 1.8, 0.9])
    },
    {
      item: makeItem("Q_SOT23", { pinCount: 3, widthMm: 2.9, heightMm: 2.4, bBoxMm: [-1.45, -1.2, 1.45, 1.2] }),
      detail: makeSot23Detail()
    }
  ];
  const cPins = [
    { n: "1", x: -0.75, y: 0 },
    { n: "2", x: 0.75, y: 0 }
  ];
  const newItems = [
    {
      item: makeItem("R0402", { pinCount: 2, widthMm: 2.0, heightMm: 1.2, bBoxMm: [-1.0, -0.6, 1.0, 0.6] }),
      detail: rDetail
    },
    {
      item: makeItem("SOIC-8", { pinCount: 8, widthMm: 6.2, heightMm: 6.2, bBoxMm: [-4.1, -3.1, 4.1, 3.1] }),
      detail: makeSoicDetail(2.055, "SOIC_PAD_BIG", 4.1)
    },
    {
      item: makeItem("C0603", { pinCount: 2, widthMm: 2.6, heightMm: 1.4, bBoxMm: [-1.3, -0.7, 1.3, 0.7] }),
      detail: makeChipDetail("C0603", cPins, 0.7, 0.8, [-1.3, -0.7, 1.3, 0.7])
    },
    {
      item: makeItem("Q_SOT23", { pinCount: 3, widthMm: 2.9, heightMm: 2.4, bBoxMm: [-1.45, -1.2, 1.45, 1.2] }),
      detail: makeSot23Detail()
    }
  ];
  const base = {
    schema: SNAPSHOT_SCHEMA,
    exportedAtMs: 1767225600000,
    toolVersion: "1.0.0",
    itemCount: 4,
    detailCount: 3
  };
  return {
    oldSnap: { ...base, libraryPath: "demo/old_library", items: oldItems },
    newSnap: { ...base, libraryPath: "demo/new_library", items: newItems }
  };
}

// ---------------------------------------------------------------------------
// Snapshot loading & compare
// ---------------------------------------------------------------------------

function isBrdName(name) {
  return typeof name === "string" && name.trim().toLowerCase().endsWith(".brd");
}

function isDraName(name) {
  return typeof name === "string" && name.trim().toLowerCase().endsWith(".dra");
}

function applySnapshot(side, raw, fileName) {
  const check = validateSnapshot(raw);
  if (!check.ok) {
    showBanner((side === "old" ? "旧库" : "新库") + "快照无效：" + check.error, "error");
    return false;
  }
  const meta = snapshotSummary(raw);
  if (side === "old") {
    state.oldSnap = raw;
    state.oldMeta = meta;
    el.oldFileName.textContent = fileName + "（" + meta.itemCount + " 个封装）";
    el.oldFileName.classList.add("loaded");
  } else {
    state.newSnap = raw;
    state.newMeta = meta;
    el.newFileName.textContent = fileName + "（" + meta.itemCount + " 个封装）";
    el.newFileName.classList.add("loaded");
  }
  showBanner("");
  return true;
}

function emptySnapshot() {
  return { schema: SNAPSHOT_SCHEMA, items: [] };
}

function recompute() {
  state.thumbFps.clear();
  state.compiledCache.clear();
  state.pinDiffCache.clear();
  state.compiled = { key: null, old: null, new: null };
  if (!state.oldSnap && !state.newSnap) {
    state.result = null;
    state.selectedKey = null;
    state.view = null;
    stopBlink();
    renderAll();
    return;
  }
  const oldSnap = state.oldSnap || emptySnapshot();
  const newSnap = state.newSnap || emptySnapshot();
  const result = compareLibraries(oldSnap, newSnap, state.tolMm);
  state.result = result;
  const exists = state.selectedKey && result.items.some((it) => it.nameKey === state.selectedKey);
  if (!exists) {
    const priority = ["modified", "added", "removed", "unindexed", "same"];
    state.selectedKey = null;
    for (const st of priority) {
      const hit = result.items.find((it) => it.status === st);
      if (hit) {
        state.selectedKey = hit.nameKey;
        break;
      }
    }
  }
  state.view = null;
  renderAll();
}

function selectedItem() {
  if (!state.result || !state.selectedKey) return null;
  return state.result.items.find((it) => it.nameKey === state.selectedKey) || null;
}

function visibleItems() {
  const r = state.result;
  if (!r) return [];
  const q = state.search.trim().toLowerCase();
  return r.items.filter((it) => {
    if (state.statusFilter !== "all" && it.status !== state.statusFilter) return false;
    if (q && !it.name.toLowerCase().includes(q)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Rendering: KPI + workspaces
// ---------------------------------------------------------------------------

function renderKpis() {
  const r = state.result;
  el.kpiAdded.textContent = String(r ? r.added : 0);
  el.kpiRemoved.textContent = String(r ? r.removed : 0);
  el.kpiModified.textContent = String(r ? r.modified : 0);
  el.kpiSame.textContent = String(r ? r.same : 0);
  el.kpiUnindexed.textContent = String(r ? r.unindexed : 0);
  el.unindexedRow.hidden = !r || r.unindexed <= 0;
  el.unindexedRow.classList.toggle("active", state.statusFilter === "unindexed");
  if (el.kpiRow) {
    el.kpiRow.querySelectorAll(".kpi").forEach((btn) => {
      btn.classList.toggle("active", state.statusFilter === btn.dataset.kpi);
    });
  }
  el.filterTabs.querySelectorAll(".tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.status === state.statusFilter);
  });
}

function compiledFor(side, key, detail) {
  const cacheKey = side + ":" + key;
  if (state.compiledCache.has(cacheKey)) return state.compiledCache.get(cacheKey);
  const fp = detail ? compileFootprint(detail) : null;
  state.compiledCache.set(cacheKey, fp);
  return fp;
}

function thumbFp(side, key, detail) {
  return compiledFor(side, key, detail);
}

function observeThumb(card, canvas, fp) {
  if (!fp || !canvas) return;
  if (typeof IntersectionObserver === "undefined") {
    drawMiniThumbnail(canvas, fp, state.isDark);
    return;
  }
  if (!thumbObserver) {
    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          const c = en.target;
          thumbObserver.unobserve(c);
          if (c._thumbCanvas && c._thumbFp) drawMiniThumbnail(c._thumbCanvas, c._thumbFp, state.isDark);
        }
      },
      { rootMargin: "120px" }
    );
  }
  thumbObserver.observe(card);
}

function selectCard(card, opts) {
  if (!card) return;
  state.selectedKey = card.dataset.key;
  state.view = null;
  for (const c of document.querySelectorAll(".fp-card.selected")) c.classList.remove("selected");
  card.classList.add("selected");
  renderInspectorPanel();
  renderCanvasOnly();
  if (opts && opts.focus) {
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest" });
  }
}

function bindGridKeyboard(gridEl) {
  if (!gridEl) return;
  gridEl.addEventListener("keydown", (ev) => {
    const deltaMap = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -2, ArrowDown: 2 };
    if (!(ev.key in deltaMap)) return;
    const cards = Array.from(gridEl.querySelectorAll(".fp-card"));
    if (cards.length === 0) return;
    ev.preventDefault();
    let current = cards.indexOf(document.activeElement);
    if (current < 0) current = cards.findIndex((c) => c.classList.contains("selected"));
    if (current < 0) current = 0;
    const next = Math.min(cards.length - 1, Math.max(0, current + deltaMap[ev.key]));
    const target = cards[next];
    if (target && (next !== current || !target.classList.contains("selected"))) {
      selectCard(target, { focus: true });
    }
  });
}

function buildCard(it, side) {
  const item = side === "old" ? it.oldItem : it.newItem;
  const detail = side === "old" ? it.oldDetail : it.newDetail;
  const card = document.createElement("button");
  card.type = "button";
  card.className = "fp-card status-" + it.status + (it.nameKey === state.selectedKey ? " selected" : "");
  card.dataset.key = it.nameKey;

  const thumbWrap = document.createElement("div");
  thumbWrap.className = "fp-card-thumb";
  const fp = thumbFp(side, it.nameKey, detail);
  if (fp) {
    const cv = document.createElement("canvas");
    thumbWrap.appendChild(cv);
    card.appendChild(thumbWrap);
    card._thumbCanvas = cv;
    card._thumbFp = fp;
    observeThumb(card, cv, fp);
  } else {
    const empty = document.createElement("div");
    empty.className = "fp-card-thumb-empty";
    empty.textContent = detail ? "无预览" : "未提取预览";
    thumbWrap.appendChild(empty);
    card.appendChild(thumbWrap);
  }

  const chip = document.createElement("span");
  chip.className = "fp-card-chip chip-" + it.status;
  chip.textContent = STATUS_LABELS[it.status] || it.status;
  thumbWrap.appendChild(chip);

  const name = document.createElement("div");
  name.className = "fp-card-name";
  name.textContent = it.name;
  card.appendChild(name);

  const meta = document.createElement("div");
  meta.className = "fp-card-meta";
  const pins = item && typeof item.pinCount === "number" ? item.pinCount : 0;
  const w = item && typeof item.widthMm === "number" ? item.widthMm.toFixed(2) : "0.00";
  const h = item && typeof item.heightMm === "number" ? item.heightMm.toFixed(2) : "0.00";
  meta.textContent = pins + " 脚 · " + w + "×" + h + " mm";
  card.appendChild(meta);

  card.addEventListener("click", () => {
    selectCard(card, { focus: false });
  });
  return card;
}

function renderWorkspaceSide(side, gridEl, statsEl, pathEl, emptyEl) {
  const snap = side === "old" ? state.oldSnap : state.newSnap;
  const meta = side === "old" ? state.oldMeta : state.newMeta;
  const items = visibleItems().filter((it) => (side === "old" ? !!it.oldItem : !!it.newItem));
  gridEl.innerHTML = "";
  if (!snap) {
    pathEl.textContent = "未加载";
    statsEl.textContent = "共 0 个 · 已提取 0 · 未提取 0";
    emptyEl.style.display = "block";
    emptyEl.textContent = side === "old" ? "加载旧库 .dra（可多选）/ .brd / JSON 后显示卡片" : "加载新库 .dra（可多选）/ .brd / JSON 后显示卡片";
    return;
  }
  const pathText = meta && meta.libraryPath ? meta.libraryPath : side === "old" ? "旧库快照" : "新库快照";
  pathEl.textContent = pathText;
  pathEl.title = pathText;
  const total = items.length;
  let indexed = 0;
  for (const it of items) {
    const detail = side === "old" ? it.oldDetail : it.newDetail;
    const item = side === "old" ? it.oldItem : it.newItem;
    if (detail && item && item.indexed !== false && !item.loadError) indexed++;
  }
  statsEl.textContent = "共 " + total + " 个 · 已提取 " + indexed + " · 未提取 " + (total - indexed);
  if (items.length === 0) {
    emptyEl.style.display = "block";
    emptyEl.textContent = state.result ? "当前筛选条件下没有封装" : "加载中…";
    return;
  }
  emptyEl.style.display = "none";
  const frag = document.createDocumentFragment();
  for (const it of items) {
    frag.appendChild(buildCard(it, side));
  }
  gridEl.appendChild(frag);
}

function renderWorkspaces() {
  renderWorkspaceSide("old", el.aGrid, el.aStats, el.aPath, el.aEmpty);
  renderWorkspaceSide("new", el.bGrid, el.bStats, el.bPath, el.bEmpty);
}

// ---------------------------------------------------------------------------
// Rendering: summary / inspector / canvas
// ---------------------------------------------------------------------------

function ensureCompiled(item) {
  if (!item) return { oldFp: null, newFp: null, pinDiff: null };
  const oldFp = item.oldDetail ? compiledFor("old", item.nameKey, item.oldDetail) : null;
  const newFp = item.newDetail ? compiledFor("new", item.nameKey, item.newDetail) : null;
  let pinDiff = null;
  if (item.oldDetail && item.newDetail) {
    const pk = item.nameKey + "|" + state.tolMm;
    if (state.pinDiffCache.has(pk)) {
      pinDiff = state.pinDiffCache.get(pk);
    } else {
      pinDiff = computePinDiff(item.oldDetail, item.newDetail, state.tolMm, item.oldItem, item.newItem);
      state.pinDiffCache.set(pk, pinDiff);
    }
  }
  return { oldFp, newFp, pinDiff };
}

function renderSummary(item, pinDiff) {
  if (!state.result) {
    el.summaryBadge.hidden = true;
    el.summaryName.textContent = "请加载旧库 / 新库（.dra 可多选 / .brd 单选 / JSON）后开始对比";
    el.summaryReason.textContent = "";
    el.summaryDelta.textContent = "";
    return;
  }
  if (!item) {
    el.summaryBadge.hidden = true;
    el.summaryName.textContent = "请选择封装";
    el.summaryReason.textContent = "";
    el.summaryDelta.textContent = "";
    return;
  }
  el.summaryBadge.hidden = false;
  el.summaryBadge.className = "badge badge-" + item.status;
  el.summaryBadge.textContent = STATUS_LABELS[item.status] || item.status;
  el.summaryName.textContent = item.name;
  if (item.status === "modified") {
    el.summaryReason.textContent =
      (item.reasons[0] || "") + (item.reasons.length > 1 ? " 等 " + item.reasons.length + " 项差异" : "");
  } else if (item.status === "same") {
    el.summaryReason.textContent = "新旧封装几何一致";
  } else {
    el.summaryReason.textContent = item.reasons[0] || "";
  }
  if (pinDiff && (Math.abs(pinDiff.deltaWMm) > 1e-6 || Math.abs(pinDiff.deltaHMm) > 1e-6)) {
    const fmt = (v) => (v >= 0 ? "+" : "") + v.toFixed(2);
    el.summaryDelta.textContent = "ΔW " + fmt(pinDiff.deltaWMm) + " · ΔH " + fmt(pinDiff.deltaHMm) + " mm";
  } else {
    el.summaryDelta.textContent = "";
  }
}

function renderInspector(item, pinDiff) {
  if (!item) {
    el.inspName.textContent = "未选择";
    el.inspBadge.hidden = true;
    el.metaOldPins.textContent = "—";
    el.metaNewPins.textContent = "—";
    el.metaOldSize.textContent = "—";
    el.metaNewSize.textContent = "—";
    el.reasonsCount.textContent = "0";
    el.reasonsList.innerHTML = "";
    el.pinStatOnlyOld.textContent = "0";
    el.pinStatChanged.textContent = "0";
    el.pinStatSame.textContent = "0";
    el.pinDiffList.innerHTML = '<div class="pin-empty">选择封装后显示引脚差异</div>';
    return;
  }
  el.inspName.textContent = item.name;
  el.inspBadge.hidden = false;
  el.inspBadge.className = "badge badge-" + item.status;
  el.inspBadge.textContent = STATUS_LABELS[item.status] || item.status;

  el.metaOldPins.textContent = item.oldItem ? String(item.oldPinCount) : "—";
  el.metaNewPins.textContent = item.newItem ? String(item.newPinCount) : "—";
  el.metaOldSize.textContent = item.oldItem
    ? item.oldWidthMm.toFixed(2) + " × " + item.oldHeightMm.toFixed(2) + " mm"
    : "—";
  el.metaNewSize.textContent = item.newItem
    ? item.newWidthMm.toFixed(2) + " × " + item.newHeightMm.toFixed(2) + " mm"
    : "—";

  const reasons = item.reasons || [];
  el.reasonsCount.textContent = String(reasons.length);
  el.reasonsList.innerHTML = "";
  if (reasons.length === 0) {
    const li = document.createElement("li");
    li.className = "reason-item reason-same";
    li.innerHTML = '<span class="reason-dot"></span><span>新旧封装几何一致</span>';
    el.reasonsList.appendChild(li);
  } else {
    for (const text of reasons) {
      const li = document.createElement("li");
      li.className = "reason-item reason-" + item.status;
      const dot = document.createElement("span");
      dot.className = "reason-dot";
      const span = document.createElement("span");
      span.textContent = text;
      li.appendChild(dot);
      li.appendChild(span);
      el.reasonsList.appendChild(li);
    }
  }

  el.pinDiffList.innerHTML = "";
  if (!pinDiff) {
    el.pinStatOnlyOld.textContent = "0";
    el.pinStatChanged.textContent = "0";
    el.pinStatSame.textContent = "0";
    const empty = document.createElement("div");
    empty.className = "pin-empty";
    empty.textContent = "需要新旧双方均有几何数据";
    el.pinDiffList.appendChild(empty);
    return;
  }
  const onlyOldCount = pinDiff.onlyPinIdxA.length;
  const onlyNewCount = pinDiff.onlyPinIdxB.length;
  const changedCount = pinDiff.changedPinIdxA.length;
  const sameCount = pinDiff.samePinIdxA.length;
  el.pinStatOnlyOld.textContent = String(onlyOldCount + onlyNewCount);
  el.pinStatChanged.textContent = String(changedCount);
  el.pinStatSame.textContent = String(sameCount);

  const subLabels = { moved: "位置偏移", rotated: "旋转变化", pad: "焊盘变化", type: "TH/SMD 变化", removed: "仅旧库", added: "仅新库" };
  let shown = 0;
  for (const entry of pinDiff.entries) {
    if (entry.kind === "same") continue;
    if (shown >= 60) break;
    shown++;
    const row = document.createElement("div");
    row.className = "pin-row pin-" + entry.kind;
    const num = document.createElement("span");
    num.className = "pin-row-num";
    num.textContent = "引脚 " + entry.num;
    const kind = document.createElement("span");
    kind.className = "pin-row-kind";
    kind.textContent = subLabels[entry.subKind] || entry.subKind;
    row.appendChild(num);
    row.appendChild(kind);
    el.pinDiffList.appendChild(row);
  }
  if (shown === 0) {
    const empty = document.createElement("div");
    empty.className = "pin-empty";
    empty.textContent = "引脚完全一致";
    el.pinDiffList.appendChild(empty);
  }
}

function renderLayerToggles(oldFp, newFp) {
  el.layerToggles.innerHTML = "";
  for (const def of LAYER_DEFS) {
    const label = document.createElement("label");
    label.className = "layer-toggle";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !!state.layerVis[def.id];
    input.addEventListener("change", () => {
      state.layerVis[def.id] = input.checked;
      persistPrefs();
      renderCanvasPanel();
    });
    const swatch = document.createElement("span");
    swatch.className = "layer-swatch";
    swatch.style.background = def.swatch;
    const text = document.createElement("span");
    text.className = "layer-label";
    text.textContent = def.label;
    const count = document.createElement("span");
    count.className = "layer-count";
    const oc = oldFp && oldFp.counts ? oldFp.counts[def.id] || 0 : 0;
    const nc = newFp && newFp.counts ? newFp.counts[def.id] || 0 : 0;
    count.textContent = oc + "/" + nc;
    label.appendChild(input);
    label.appendChild(swatch);
    label.appendChild(text);
    label.appendChild(count);
    el.layerToggles.appendChild(label);
  }
}

function setTagVisibility() {
  const item = selectedItem();
  const hasBoth = !!(item && item.oldDetail && item.newDetail);
  const mode = state.mode;
  el.labelA.hidden = !(hasBoth && (mode === "swipe" || mode === "side-by-side"));
  el.labelB.hidden = !(hasBoth && (mode === "swipe" || mode === "side-by-side"));
  el.labelBlink.hidden = !(item && mode === "blink" && (item.oldDetail || item.newDetail));
  if (!el.labelBlink.hidden) {
    let text = state.blinkShowOld ? "当前：A 旧库" : "当前：B 新库";
    if (!state.blinkPlaying) text = state.blinkShowOld ? "定格 A" : "定格 B";
    if (!item.oldDetail) text = "当前：B 新库";
    else if (!item.newDetail) text = "当前：A 旧库";
    el.labelBlink.textContent = text;
  }
}

function currentBBox(oldFp, newFp) {
  return unionBBox(alignedBBox(oldFp, state.alignMode), alignedBBox(newFp, state.alignMode));
}

function ensureView(oldFp, newFp, w, h) {
  if (state.mode === "side-by-side") {
    return makeSideBySideFitView(w, h, oldFp, newFp, state.alignMode);
  }
  return makeFitView(w, h, currentBBox(oldFp, newFp));
}

function fitScaleFor(oldFp, newFp) {
  const w = el.canvas.clientWidth || 600;
  const h = el.canvas.clientHeight || 400;
  return ensureView(oldFp, newFp, w, h).scale;
}

function updateZoomLabel(oldFp, newFp) {
  if (!state.view) {
    el.zoomLabel.textContent = "100%";
    return;
  }
  const base = fitScaleFor(oldFp, newFp);
  el.zoomLabel.textContent = Math.round((state.view.scale / base) * 100) + "%";
}

function renderCanvasOnly() {
  const item = selectedItem();
  const { oldFp, newFp, pinDiff } = ensureCompiled(item);
  setTagVisibility();
  const hasAny = !!(oldFp || newFp);
  el.canvasEmpty.hidden = hasAny;
  if (!hasAny) {
    if (!state.result) {
      el.canvasEmptyText.textContent = "请导入旧库 / 新库快照 JSON 后开始对比";
    } else if (!item) {
      el.canvasEmptyText.textContent = "请选择封装";
    } else {
      el.canvasEmptyText.textContent = "该封装尚未提取几何数据";
    }
  }
  const w = el.canvas.clientWidth || 600;
  const h = el.canvas.clientHeight || 400;
  if (!state.view && state.mode !== "swipe" && state.mode !== "blink" && hasAny) {
    state.view = ensureView(oldFp, newFp, w, h);
  }
  renderCompareCanvas(el.canvas, {
    isDark: state.isDark,
    mode: state.mode,
    layerVis: state.layerVis,
    showPinLabels: state.showPinLabels,
    highlightMap: state.highlightDiff ? pinDiff : null,
    sameGray: state.overlaySameGray,
    alignMode: state.alignMode,
    view: state.view,
    oldFp,
    newFp,
    swipePos: state.swipePos,
    blinkShowOld: state.blinkShowOld
  });
  updateZoomLabel(oldFp, newFp);
}

function renderInspectorPanel() {
  const item = selectedItem();
  const { oldFp, newFp, pinDiff } = ensureCompiled(item);
  renderSummary(item, pinDiff);
  renderInspector(item, pinDiff);
  renderLayerToggles(oldFp, newFp);
}

function renderCanvasPanel() {
  renderInspectorPanel();
  renderCanvasOnly();
}

function renderSelection() {
  renderCanvasPanel();
}

function renderAll() {
  renderKpis();
  renderWorkspaces();
  renderCanvasPanel();
  updateModeControls();
}

// ---------------------------------------------------------------------------
// Modes / blink / swipe
// ---------------------------------------------------------------------------

function updateModeControls() {
  el.modeTabs.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === state.mode));
  el.btnSameGray.hidden = state.mode === "only-diff";
  el.btnSameGray.setAttribute("aria-pressed", state.overlaySameGray ? "true" : "false");
  el.blinkControls.hidden = state.mode !== "blink";
  el.btnBlinkPlay.textContent = state.blinkPlaying ? "暂停" : "播放";
  el.blinkSpeed.querySelectorAll(".seg").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.ms) === state.blinkIntervalMs);
  });
  if (state.mode === "blink") startBlink();
  else stopBlink();
}

function stopBlink() {
  if (blinkTimer) {
    clearInterval(blinkTimer);
    blinkTimer = null;
  }
}

function startBlink() {
  stopBlink();
  if (state.mode !== "blink" || !state.blinkPlaying) return;
  blinkTimer = setInterval(() => {
    state.blinkShowOld = !state.blinkShowOld;
    scheduleCanvasRender();
  }, state.blinkIntervalMs);
}

function zoomBy(factor) {
  const item = selectedItem();
  const { oldFp, newFp } = ensureCompiled(item);
  if (!oldFp && !newFp) return;
  const w = el.canvas.clientWidth || 600;
  const h = el.canvas.clientHeight || 400;
  if (!state.view) {
    state.view = ensureView(oldFp, newFp, w, h);
  }
  const cx = w / 2;
  const cy = h / 2;
  const nextScale = Math.min(5000, Math.max(2, state.view.scale * factor));
  const k = nextScale / state.view.scale;
  state.view.tx = cx - (cx - state.view.tx) * k;
  state.view.ty = cy - (cy - state.view.ty) * k;
  state.view.scale = nextScale;
  renderCanvasOnly();
}

function resetFit() {
  const item = selectedItem();
  const { oldFp, newFp } = ensureCompiled(item);
  if (!oldFp && !newFp) return;
  state.view = null;
  renderCanvasOnly();
}

// ---------------------------------------------------------------------------
// Prefs & theme
// ---------------------------------------------------------------------------

let prefsTimer = null;
function persistPrefs() {
  if (prefsTimer) clearTimeout(prefsTimer);
  prefsTimer = setTimeout(async () => {
    try {
      await bf.storage.set(PREFS_KEY, {
        tolMm: state.tolMm,
        mode: state.mode,
        alignMode: state.alignMode,
        layerVis: state.layerVis,
        showPinLabels: state.showPinLabels,
        overlaySameGray: state.overlaySameGray,
        blinkIntervalMs: state.blinkIntervalMs
      });
    } catch {
      /* storage unavailable outside host */
    }
  }, 300);
}

async function loadPrefs() {
  try {
    const raw = await bf.storage.get(PREFS_KEY);
    const prefs = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!prefs || typeof prefs !== "object") return;
    if (typeof prefs.tolMm === "number" && isFinite(prefs.tolMm)) state.tolMm = prefs.tolMm;
    if (["overlay", "only-diff", "swipe", "blink", "side-by-side"].includes(prefs.mode)) state.mode = prefs.mode;
    if (["origin", "center", "pin1"].includes(prefs.alignMode)) state.alignMode = prefs.alignMode;
    if (prefs.layerVis && typeof prefs.layerVis === "object") {
      for (const def of LAYER_DEFS) {
        if (typeof prefs.layerVis[def.id] === "boolean") state.layerVis[def.id] = prefs.layerVis[def.id];
      }
    }
    if (typeof prefs.showPinLabels === "boolean") state.showPinLabels = prefs.showPinLabels;
    if (typeof prefs.overlaySameGray === "boolean") state.overlaySameGray = prefs.overlaySameGray;
    if ([1200, 700, 350].includes(prefs.blinkIntervalMs)) state.blinkIntervalMs = prefs.blinkIntervalMs;
  } catch {
    /* defaults */
  }
}

function syncControlsFromState() {
  el.inputTol.value = String(state.tolMm);
  el.optPinLabels.checked = state.showPinLabels;
  el.inputSearch.value = state.search;
  el.alignTabs.querySelectorAll(".seg").forEach((b) => b.classList.toggle("active", b.dataset.align === state.alignMode));
  el.filterTabs.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.status === state.statusFilter));
  updateModeControls();
}

function detectDark() {
  if (document.documentElement.classList.contains("dark")) return true;
  if (document.documentElement.getAttribute("data-theme") === "dark") return true;
  try {
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}

function applyTheme(theme) {
  const hasTheme = theme && typeof theme === "object";
  const rootDark =
    document.documentElement.classList.contains("dark") ||
    document.documentElement.getAttribute("data-theme") === "dark";
  let mode;
  if (hasTheme && theme.mode === "dark") mode = "dark";
  else if (rootDark) mode = "dark";
  else if (hasTheme && theme.mode === "light") mode = "light";
  else mode = detectDark() ? "dark" : "light";
  state.isDark = mode === "dark";
  document.documentElement.classList.toggle("dark", state.isDark);
  const vars = hasTheme && theme.vars && typeof theme.vars === "object" ? theme.vars : {};
  for (const key of Object.keys(vars)) {
    if (key.startsWith("--") && typeof vars[key] === "string") {
      document.documentElement.style.setProperty(key, vars[key]);
    }
  }
  el.pillTheme.textContent = mode + " · " + (hasTheme ? theme.style || theme.name || "boomflow" : "boomflow");
  renderWorkspaces();
  renderCanvasPanel();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function bindFileInput(input, side) {
  input.addEventListener("change", async () => {
    const files = Array.from(input.files || []);
    if (files.length === 0) return;
    const label = side === "old" ? "旧库" : "新库";
    try {
      const allParsable = files.every((f) => isBrdName(f.name) || isDraName(f.name));
      if (allParsable) {
        if (files.some((f) => isBrdName(f.name)) && files.length > 1) {
          showBanner(".brd 单板仅支持单选；可单独选择 1 个 .brd，或改选多个 .dra 合并对比", "error");
          return;
        }
        input.disabled = true;
        showBanner("正在解析 " + files.length + " 个文件 …", "info");
        await new Promise((r) => setTimeout(r, 30));
        const raw = await loadFilesSnapshot(files, (msg) => showBanner(msg, "info"));
        const names = files.map((f) => f.name).join(" + ");
        if (applySnapshot(side, raw, names)) {
          recompute();
          safeLog("info", "Loaded footprint files", { side, files: files.length, items: raw.itemCount });
          showBanner(label + "已加载：" + names + "（" + raw.itemCount + " 个封装）", "ok");
        }
        return;
      }
      if (files.length > 1) {
        showBanner("JSON 快照仅支持单选，请单独选择 .json 或只选 .brd/.dra 文件", "error");
        return;
      }
      const file = files[0];
      const raw = JSON.parse(await file.text());
      if (applySnapshot(side, raw, file.name)) {
        recompute();
        safeLog("info", "Loaded footprint snapshot", { side, file: file.name });
      }
    } catch (err) {
      showBanner("读取失败：" + (err && err.message ? err.message : String(err)), "error");
    } finally {
      input.disabled = false;
      input.value = "";
    }
  });
}

function bindCanvasInteractions() {
  el.canvas.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      zoomBy(ev.deltaY < 0 ? 1.12 : 1 / 1.12);
    },
    { passive: false }
  );
  el.canvas.addEventListener("dblclick", () => resetFit());

  let dragging = null;
  el.canvas.addEventListener("pointerdown", (ev) => {
    const rect = el.canvas.getBoundingClientRect();
    const x = ev.clientX - rect.left;
    if (state.mode === "swipe") {
      const splitX = rect.width * state.swipePos;
      if (Math.abs(x - splitX) <= 14) {
        dragging = { type: "swipe" };
        el.canvas.setPointerCapture(ev.pointerId);
        return;
      }
    }
    const item = selectedItem();
    const { oldFp, newFp } = ensureCompiled(item);
    if (!oldFp && !newFp) return;
    if (!state.view) {
      state.view = ensureView(oldFp, newFp, rect.width, rect.height);
    }
    dragging = { type: "pan", x: ev.clientX, y: ev.clientY, tx: state.view.tx, ty: state.view.ty };
    el.canvas.setPointerCapture(ev.pointerId);
  });
  el.canvas.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    if (dragging.type === "swipe") {
      const rect = el.canvas.getBoundingClientRect();
      state.swipePos = Math.min(1, Math.max(0, (ev.clientX - rect.left) / Math.max(1, rect.width)));
      scheduleCanvasRender();
      return;
    }
    if (!state.view) return;
    state.view.tx = dragging.tx + (ev.clientX - dragging.x);
    state.view.ty = dragging.ty + (ev.clientY - dragging.y);
    scheduleCanvasRender();
  });
  const endDrag = () => {
    dragging = null;
  };
  el.canvas.addEventListener("pointerup", endDrag);
  el.canvas.addEventListener("pointercancel", endDrag);
}

function bindEvents() {
  bindFileInput(el.fileOld, "old");
  bindFileInput(el.fileNew, "new");
  bindCanvasInteractions();

  if (el.kpiRow) {
    el.kpiRow.addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-kpi]");
      if (!btn) return;
      const st = btn.dataset.kpi;
      state.statusFilter = state.statusFilter === st ? "all" : st;
      renderKpis();
      renderWorkspaces();
    });
  }
  el.unindexedRow.addEventListener("click", () => {
    state.statusFilter = state.statusFilter === "unindexed" ? "all" : "unindexed";
    renderKpis();
    renderWorkspaces();
  });
  el.filterTabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-status]");
    if (!btn) return;
    state.statusFilter = btn.dataset.status;
    renderKpis();
    renderWorkspaces();
  });
  el.inputSearch.addEventListener("input", () => {
    state.search = el.inputSearch.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => renderWorkspaces(), 120);
  });

  el.modeTabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-mode]");
    if (!btn) return;
    state.mode = btn.dataset.mode;
    state.view = null;
    state.blinkShowOld = true;
    state.blinkPlaying = true;
    updateModeControls();
    persistPrefs();
    renderCanvasPanel();
  });
  el.btnSameGray.addEventListener("click", () => {
    state.overlaySameGray = !state.overlaySameGray;
    el.btnSameGray.setAttribute("aria-pressed", state.overlaySameGray ? "true" : "false");
    persistPrefs();
    renderCanvasOnly();
  });
  el.btnBlinkPlay.addEventListener("click", () => {
    state.blinkPlaying = !state.blinkPlaying;
    updateModeControls();
    setTagVisibility();
  });
  el.blinkSpeed.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-ms]");
    if (!btn) return;
    state.blinkIntervalMs = Number(btn.dataset.ms);
    persistPrefs();
    updateModeControls();
  });
  el.btnHoldA.addEventListener("click", () => {
    state.blinkPlaying = false;
    state.blinkShowOld = true;
    updateModeControls();
    renderCanvasOnly();
  });
  el.btnHoldB.addEventListener("click", () => {
    state.blinkPlaying = false;
    state.blinkShowOld = false;
    updateModeControls();
    renderCanvasOnly();
  });

  el.btnZoomOut.addEventListener("click", () => zoomBy(1 / 1.25));
  el.btnZoomIn.addEventListener("click", () => zoomBy(1.25));
  el.btnFit.addEventListener("click", () => resetFit());

  el.btnLayersAll.addEventListener("click", () => {
    for (const def of LAYER_DEFS) state.layerVis[def.id] = true;
    persistPrefs();
    renderCanvasOnly();
  });
  el.btnLayersDefault.addEventListener("click", () => {
    state.layerVis = defaultLayerVisibility();
    persistPrefs();
    renderCanvasOnly();
  });
  el.optPinLabels.addEventListener("change", () => {
    state.showPinLabels = el.optPinLabels.checked;
    persistPrefs();
    renderCanvasPanel();
  });
  el.alignTabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-align]");
    if (!btn) return;
    state.alignMode = btn.dataset.align;
    state.view = null;
    el.alignTabs.querySelectorAll(".seg").forEach((b) => b.classList.toggle("active", b === btn));
    persistPrefs();
    renderCanvasOnly();
  });
  el.inputTol.addEventListener("change", () => {
    let v = Number(el.inputTol.value);
    if (!isFinite(v) || v <= 0) v = DEFAULT_TOL_MM;
    v = Math.min(1, Math.max(0.0001, v));
    state.tolMm = v;
    el.inputTol.value = String(v);
    persistPrefs();
    recompute();
  });

  el.btnSample.addEventListener("click", () => {
    const sample = buildSampleSnapshots();
    state.oldSnap = sample.oldSnap;
    state.newSnap = sample.newSnap;
    state.oldMeta = snapshotSummary(sample.oldSnap);
    state.newMeta = snapshotSummary(sample.newSnap);
    el.oldFileName.textContent = "示例旧库（" + state.oldMeta.itemCount + " 个封装）";
    el.newFileName.textContent = "示例新库（" + state.newMeta.itemCount + " 个封装）";
    el.oldFileName.classList.add("loaded");
    el.newFileName.classList.add("loaded");
    state.selectedKey = null;
    showBanner("已加载内置示例快照：R0402 一致、SOIC-8 变更、C0603 新增、D_SOD123 删除、Q_SOT23 一致", "ok");
    recompute();
  });

  el.btnReset.addEventListener("click", () => {
    state.oldSnap = null;
    state.newSnap = null;
    state.oldMeta = null;
    state.newMeta = null;
    state.result = null;
    state.selectedKey = null;
    state.view = null;
    state.compiled = { key: null, old: null, new: null };
    state.thumbFps.clear();
    state.compiledCache.clear();
    state.pinDiffCache.clear();
    el.oldFileName.textContent = "未加载旧库";
    el.newFileName.textContent = "未加载新库";
    el.oldFileName.classList.remove("loaded");
    el.newFileName.classList.remove("loaded");
    showBanner("");
    stopBlink();
    renderAll();
  });

  bindGridKeyboard(el.aGrid);
  bindGridKeyboard(el.bGrid);

  window.addEventListener("resize", () => {
    renderWorkspaces();
    renderCanvasPanel();
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  bindEvents();
  renderAll();

  try {
    const info = await bf.ready(2500);
    el.pillHost.textContent = "BoomFlow 已连接";
    safeLog("info", "footprint-compare WebUI ready", { host: info && info.host });
    await loadPrefs();
    syncControlsFromState();
    renderAll();
    try {
      const usage = await bf.storage.usage();
      const bytes = usage && typeof usage.bytes === "number" ? usage.bytes : 0;
      el.pillStorage.textContent = "storage: " + bytes + " B";
    } catch {
      el.pillStorage.textContent = "storage: —";
    }
  } catch {
    el.pillHost.textContent = "离线预览模式";
  }

  try {
    const theme = bf.theme.currentTheme;
    applyTheme(theme || null);
    bf.theme.onChange((next) => applyTheme(next));
  } catch {
    applyTheme(null);
  }
}

void boot();
