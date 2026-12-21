import type { SchDiffResult } from "@/features/boomflow/generated";

function escHtml(input: string): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function statusPill(status: string): string {
  const map: Record<string, [string, string]> = {
    added: ["新增", "pill-add"],
    removed: ["删除", "pill-rem"],
    modified: ["变更", "pill-mod"],
    cosmetic: ["纯排版", "pill-cos"],
    renamed: ["重命名", "pill-ren"],
    "n-drift": ["N号漂移", "pill-cos"],
    "renamed-approx": ["疑似重命名", "pill-mod"],
    unchanged: ["一致", "pill-eq"]
  };
  const [label, cls] = map[status] ?? [status, "pill-eq"];
  return `<span class="pill ${cls}">${escHtml(label)}</span>`;
}

export function buildStandaloneSchDiffHtml(
  diff: SchDiffResult,
  opts?: { isDark?: boolean }
): string {
  const isDark = Boolean(opts?.isDark);
  const title = `${diff.designA.designName} vs ${diff.designB.designName} — OrCAD 原理图差异报告`;
  const nowStr = new Date().toLocaleString();

  const changedPages = diff.pages.filter((p) => p.status !== "unchanged");
  const changedComps = diff.components.filter((c) => c.status !== "unchanged");
  const changedNets = diff.nets.filter((n) => n.status !== "unchanged");

  const pageRows = diff.pages
    .map(
      (p) => `<tr data-status="${escHtml(p.status)}">
      <td class="mono">${escHtml(p.label)}</td>
      <td>${statusPill(p.status)}</td>
      <td class="mono">+${p.compAdded} / -${p.compRemoved} / ~${p.compModified}</td>
      <td class="mono">+${p.wireAdded} / -${p.wireRemoved}</td>
      <td class="mono">${p.electricalChanges} 电气 · ${p.cosmeticChanges} 排版</td>
    </tr>`
    )
    .join("\n");

  const compRows = changedComps
    .map((c) => {
      const details: string[] = [];
      if (c.valueA !== c.valueB && (c.valueA || c.valueB)) {
        details.push(`Value: <del>${escHtml(c.valueA || "-")}</del> → <ins>${escHtml(c.valueB || "-")}</ins>`);
      }
      if (c.footprintA !== c.footprintB && (c.footprintA || c.footprintB)) {
        details.push(`Footprint: <del>${escHtml(c.footprintA || "-")}</del> → <ins>${escHtml(c.footprintB || "-")}</ins>`);
      }
      if (c.isDnpA !== c.isDnpB) {
        details.push(`DNP: ${c.isDnpA ? "DNP" : "Stuff"} → ${c.isDnpB ? "DNP" : "Stuff"}`);
      }
      for (const pc of c.propertyChanges.slice(0, 8)) {
        details.push(
          `${escHtml(pc.field)}: <del>${escHtml(pc.oldVal || "-")}</del> → <ins>${escHtml(pc.newVal || "-")}</ins>`
        );
      }
      for (const pn of c.pinNetChanges.slice(0, 12)) {
        details.push(
          `Pin ${escHtml(pn.pin)}: <del>${escHtml(pn.netA || "NC")}</del> → <ins>${escHtml(pn.netB || "NC")}</ins>${
            pn.isRenamedOnly ? " (重命名)" : ""
          }`
        );
      }
      if (c.moveDistMil > 25) {
        details.push(`移位 ${Math.round(c.moveDistMil)} mil`);
      }
      return `<tr data-status="${escHtml(c.status)}" data-elec="${c.hasElectricalChange ? "1" : "0"}">
        <td class="mono bold">${escHtml(c.refdes)}</td>
        <td>${statusPill(c.status)}</td>
        <td class="mono">${escHtml(c.primaryPageKey)}</td>
        <td class="mono">${escHtml(c.valueB || c.valueA || "-")}</td>
        <td class="mono">${escHtml(c.footprintB || c.footprintA || "-")}</td>
        <td class="detail">${details.join("<br/>") || "-"}</td>
      </tr>`;
    })
    .join("\n");

  const netRows = changedNets
    .map((n) => {
      const nameHtml = n.oldName
        ? `<del>${escHtml(n.oldName)}</del> → <strong>${escHtml(n.name)}</strong>`
        : `<strong>${escHtml(n.name)}</strong>`;
      const deltas: string[] = [];
      if (n.addedPins.length > 0) {
        deltas.push(`<ins>+ ${escHtml(n.addedPins.join(", "))}</ins>`);
      }
      if (n.removedPins.length > 0) {
        deltas.push(`<del>- ${escHtml(n.removedPins.join(", "))}</del>`);
      }
      if (n.renameEvidence) {
        const ev = n.renameEvidence;
        deltas.push(
          `置信度: 关键引脚 ${ev.overlapSignificant}/${ev.oldSignificant} (${Math.round(
            ev.oldCoverageSignificant * 100
          )}%)`
        );
      }
      return `<tr data-status="${escHtml(n.status)}">
        <td class="mono">${nameHtml}</td>
        <td>${statusPill(n.status)}</td>
        <td class="mono">${n.pinCountA} → ${n.pinCountB}</td>
        <td class="mono">${escHtml(n.pageKeys.join(", ") || "-")}</td>
        <td class="detail">${deltas.join("<br/>") || "-"}</td>
      </tr>`;
    })
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${isDark ? "dark" : "light"}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escHtml(title)}</title>
<style>
  :root {
    --bg: #f8fafc; --card: #ffffff; --text: #0f172a; --muted: #64748b; --border: #e2e8f0;
    --add-bg: #ecfdf5; --add-fg: #047857; --rem-bg: #fff1f2; --rem-fg: #be123c;
    --mod-bg: #fffbeb; --mod-fg: #b45309; --ren-bg: #eff6ff; --ren-fg: #1d4ed8;
    --cos-bg: #f1f5f9; --cos-fg: #475569;
  }
  [data-theme="dark"] {
    --bg: #0b0f17; --card: #111827; --text: #f1f5f9; --muted: #94a3b8; --border: #1f2937;
    --add-bg: rgba(16,185,129,.14); --add-fg: #34d399; --rem-bg: rgba(244,63,94,.14); --rem-fg: #fb7185;
    --mod-bg: rgba(245,158,11,.14); --mod-fg: #fbbf24; --ren-bg: rgba(59,130,246,.14); --ren-fg: #60a5fa;
    --cos-bg: rgba(148,163,184,.12); --cos-fg: #94a3b8;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: var(--bg); color: var(--text); font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
  .wrap { max-width: 1240px; margin: 0 auto; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 20px; }
  .sub { color: var(--muted); font-size: 12px; margin-top: 4px; font-family: ui-monospace, Consolas, monospace; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
  .kpi .v { font-size: 20px; font-weight: 700; font-family: ui-monospace, Consolas, monospace; }
  .kpi .l { font-size: 11px; color: var(--muted); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; margin-bottom: 18px; overflow: hidden; }
  .card-hd { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--border); font-weight: 600; }
  .search { padding: 5px 9px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--text); font-size: 12px; width: 240px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { padding: 7px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  th { background: rgba(148,163,184,.08); font-weight: 600; white-space: nowrap; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .bold { font-weight: 700; }
  .detail { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; line-height: 1.55; }
  del { color: var(--rem-fg); text-decoration: line-through; }
  ins { color: var(--add-fg); text-decoration: none; font-weight: 600; }
  .pill { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; white-space: nowrap; }
  .pill-add { background: var(--add-bg); color: var(--add-fg); }
  .pill-rem { background: var(--rem-bg); color: var(--rem-fg); }
  .pill-mod { background: var(--mod-bg); color: var(--mod-fg); }
  .pill-ren { background: var(--ren-bg); color: var(--ren-fg); }
  .pill-cos { background: var(--cos-bg); color: var(--cos-fg); }
  .pill-eq { background: var(--cos-bg); color: var(--muted); }
  footer { text-align: center; color: var(--muted); font-size: 11px; margin-top: 24px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>OrCAD 原理图差异报告 · Schematic Diff</h1>
      <div class="sub">基准 A: ${escHtml(diff.designA.designName)} (v${escHtml(diff.designA.formatVersion)}, ${diff.designA.pageCount} 页, ${diff.designA.componentCount} 器件, ${diff.designA.netCount} 网络)</div>
      <div class="sub">新版 B: ${escHtml(diff.designB.designName)} (v${escHtml(diff.designB.formatVersion)}, ${diff.designB.pageCount} 页, ${diff.designB.componentCount} 器件, ${diff.designB.netCount} 网络)</div>
    </div>
    <div class="sub">生成时间: ${escHtml(nowStr)} · BoomFlow Sch Diff</div>
  </header>

  <section class="kpis">
    <div class="kpi"><div class="v" style="color:var(--add-fg)">+${diff.counts.compAdded}</div><div class="l">新增器件</div></div>
    <div class="kpi"><div class="v" style="color:var(--rem-fg)">-${diff.counts.compRemoved}</div><div class="l">删除器件</div></div>
    <div class="kpi"><div class="v" style="color:var(--mod-fg)">~${diff.counts.compModified}</div><div class="l">电气/属性变更器件</div></div>
    <div class="kpi"><div class="v" style="color:var(--ren-fg)">${diff.counts.netModified + diff.counts.netAdded + diff.counts.netRemoved}</div><div class="l">网络拓扑变化 (重命名 ${diff.counts.netRenamed + diff.counts.netRenamedApprox}, N漂移 ${diff.counts.netNDrift})</div></div>
    <div class="kpi"><div class="v">${changedPages.length}/${diff.counts.pagesTotal}</div><div class="l">变化页面</div></div>
  </section>

  <section class="card">
    <div class="card-hd">
      <span>器件变更清单 (${changedComps.length})</span>
      <input class="search" placeholder="筛选器件位号/阻值/封装/网络..." oninput="filterTable('tbl-comp', this.value)" />
    </div>
    <table id="tbl-comp">
      <thead><tr><th>位号</th><th>状态</th><th>页面</th><th>Value</th><th>Footprint</th><th>变更详情</th></tr></thead>
      <tbody>${compRows || '<tr><td colspan="6" style="text-align:center;color:var(--muted)">无器件差异</td></tr>'}</tbody>
    </table>
  </section>

  <section class="card">
    <div class="card-hd">
      <span>网络变更清单 (${changedNets.length})</span>
      <input class="search" placeholder="筛选网络名/引脚..." oninput="filterTable('tbl-net', this.value)" />
    </div>
    <table id="tbl-net">
      <thead><tr><th>网络名</th><th>状态</th><th>引脚数</th><th>关联页面</th><th>连接变化 / 置信度</th></tr></thead>
      <tbody>${netRows || '<tr><td colspan="5" style="text-align:center;color:var(--muted)">无网络差异</td></tr>'}</tbody>
    </table>
  </section>

  <section class="card">
    <div class="card-hd">
      <span>原理图页面汇总 (${diff.pages.length})</span>
    </div>
    <table>
      <thead><tr><th>页面</th><th>状态</th><th>器件变化</th><th>走线变化</th><th>汇总</th></tr></thead>
      <tbody>${pageRows}</tbody>
    </table>
  </section>

  <footer>Generated by BoomFlow OrCAD Schematic Diff Engine (Pure Rust, Offline)</footer>
</div>
<script>
function filterTable(id, q) {
  q = (q || '').trim().toLowerCase();
  var rows = document.querySelectorAll('#' + id + ' tbody tr');
  for (var i = 0; i < rows.length; i++) {
    rows[i].style.display = !q || rows[i].textContent.toLowerCase().indexOf(q) >= 0 ? '' : 'none';
  }
}
</script>
</body>
</html>`;
}
