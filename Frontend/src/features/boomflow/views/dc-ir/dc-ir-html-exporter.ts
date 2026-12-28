import type { DcIrSolveResult } from "@/features/boomflow/generated";

function esc(str: string): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function buildDcIrHtmlReport(result: DcIrSolveResult, snapshotDataUrl?: string | null): string {
  const { summary, verification } = result;
  const statusColor =
    summary.overallStatus === "fail"
      ? "#dc2626"
      : summary.overallStatus === "warn"
        ? "#d97706"
        : "#059669";

  const viaRows = result.vias
    .map(
      (v) => `
      <tr>
        <td class="mono">${esc(v.id)}</td>
        <td class="mono">${esc(v.startLayerName)} &rarr; ${esc(v.endLayerName)}</td>
        <td class="mono">${v.drillMm.toFixed(2)} mm</td>
        <td class="mono">${v.currentA.toFixed(3)} A</td>
        <td class="mono">${v.ipcLimitA.toFixed(2)} A</td>
        <td class="mono">${v.utilizationPct.toFixed(1)}%</td>
        <td class="mono">${v.voltageDropMv.toFixed(2)} mV</td>
        <td><span class="pill ${esc(v.status)}">${esc(v.status.toUpperCase())}</span></td>
      </tr>`
    )
    .join("");

  const hotspotRows = result.hotspots
    .map(
      (h) => `
      <tr>
        <td>${esc(h.label)}</td>
        <td class="mono">${esc(h.layerName)}</td>
        <td class="mono">(${h.xMm.toFixed(1)}, ${h.yMm.toFixed(1)}) mm</td>
        <td class="mono">${h.value.toFixed(2)} ${esc(h.unit)}</td>
        <td><span class="pill ${esc(h.severity)}">${esc(h.severity.toUpperCase())}</span></td>
        <td>${esc(h.suggestion)}</td>
      </tr>`
    )
    .join("");

  const termRows = result.terminals
    .map(
      (t) => `
      <tr>
        <td class="mono">${esc(t.refdes)}</td>
        <td>${esc(t.role.toUpperCase())}</td>
        <td class="mono">${esc(t.primaryLayerName)}</td>
        <td class="mono">${t.actualMinVoltageV.toFixed(4)} V</td>
        <td class="mono">${t.irDropMv.toFixed(2)} mV (${t.irDropPct.toFixed(2)}%)</td>
        <td class="mono">${t.currentA.toFixed(2)} A</td>
        <td><span class="pill ${esc(t.status)}">${esc(t.status.toUpperCase())}</span></td>
      </tr>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>BoomFlow DC IR Report — ${esc(result.netName)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; background: #0f172a; color: #e2e8f0; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 28px 20px 48px; }
  .hdr { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 20px; }
  h1 { margin: 0 0 6px; font-size: 22px; }
  h2 { margin: 26px 0 12px; font-size: 16px; border-left: 3px solid #38bdf8; padding-left: 10px; }
  .sub { color: #94a3b8; font-size: 13px; }
  .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-weight: 700; font-size: 12px; color: #fff; background: ${statusColor}; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .kpi { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 12px 14px; }
  .kpi .lbl { font-size: 11px; color: #94a3b8; }
  .kpi .val { font-size: 20px; font-weight: 700; margin-top: 4px; font-family: ui-monospace, monospace; }
  .kpi .meta { font-size: 11px; color: #cbd5e1; margin-top: 2px; font-family: ui-monospace, monospace; }
  .snap { width: 100%; border-radius: 8px; border: 1px solid #334155; background: #0b1019; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; background: #1e293b; border-radius: 8px; overflow: hidden; }
  th, td { padding: 8px 10px; border-bottom: 1px solid #334155; text-align: left; }
  th { background: #0f172a; color: #94a3b8; font-weight: 600; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .pill { display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 10px; font-weight: 700; }
  .pill.pass { background: #064e3b; color: #6ee7b7; }
  .pill.warn { background: #78350f; color: #fcd34d; }
  .pill.fail { background: #7f1d1d; color: #fca5a5; }
  .note { margin-top: 24px; padding: 12px 14px; background: #1e293b; border: 1px solid #334155; border-radius: 8px; font-size: 12px; color: #94a3b8; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div>
      <h1>BoomFlow 2.5D DC IR Drop &amp; Via Current Report</h1>
      <div class="sub">Design: <b>${esc(result.designName)}</b> &middot; Net: <b class="mono">${esc(result.netName)}</b> &middot; Generated ${esc(new Date().toLocaleString())}</div>
    </div>
    <span class="badge">${esc(summary.overallStatus.toUpperCase())}</span>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="lbl">Max IR Drop</div><div class="val">${summary.maxIrDropMv.toFixed(2)} mV</div><div class="meta">${summary.maxIrDropPct.toFixed(2)}% of ${summary.nominalVoltageV.toFixed(2)}V</div></div>
    <div class="kpi"><div class="lbl">Peak Current Density</div><div class="val">${summary.maxJAPerMm2.toFixed(1)} A/mm²</div><div class="meta">Load ${summary.totalSinkCurrentA.toFixed(2)} A</div></div>
    <div class="kpi"><div class="lbl">Peak Joule Temp Rise</div><div class="val">+${summary.maxTempRiseC.toFixed(1)} °C</div><div class="meta">Peak ${summary.peakBoardTempC.toFixed(1)} °C</div></div>
    <div class="kpi"><div class="lbl">Total Power Loss</div><div class="val">${summary.totalPowerLossMw.toFixed(1)} mW</div><div class="meta">R_eff ${summary.effectivePathResistanceMohm.toFixed(2)} mΩ</div></div>
    <div class="kpi"><div class="lbl">Overloaded Vias</div><div class="val">${summary.overloadedViaCount} / ${summary.totalViaCount}</div><div class="meta">Warn: ${summary.warningViaCount}</div></div>
  </div>

  ${snapshotDataUrl ? `<h2>3D / 2D Field Visualization Snapshot</h2><img class="snap" src="${snapshotDataUrl}" alt="DC IR Snapshot" />` : ""}

  <h2>Runtime Physics Verification &amp; Process Corner</h2>
  <table>
    <tbody>
      <tr><th>KCL Current Conservation Error</th><td class="mono">${verification.kclErrorPct.toExponential(3)} %</td><th>Power Conservation Error</th><td class="mono">${verification.powerBalanceErrorPct.toExponential(3)} %</td></tr>
      <tr><th>Linear Solver Residual</th><td class="mono">${verification.linearResidual.toExponential(2)} (${verification.pcgIterations} PCG iters)</td><th>Grid / DOFs</th><td class="mono">${result.nx}×${result.ny} (${result.pitchMm.toFixed(3)} mm) · ${summary.totalDof.toLocaleString()} DOFs</td></tr>
      <tr><th>Dual-Mesh Convergence</th><td class="mono">${verification.meshConvergenceDiffPct !== null ? `±${(verification.dropUncertaintyMv ?? 0).toFixed(2)} mV (${verification.meshConvergenceDiffPct.toFixed(2)}%)` : "Not run"}</td><th>Worst-Case Corner (-10% Cu / 18μm / +25°C)</th><td class="mono">${verification.cornerWorstDropMv !== null ? `${verification.cornerWorstDropMv.toFixed(2)} mV · Via ${(verification.cornerWorstViaUtilPct ?? 0).toFixed(0)}%` : "Not run"}</td></tr>
    </tbody>
  </table>

  <h2>Component Terminal Voltage Drop</h2>
  <table>
    <thead><tr><th>RefDes</th><th>Role</th><th>Layer</th><th>Min Voltage</th><th>IR Drop</th><th>Current</th><th>Status</th></tr></thead>
    <tbody>${termRows}</tbody>
  </table>

  <h2>Via Current &amp; IPC-2152 Utilization Ranking</h2>
  <table>
    <thead><tr><th>Via</th><th>Span</th><th>Drill</th><th>Current</th><th>IPC-2152 Limit</th><th>Load %</th><th>Via Drop</th><th>Status</th></tr></thead>
    <tbody>${viaRows || '<tr><td colspan="8">No active inter-layer vias</td></tr>'}</tbody>
  </table>

  <h2>Actionable Hotspots &amp; Engineering Suggestions</h2>
  <table>
    <thead><tr><th>Hotspot</th><th>Layer</th><th>Coordinate</th><th>Peak Value</th><th>Severity</th><th>Suggestion</th></tr></thead>
    <tbody>${hotspotRows || '<tr><td colspan="6">No critical hotspots detected</td></tr>'}</tbody>
  </table>

  <div class="note">
    Disclaimer: Solved by BoomFlow Pure-Rust 2.5D FVM electro-thermal engine for rapid in-design power integrity screening. For formal production sign-off, cross-verify critical nets in Ansys SIwave or Cadence Sigrity PowerDC.
  </div>
</div>
</body>
</html>`;
}
