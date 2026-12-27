// BoomFlow Official P4 WebUI Showcase: boomflow.bom-netlist-diff
// Runs inside an opaque sandboxed iframe (bfplugin://) with connect-src 'none'.
// Communicates exclusively via ./sdk.js (@boomflow/sdk) postMessage RPC.

import { bf } from "./sdk.js";

const COMMAND_ID = "boomflow_bom_netlist_diff_compare";
const PREFS_STORAGE_KEY = "prefs";
const VISIBLE_ROW_BUDGET = 200;
const SERVER_MAX_ROWS = 500;

const STATUS_LABELS = {
  matched: "匹配 / Matched",
  missing_in_pcb: "PCB 缺失 / Missing",
  extra_in_pcb: "PCB 多出 / Extra",
  footprint_mismatch: "封装不符 / FP Mismatch",
  value_mismatch: "参数不符 / Val Mismatch",
};

const state = {
  hostConnected: false,
  busy: false,
  activeFilter: "all",
  searchQuery: "",
  page: 1,
  prefs: {
    activeFilter: "all",
    ignoreDnp: true,
    caseInsensitiveFootprint: true,
    highlightMismatches: true,
  },
  report: null,
  operations: [],
};

const el = {
  pillHost: document.getElementById("pill-host"),
  pillTheme: document.getElementById("pill-theme"),
  pillStorage: document.getElementById("pill-storage"),
  btnCompareLive: document.getElementById("btn-compare-live"),
  btnLoadSample: document.getElementById("btn-load-sample"),
  btnLoadLarge: document.getElementById("btn-load-large"),
  optIgnoreDnp: document.getElementById("opt-ignore-dnp"),
  optCiFootprint: document.getElementById("opt-ci-footprint"),
  optHighlight: document.getElementById("opt-highlight"),
  snapBoardId: document.getElementById("snap-board-id"),
  snapBoardMeta: document.getElementById("snap-board-meta"),
  snapSchematicId: document.getElementById("snap-schematic-id"),
  snapSchematicMeta: document.getElementById("snap-schematic-meta"),
  bannerArea: document.getElementById("banner-area"),
  kpiMatched: document.getElementById("kpi-matched"),
  kpiMissing: document.getElementById("kpi-missing"),
  kpiExtra: document.getElementById("kpi-extra"),
  kpiMismatch: document.getElementById("kpi-mismatch"),
  kpiDnp: document.getElementById("kpi-dnp"),
  cntAll: document.getElementById("cnt-all"),
  cntMissing: document.getElementById("cnt-missing"),
  cntExtra: document.getElementById("cnt-extra"),
  cntMismatch: document.getElementById("cnt-mismatch"),
  cntMatched: document.getElementById("cnt-matched"),
  filterTabs: document.getElementById("filter-tabs"),
  inputSearch: document.getElementById("input-search"),
  diffTbody: document.getElementById("diff-tbody"),
  paginationInfo: document.getElementById("pagination-info"),
  btnPrevPage: document.getElementById("btn-prev-page"),
  btnNextPage: document.getElementById("btn-next-page"),
  pageIndicator: document.getElementById("page-indicator"),
};

function safeLog(level, message, details) {
  if (!state.hostConnected) return;
  void bf.log(level, message, details).catch(() => {
    // Ignore logging transport failure during teardown
  });
}

function updateThemePill(theme) {
  if (!theme || !el.pillTheme) return;
  const styleName = String(theme.styleClass || "style-nova").replace(/^style-/, "");
  el.pillTheme.textContent = `${theme.mode || "light"} · ${styleName}`;
}

async function refreshStorageUsageBadge() {
  if (!state.hostConnected || !el.pillStorage) return;
  try {
    const usage = await bf.storage.usage();
    if (usage && typeof usage.usedBytes === "number") {
      const used = usage.usedBytes;
      const quota = typeof usage.quotaBytes === "number" ? usage.quotaBytes : 0;
      el.pillStorage.textContent =
        quota > 0
          ? `storage: ${used} / ${Math.round(quota / 1024)} KB`
          : `storage: ${used} B`;
    }
  } catch {
    // Keep existing pill text if storage usage is unavailable
  }
}

async function loadSavedPrefs() {
  if (!state.hostConnected) return;
  try {
    const raw = await bf.storage.get(PREFS_STORAGE_KEY);
    const saved =
      raw && typeof raw === "object" && "found" in raw && "value" in raw ? raw.value : raw;
    if (saved && typeof saved === "object") {
      state.prefs = {
        activeFilter:
          typeof saved.activeFilter === "string" ? saved.activeFilter : state.prefs.activeFilter,
        ignoreDnp:
          typeof saved.ignoreDnp === "boolean" ? saved.ignoreDnp : state.prefs.ignoreDnp,
        caseInsensitiveFootprint:
          typeof saved.caseInsensitiveFootprint === "boolean"
            ? saved.caseInsensitiveFootprint
            : state.prefs.caseInsensitiveFootprint,
        highlightMismatches:
          typeof saved.highlightMismatches === "boolean"
            ? saved.highlightMismatches
            : state.prefs.highlightMismatches,
      };
      state.activeFilter = state.prefs.activeFilter;
      syncControlsFromPrefs();
      safeLog("info", "Restored saved filter preferences from bf.storage", state.prefs);
    }
    await refreshStorageUsageBadge();
  } catch (err) {
    safeLog("warn", "Failed to load saved prefs from bf.storage", {
      error: String(err && err.message ? err.message : err),
    });
  }
}

async function persistPrefs() {
  if (!state.hostConnected) return;
  try {
    await bf.storage.set(PREFS_STORAGE_KEY, {
      ...state.prefs,
      activeFilter: state.activeFilter,
    });
    await refreshStorageUsageBadge();
  } catch (err) {
    safeLog("warn", "Failed to persist prefs to bf.storage", {
      error: String(err && err.message ? err.message : err),
    });
  }
}

function syncControlsFromPrefs() {
  if (el.optIgnoreDnp) el.optIgnoreDnp.checked = state.prefs.ignoreDnp;
  if (el.optCiFootprint) el.optCiFootprint.checked = state.prefs.caseInsensitiveFootprint;
  if (el.optHighlight) el.optHighlight.checked = state.prefs.highlightMismatches;
  updateActiveTabButtons();
}

function setBusy(nextBusy) {
  state.busy = nextBusy;
  if (el.btnCompareLive) el.btnCompareLive.disabled = nextBusy;
  if (el.btnLoadSample) el.btnLoadSample.disabled = nextBusy;
  if (el.btnLoadLarge) el.btnLoadLarge.disabled = nextBusy;
}

function renderBanners(items) {
  if (!el.bannerArea) return;
  el.bannerArea.replaceChildren();
  for (const item of items) {
    const div = document.createElement("div");
    div.className = `banner ${item.variant ? `banner-${item.variant}` : ""}`.trim();
    div.textContent = item.text;
    el.bannerArea.appendChild(div);
  }
}

function updateActiveTabButtons() {
  if (!el.filterTabs) return;
  const buttons = el.filterTabs.querySelectorAll(".tab-btn");
  for (const btn of buttons) {
    const isMatch = btn.getAttribute("data-filter") === state.activeFilter;
    btn.classList.toggle("active", isMatch);
    btn.setAttribute("aria-selected", isMatch ? "true" : "false");
  }
}

function filterRowsForView(rows) {
  const q = state.searchQuery.trim().toUpperCase();
  return rows.filter((row) => {
    if (state.activeFilter === "mismatch") {
      if (row.status !== "footprint_mismatch" && row.status !== "value_mismatch") {
        return false;
      }
    } else if (state.activeFilter !== "all" && row.status !== state.activeFilter) {
      return false;
    }

    if (q) {
      const hay = [
        row.refdes,
        row.bomFootprint,
        row.pcbFootprint,
        row.bomValue,
        row.pcbValue,
        row.mpn,
        row.pcbLayer,
        row.detail,
      ]
        .filter(Boolean)
        .join(" ")
        .toUpperCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function createCell(text, className) {
  const td = document.createElement("td");
  if (className) td.className = className;
  td.textContent = text;
  return td;
}

function renderReport(report, operations = [], extraBanners = []) {
  state.report = report;
  state.operations = Array.isArray(operations) ? operations : [];

  const snaps = report && report.snapshots ? report.snapshots : {};
  const summary = report && report.summary ? report.summary : {};
  const allRows = report && Array.isArray(report.rows) ? report.rows : [];

  // Dual-snapshot explicit identity binding display
  if (el.snapBoardId) {
    el.snapBoardId.textContent = snaps.boardSnapshotId || "— unbound —";
  }
  if (el.snapBoardMeta) {
    const ep = snaps.boardDocumentEpoch ?? "-";
    const rev = snaps.boardDesignRevision ?? "-";
    const comps = snaps.boardComponentCount ?? 0;
    const nets = snaps.boardNetCount ?? 0;
    el.snapBoardMeta.textContent = `${snaps.boardDesignName || "-"} · epoch ${ep} · rev ${rev} · ${comps} comps · ${nets} nets`;
  }

  if (el.snapSchematicId) {
    el.snapSchematicId.textContent = snaps.schematicSnapshotId || "— unbound —";
  }
  if (el.snapSchematicMeta) {
    const ep = snaps.schematicDocumentEpoch ?? "-";
    const rev = snaps.schematicDesignRevision ?? "-";
    const parts = snaps.schematicPartCount ?? 0;
    el.snapSchematicMeta.textContent = `${snaps.schematicProjectName || "-"} · epoch ${ep} · rev ${rev} · ${parts} BOM parts`;
  }

  // KPI metrics
  const matchedCount = summary.matchedCount ?? 0;
  const missingCount = summary.missingInPcbCount ?? 0;
  const extraCount = summary.extraInPcbCount ?? 0;
  const mismatchCount =
    (summary.footprintMismatchCount ?? 0) + (summary.valueMismatchCount ?? 0);
  const dnpCount = summary.dnpSkippedCount ?? 0;

  if (el.kpiMatched) el.kpiMatched.textContent = String(matchedCount);
  if (el.kpiMissing) el.kpiMissing.textContent = String(missingCount);
  if (el.kpiExtra) el.kpiExtra.textContent = String(extraCount);
  if (el.kpiMismatch) el.kpiMismatch.textContent = String(mismatchCount);
  if (el.kpiDnp) el.kpiDnp.textContent = String(dnpCount);

  // Filter tab counts
  if (el.cntAll) el.cntAll.textContent = String(allRows.length);
  if (el.cntMissing) {
    el.cntMissing.textContent = String(
      allRows.filter((r) => r.status === "missing_in_pcb").length
    );
  }
  if (el.cntExtra) {
    el.cntExtra.textContent = String(
      allRows.filter((r) => r.status === "extra_in_pcb").length
    );
  }
  if (el.cntMismatch) {
    el.cntMismatch.textContent = String(
      allRows.filter(
        (r) => r.status === "footprint_mismatch" || r.status === "value_mismatch"
      ).length
    );
  }
  if (el.cntMatched) {
    el.cntMatched.textContent = String(allRows.filter((r) => r.status === "matched").length);
  }

  // Banners (truncation, warnings, highlight summary)
  const banners = [...extraBanners];
  if (report && report.truncated) {
    banners.push({
      variant: "warn",
      text: `服务端结果已按 maxRows=${summary.maxRows ?? SERVER_MAX_ROWS} 截断（总计 ${summary.totalRows ?? allRows.length} 条）。请缩小过滤条件查看其余记录。`,
    });
  }
  if (report && Array.isArray(report.warnings)) {
    for (const w of report.warnings) {
      banners.push({ variant: "warn", text: String(w) });
    }
  }
  const hlOp = state.operations.find((op) => op && op.op === "highlightItems.v1");
  if (hlOp && Array.isArray(hlOp.objectKeys) && hlOp.objectKeys.length > 0) {
    banners.push({
      variant: "",
      text: `已生成只读高亮提案 highlightItems.v1：共 ${hlOp.objectKeys.length} 个 PCB 差异器件可联动定位。`,
    });
  }
  renderBanners(banners);

  renderTablePage();
}

function renderTablePage() {
  if (!el.diffTbody) return;
  const allRows = state.report && Array.isArray(state.report.rows) ? state.report.rows : [];
  const filtered = filterRowsForView(allRows);

  const totalPages = Math.max(1, Math.ceil(filtered.length / VISIBLE_ROW_BUDGET));
  if (state.page > totalPages) state.page = totalPages;
  if (state.page < 1) state.page = 1;

  const startIdx = (state.page - 1) * VISIBLE_ROW_BUDGET;
  const pageSlice = filtered.slice(startIdx, startIdx + VISIBLE_ROW_BUDGET);

  const frag = document.createDocumentFragment();
  if (pageSlice.length === 0) {
    const tr = document.createElement("tr");
    tr.className = "empty-row";
    const td = document.createElement("td");
    td.colSpan = 7;
    td.textContent = state.report
      ? "当前筛选条件下无匹配记录 / No rows match the current filter."
      : "点击上方「拉取双端快照并对比」或「加载内置演示样本」开始核验。";
    tr.appendChild(td);
    frag.appendChild(tr);
  } else {
    for (const row of pageSlice) {
      const tr = document.createElement("tr");
      tr.appendChild(createCell(row.refdes || "-", "mono"));

      const statusTd = document.createElement("td");
      const badge = document.createElement("span");
      badge.className = `status-badge status-${row.status || "matched"}`;
      badge.textContent = STATUS_LABELS[row.status] || row.status || "-";
      statusTd.appendChild(badge);
      tr.appendChild(statusTd);

      tr.appendChild(createCell(row.bomFootprint || "—", "mono"));
      tr.appendChild(createCell(row.pcbFootprint || "—", "mono"));

      const valLabel =
        row.bomValue || row.pcbValue
          ? `${row.bomValue || "—"} / ${row.pcbValue || "—"}`
          : "—";
      tr.appendChild(createCell(valLabel, "mono"));
      tr.appendChild(createCell(row.pcbLayer || "—", "mono"));
      tr.appendChild(createCell(row.detail || ""));
      frag.appendChild(tr);
    }
  }

  el.diffTbody.replaceChildren(frag);

  const shownStart = filtered.length === 0 ? 0 : startIdx + 1;
  const shownEnd = startIdx + pageSlice.length;
  if (el.paginationInfo) {
    el.paginationInfo.textContent = `显示 ${shownStart}–${shownEnd} / ${filtered.length} 条（单页渲染预算上限：${VISIBLE_ROW_BUDGET} 行）`;
  }
  if (el.pageIndicator) {
    el.pageIndicator.textContent = `${state.page} / ${totalPages}`;
  }
  if (el.btnPrevPage) el.btnPrevPage.disabled = state.page <= 1;
  if (el.btnNextPage) el.btnNextPage.disabled = state.page >= totalPages;
}

// Local deterministic comparator mirroring src/index.js for instant offline sample demos
function computeLocalSampleDiff(boardIr, schematicIr, options) {
  const ignoreDnp = options.ignoreDnp !== false;
  const ciFp = options.caseInsensitiveFootprint !== false;
  const highlightMismatches = options.highlightMismatches !== false;
  const maxRows = options.maxRows || SERVER_MAX_ROWS;

  const bomMap = new Map();
  const dnpSkipped = [];
  for (const part of schematicIr.parts || []) {
    const ref = String(part.refdes || "").trim().toUpperCase();
    if (!ref) continue;
    const isDnp =
      String(part.value || "").toUpperCase().includes("DNP") ||
      String((part.effectiveProps && part.effectiveProps.DNP) || "").toUpperCase() === "TRUE";
    if (ignoreDnp && isDnp) {
      dnpSkipped.push(ref);
      continue;
    }
    bomMap.set(ref, {
      refdes: ref,
      footprint: String(part.footprint || "").trim(),
      value: String(part.value || "").trim(),
      mpn: String(part.mpn || "").trim(),
      schObjectKey: part.objectKey || null,
    });
  }

  const dnpSet = new Set(dnpSkipped);
  const pcbMap = new Map();
  for (const comp of boardIr.components || []) {
    const ref = String(comp.refdes || "").trim().toUpperCase();
    if (!ref || (ignoreDnp && dnpSet.has(ref))) continue;
    pcbMap.set(ref, {
      refdes: ref,
      footprint: String(comp.footprint || "").trim(),
      value: String(comp.value || "").trim(),
      layer: comp.layer || null,
      pcbObjectKey: comp.objectKey || null,
    });
  }

  const allKeys = Array.from(new Set([...bomMap.keys(), ...pcbMap.keys()]));
  const rows = [];
  let matchedCount = 0;
  let missingInPcbCount = 0;
  let extraInPcbCount = 0;
  let footprintMismatchCount = 0;
  let valueMismatchCount = 0;

  for (const ref of allKeys) {
    const bom = bomMap.get(ref) || null;
    const pcb = pcbMap.get(ref) || null;
    let status = "matched";
    let detail = "Refdes and footprint match between Schematic BOM and Allegro PCB.";

    if (bom && !pcb) {
      status = "missing_in_pcb";
      missingInPcbCount += 1;
      detail = `Present in Schematic BOM (${bom.footprint || "no footprint"}) but missing in Allegro PCB.`;
    } else if (!bom && pcb) {
      status = "extra_in_pcb";
      extraInPcbCount += 1;
      detail = `Placed on Allegro PCB (${pcb.footprint || "no footprint"}) but absent from Schematic BOM.`;
    } else if (bom && pcb) {
      const bfp = ciFp ? bom.footprint.toUpperCase() : bom.footprint;
      const pfp = ciFp ? pcb.footprint.toUpperCase() : pcb.footprint;
      const bval = bom.value.replace(/\s+/g, "").toUpperCase();
      const pval = pcb.value.replace(/\s+/g, "").toUpperCase();
      if (bfp !== pfp) {
        status = "footprint_mismatch";
        footprintMismatchCount += 1;
        detail = `Footprint mismatch: BOM='${bom.footprint}' vs PCB='${pcb.footprint}'`;
      } else if (bval && pval && bval !== pval) {
        status = "value_mismatch";
        valueMismatchCount += 1;
        detail = `Value mismatch: BOM='${bom.value}' vs PCB='${pcb.value}'`;
      } else {
        matchedCount += 1;
      }
    }

    rows.push({
      refdes: ref,
      status,
      bomFootprint: bom ? bom.footprint || null : null,
      pcbFootprint: pcb ? pcb.footprint || null : null,
      bomValue: bom ? bom.value || null : null,
      pcbValue: pcb ? pcb.value || null : null,
      mpn: bom ? bom.mpn || null : null,
      pcbLayer: pcb ? pcb.layer : null,
      pcbObjectKey: pcb ? pcb.pcbObjectKey : null,
      schObjectKey: bom ? bom.schObjectKey : null,
      detail,
    });
  }

  const rank = {
    missing_in_pcb: 0,
    extra_in_pcb: 1,
    footprint_mismatch: 2,
    value_mismatch: 3,
    matched: 4,
  };
  rows.sort((a, b) => (rank[a.status] - rank[b.status]) || a.refdes.localeCompare(b.refdes, undefined, { numeric: true }));

  const truncated = rows.length > maxRows;
  const returnedRows = truncated ? rows.slice(0, maxRows) : rows;
  const operations = [];
  if (highlightMismatches) {
    const keys = rows
      .filter((r) => r.status !== "matched" && r.status !== "missing_in_pcb" && r.pcbObjectKey)
      .slice(0, 200)
      .map((r) => r.pcbObjectKey);
    if (keys.length > 0) {
      operations.push({
        op: "highlightItems.v1",
        objectKeys: keys,
        color: "#ef4444",
        zoom: true,
      });
    }
  }

  return {
    operations,
    report: {
      snapshots: {
        boardSnapshotId: boardIr.snapshotId,
        boardDesignName: boardIr.designMeta.boardName,
        boardDocumentEpoch: boardIr.documentEpoch,
        boardDesignRevision: boardIr.designRevision,
        boardComponentCount: boardIr.components.length,
        boardNetCount: boardIr.nets.length,
        schematicSnapshotId: schematicIr.snapshotId,
        schematicProjectName: schematicIr.projectMeta.projectName,
        schematicDocumentEpoch: schematicIr.documentEpoch,
        schematicDesignRevision: schematicIr.designRevision,
        schematicPartCount: schematicIr.parts.length,
      },
      summary: {
        boardSnapshotId: boardIr.snapshotId,
        schematicSnapshotId: schematicIr.snapshotId,
        matchedCount,
        missingInPcbCount,
        extraInPcbCount,
        footprintMismatchCount,
        valueMismatchCount,
        dnpSkippedCount: dnpSkipped.length,
        totalRows: rows.length,
        returnedRows: returnedRows.length,
        maxRows,
        truncated,
      },
      truncated,
      dnpSkipped,
      rows: returnedRows,
      warnings: [],
    },
  };
}

function buildBuiltinSampleSnapshots(largeCount = 0) {
  const boardIr = {
    irVersion: 1,
    snapshotId: largeCount > 0 ? "snap_brd_stress_450" : "snap_brd_demo_2026_09",
    documentEpoch: 3,
    designRevision: 27,
    designMeta: { boardName: largeCount > 0 ? "high_density_450.brd" : "controller_rev2.brd" },
    nets: [
      { objectKey: "net/VCC_3V3", name: "VCC_3V3" },
      { objectKey: "net/GND", name: "GND" },
      { objectKey: "net/SWDIO", name: "SWDIO" },
    ],
    components: [
      { objectKey: "comp/R1", refdes: "R1", footprint: "r0603", value: "10k", layer: "TOP" },
      { objectKey: "comp/U1", refdes: "U1", footprint: "QFN32_5X5", value: "STM32F405RGT6", layer: "TOP" },
      { objectKey: "comp/R5", refdes: "R5", footprint: "R0805", value: "4.7k", layer: "TOP" },
      { objectKey: "comp/R6", refdes: "R6", footprint: "R0402", value: "4.7k", layer: "BOTTOM" },
      { objectKey: "comp/TP1", refdes: "TP1", footprint: "TP_1MM", layer: "TOP" },
    ],
  };

  const schematicIr = {
    irVersion: 1,
    snapshotId: largeCount > 0 ? "snap_sch_stress_450" : "snap_sch_demo_2026_01",
    documentEpoch: 2,
    designRevision: 11,
    projectMeta: { projectName: largeCount > 0 ? "high_density_450.opj" : "controller_rev2.opj" },
    parts: [
      { objectKey: "part/R1#occ_1", refdes: "R1", footprint: "R0603", value: "10k", mpn: "RC0603FR-0710KL" },
      { objectKey: "part/U1#occ_2", refdes: "U1", footprint: "QFN32_5X5", value: "STM32F405RGT6", mpn: "STM32F405RGT6" },
      { objectKey: "part/C1#occ_3", refdes: "C1", footprint: "C0402", value: "100nF", mpn: "CL05B104KO5NNNC" },
      { objectKey: "part/R5#occ_4", refdes: "R5", footprint: "R0603", value: "4.7k", mpn: "RC0603FR-074K7L" },
      { objectKey: "part/R6#occ_5", refdes: "R6", footprint: "R0402", value: "10k", mpn: "RC0402FR-0710KL" },
      {
        objectKey: "part/R99#occ_6",
        refdes: "R99",
        footprint: "R0402",
        value: "0R (DNP)",
        mpn: "RC0402JR-070RL",
        effectiveProps: { DNP: "TRUE" },
      },
    ],
  };

  if (largeCount > 0) {
    for (let i = 10; i < 10 + largeCount; i += 1) {
      const ref = `C${i}`;
      schematicIr.parts.push({
        objectKey: `part/${ref}#occ_${i}`,
        refdes: ref,
        footprint: "C0402",
        value: "100nF",
        mpn: "CL05B104KO5NNNC",
      });
      if (i % 45 !== 0) {
        boardIr.components.push({
          objectKey: `comp/${ref}`,
          refdes: ref,
          footprint: i % 37 === 0 ? "C0603" : "C0402",
          value: "100nF",
          layer: i % 2 === 0 ? "TOP" : "BOTTOM",
        });
      }
    }
  }

  return { boardIr, schematicIr };
}

async function handleCompareLive() {
  if (!state.hostConnected) {
    renderBanners([
      {
        variant: "danger",
        text: "未检测到 BoomFlow 宿主桥接，无法拉取实时 EDA 快照；请点击「加载内置演示样本」进行离线演示。",
      },
    ]);
    return;
  }

  setBusy(true);
  state.page = 1;
  try {
    safeLog("info", "Fetching dual snapshots (Board IR + Schematic IR) for BOM vs Netlist diff");
    const [boardIr, schematicIr] = await Promise.all([
      bf.ir.getBoard(["designMeta", "components", "nets", "selection"]),
      bf.ir.getSchematic(["projectMeta", "pages", "parts", "selection"]),
    ]);

    const planRes = await bf.command.plan(COMMAND_ID, {
      schematicIr,
      ignoreDnp: state.prefs.ignoreDnp,
      caseInsensitiveFootprint: state.prefs.caseInsensitiveFootprint,
      compareValues: true,
      highlightMismatches: state.prefs.highlightMismatches,
      statusFilter: "all",
      maxRows: SERVER_MAX_ROWS,
    });

    const report = planRes && planRes.report ? planRes.report : null;
    if (!report) {
      throw new Error("Command plan returned empty diff report");
    }

    // Ensure explicit boardSnapshotId & schematicSnapshotId are surfaced even if plan omitted metadata
    if (!report.snapshots) report.snapshots = {};
    if (!report.snapshots.boardSnapshotId && boardIr && boardIr.snapshotId) {
      report.snapshots.boardSnapshotId = boardIr.snapshotId;
    }
    if (!report.snapshots.schematicSnapshotId && schematicIr && schematicIr.snapshotId) {
      report.snapshots.schematicSnapshotId = schematicIr.snapshotId;
    }

    renderReport(report, planRes.operations || []);
    safeLog("info", "Live BOM vs Netlist comparison completed", {
      boardSnapshotId: report.snapshots.boardSnapshotId,
      schematicSnapshotId: report.snapshots.schematicSnapshotId,
      issueCount: report.summary ? report.summary.issueCount : 0,
    });
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    renderBanners([
      {
        variant: "danger",
        text: `实时双端快照对比失败：${msg}（可使用「加载内置演示样本」离线验证界面）`,
      },
    ]);
    safeLog("error", "Live BOM vs Netlist comparison failed", { error: msg });
  } finally {
    setBusy(false);
  }
}

function handleLoadSample(largeCount = 0) {
  state.page = 1;
  const { boardIr, schematicIr } = buildBuiltinSampleSnapshots(largeCount);
  const result = computeLocalSampleDiff(boardIr, schematicIr, {
    ignoreDnp: state.prefs.ignoreDnp,
    caseInsensitiveFootprint: state.prefs.caseInsensitiveFootprint,
    highlightMismatches: state.prefs.highlightMismatches,
    maxRows: SERVER_MAX_ROWS,
  });
  renderReport(result.report, result.operations, [
    {
      variant: "",
      text:
        largeCount > 0
          ? `已加载大表预算演示样本（${result.report.summary.totalRows} 行，单页渲染预算 ${VISIBLE_ROW_BUDGET} 行）。`
          : "已加载内置演示双端快照样本（包含匹配、缺失、多出、封装不符、参数不符及 DNP 跳过场景）。",
    },
  ]);
  safeLog("info", largeCount > 0 ? "Loaded 450-row budget demo sample" : "Loaded built-in diff sample", {
    boardSnapshotId: boardIr.snapshotId,
    schematicSnapshotId: schematicIr.snapshotId,
    rows: result.report.rows.length,
  });
}

function bindEvents() {
  if (el.btnCompareLive) {
    el.btnCompareLive.addEventListener("click", () => {
      void handleCompareLive();
    });
  }
  if (el.btnLoadSample) {
    el.btnLoadSample.addEventListener("click", () => handleLoadSample(0));
  }
  if (el.btnLoadLarge) {
    el.btnLoadLarge.addEventListener("click", () => handleLoadSample(445));
  }

  const onPrefToggle = () => {
    state.prefs.ignoreDnp = Boolean(el.optIgnoreDnp && el.optIgnoreDnp.checked);
    state.prefs.caseInsensitiveFootprint = Boolean(
      el.optCiFootprint && el.optCiFootprint.checked
    );
    state.prefs.highlightMismatches = Boolean(el.optHighlight && el.optHighlight.checked);
    void persistPrefs();
  };
  if (el.optIgnoreDnp) el.optIgnoreDnp.addEventListener("change", onPrefToggle);
  if (el.optCiFootprint) el.optCiFootprint.addEventListener("change", onPrefToggle);
  if (el.optHighlight) el.optHighlight.addEventListener("change", onPrefToggle);

  if (el.filterTabs) {
    el.filterTabs.addEventListener("click", (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest(".tab-btn") : null;
      if (!btn) return;
      const next = btn.getAttribute("data-filter") || "all";
      if (next === state.activeFilter) return;
      state.activeFilter = next;
      state.prefs.activeFilter = next;
      state.page = 1;
      updateActiveTabButtons();
      renderTablePage();
      void persistPrefs();
    });
  }

  if (el.inputSearch) {
    el.inputSearch.addEventListener("input", () => {
      state.searchQuery = el.inputSearch.value || "";
      state.page = 1;
      renderTablePage();
    });
  }

  if (el.btnPrevPage) {
    el.btnPrevPage.addEventListener("click", () => {
      if (state.page > 1) {
        state.page -= 1;
        renderTablePage();
      }
    });
  }
  if (el.btnNextPage) {
    el.btnNextPage.addEventListener("click", () => {
      state.page += 1;
      renderTablePage();
    });
  }
}

async function bootstrap() {
  bindEvents();
  bf.theme.onChange((nextTheme) => {
    updateThemePill(nextTheme);
  });

  try {
    const info = await bf.ready(3500);
    state.hostConnected = true;
    if (el.pillHost) {
      el.pillHost.textContent = `Host gen #${info.mountGeneration}`;
      el.pillHost.className = "pill pill-ok";
    }
    if (info.theme) {
      updateThemePill(info.theme);
    }
    await loadSavedPrefs();
    safeLog("info", "WebUI initialized and handshake completed", {
      pluginId: info.pluginId,
      pluginVersion: info.pluginVersion,
      mountGeneration: info.mountGeneration,
    });
  } catch {
    state.hostConnected = false;
    if (el.pillHost) {
      el.pillHost.textContent = "Offline Preview";
      el.pillHost.className = "pill pill-muted";
    }
    // Load built-in demo immediately in standalone preview so UI is interactive right away
    handleLoadSample(0);
  }
}

void bootstrap();
