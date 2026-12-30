// Excellon NC drill / NC route parser for Allegro nctape .drl / .rou / .xln / .nc files.
// Pure ES2022, zero dependencies. All emitted coordinates and diameters are millimetres.
// Output document shape is compatible with the RS-274X Gerber renderer.

const MM_PER_INCH = 25.4;
const TWO_PI = Math.PI * 2;

function normalizedSweep(a0, a1, cw) {
  let sweep = a1 - a0;
  if (cw) {
    while (sweep > 0) sweep -= TWO_PI;
    while (sweep <= -TWO_PI) sweep += TWO_PI;
  } else {
    while (sweep < 0) sweep += TWO_PI;
    while (sweep >= TWO_PI) sweep -= TWO_PI;
  }
  return sweep;
}

function arcFromRadius(x1, y1, x2, y2, radius, cw) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const d = Math.hypot(dx, dy);
  if (d < 1e-9 || radius + 1e-9 < d / 2) return null;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const h = Math.sqrt(Math.max(0, radius * radius - (d / 2) * (d / 2)));
  const nx = -dy / d;
  const ny = dx / d;
  const cands = [
    { cx: mx + h * nx, cy: my + h * ny },
    { cx: mx - h * nx, cy: my - h * ny }
  ];
  let best = null;
  for (const c of cands) {
    const a0 = Math.atan2(y1 - c.cy, x1 - c.cx);
    const a1 = Math.atan2(y2 - c.cy, x2 - c.cx);
    const sweep = normalizedSweep(a0, a1, cw);
    if (!best || Math.abs(sweep) < Math.abs(best.sweep)) {
      best = {
        cx: c.cx,
        cy: c.cy,
        r: Math.hypot(x1 - c.cx, y1 - c.cy),
        a0,
        sweep
      };
    }
  }
  return best;
}

function arcBoundsPoints(prim) {
  const pts = [
    { x: prim.x1, y: prim.y1 },
    { x: prim.x2, y: prim.y2 }
  ];
  const a0 = Math.atan2(prim.y1 - prim.cy, prim.x1 - prim.cx);
  for (let k = 0; k < 4; k++) {
    const ang = (k * Math.PI) / 2;
    let delta = ang - a0;
    if (prim.sweep >= 0) {
      while (delta < 0) delta += TWO_PI;
      if (delta <= prim.sweep + 1e-9) {
        pts.push({ x: prim.cx + prim.r * Math.cos(ang), y: prim.cy + prim.r * Math.sin(ang) });
      }
    } else {
      while (delta > 0) delta -= TWO_PI;
      if (delta >= prim.sweep - 1e-9) {
        pts.push({ x: prim.cx + prim.r * Math.cos(ang), y: prim.cy + prim.r * Math.sin(ang) });
      }
    }
  }
  return pts;
}

export function isExcellon(text, fileName = "") {
  const src = String(text || "");
  if (/%FS|%ADD|%AM|%MOMM|%MOIN|G36\*|G37\*/.test(src)) return false;
  const name = String(fileName || "").toLowerCase();
  if (/\bM48\b/.test(src) || /\bT\d{1,3}C[+-]?\d/.test(src)) return true;
  if (/\.(drl|rou|xln|nc|drill)$/.test(name) && /\b(T\d{1,3}\b|X[-+]?\d|Y[-+]?\d|G0[0-3]|METRIC|INCH)/.test(src)) {
    return true;
  }
  return false;
}

// Some Allegro nctape/ncroute files omit ;FILE_FORMAT (nc_param.txt HEADER none).
// Infer the fixed-point format from coordinate width, the physical constraint that
// consecutive points (slot length or spacing between neighbouring drill holes)
// cannot be smaller than the tool diameter, and ;EXTENTS used only as a board
// scale hint (often in database units such as mil or 0.01 mm, so it must never be
// compared directly against coordinates in output units).
function inferCoordinateFormat(lines, extents, unitScale, toolDias) {
  const lengths = [];
  const samples = [];
  const points = [];
  let inData = false;
  let lastX = null, lastY = null;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    const u = t.toUpperCase();
    if (t.startsWith(";")) continue;
    if (/^%$/.test(u) || /^M95\b/.test(u) || /^T\d{1,3}$/.test(u)) { inData = true; continue; }
    if (!inData && (/^M48\b/.test(u) || /^METRIC\b/.test(u) || /^INCH/.test(u) || /^T\d{1,3}C/.test(u))) continue;
    const fields = parseFieldList(t);
    let fx = null, fy = null;
    for (const f of fields) {
      if ((f.letter === "X" || f.letter === "Y") && !f.value.includes(".")) {
        lengths.push(f.value.replace(/^[+-]/, "").length);
        if (inData) samples.push(f);
        if (f.letter === "X") fx = f;
        else fy = f;
      }
    }
    if (inData && (fx || fy)) {
      points.push({ x: fx ? fx.value : lastX, y: fy ? fy.value : lastY });
      lastX = fx ? fx.value : lastX;
      lastY = fy ? fy.value : lastY;
    }
  }
  if (!lengths.length) return null;
  // LZ may omit leading zeros, so allow one extra digit beyond the longest string.
  const maxLen = lengths.reduce((a, b) => Math.max(a, b), 0);
  const baseTotal = Math.max(6, Math.min(12, maxLen));
  const totals = [baseTotal];
  if (baseTotal < 12) totals.push(baseTotal + 1);
  const candidates = [];
  for (const total of totals) {
    for (let i = 2; i <= Math.min(6, total - 2); i++) {
      candidates.push({ xInt: i, xDec: total - i, extended: total > maxLen });
    }
  }
  const fallback = candidates[0];
  const warn = (c) => `No ;FILE_FORMAT header; inferred ${c.xInt}:${c.xDec} from coordinate width, tool size${extents ? " and ;EXTENTS" : ""}`;
  if (!samples.length) return { ...fallback, warning: warn(fallback) };

  const minTool = toolDias && toolDias.length ? Math.min(...toolDias) * unitScale : 0;
  const extW = extents ? Math.abs(extents[2] - extents[0]) : 0;
  const extH = extents ? Math.abs(extents[3] - extents[1]) : 0;
  // ;EXTENTS is commonly in database units (mil = 0.0254 mm, or 0.01 mm), not
  // necessarily in the output coordinate unit. Consider all plausible scales.
  const boardHints = extW > 0 && extH > 0
    ? [0.01, 0.0254, 1].map((k) => ({ w: extW * k, h: extH * k }))
        .filter((b) => b.w >= 1 && b.w <= 500)
    : [];

  let best = null;
  let bestScore = Infinity;
  for (const cand of candidates) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const f of samples) {
      const v = parseCoord(f.value, cand.xInt, cand.xDec, unitScale, true);
      if (v === null) continue;
      if (f.letter === "X") { minX = Math.min(minX, v); maxX = Math.max(maxX, v); }
      else { minY = Math.min(minY, v); maxY = Math.max(maxY, v); }
    }
    const w = maxX - minX;
    const h = maxY - minY;
    if (!(w > 0 || h > 0)) continue;
    let score = cand.extended ? 0.2 : 0;

    // Consecutive points (slot endpoints or neighbouring holes) must be at least
    // one tool diameter apart; otherwise the chosen scale collapses distinct holes.
    if (minTool > 0 && points.length >= 2) {
      let minSeg = Infinity;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        if (a.x === null || a.y === null || b.x === null || b.y === null) continue;
        const ax = parseCoord(a.x, cand.xInt, cand.xDec, unitScale, true);
        const ay = parseCoord(a.y, cand.xInt, cand.xDec, unitScale, true);
        const bx = parseCoord(b.x, cand.xInt, cand.xDec, unitScale, true);
        const by = parseCoord(b.y, cand.xInt, cand.xDec, unitScale, true);
        if (ax === null || ay === null || bx === null || by === null) continue;
        const d = Math.hypot(bx - ax, by - ay);
        if (d > 1e-9) minSeg = Math.min(minSeg, d);
      }
      if (Number.isFinite(minSeg) && minSeg < minTool * 0.9) {
        score += 100 * (1 - minSeg / (minTool * 0.9));
      }
    }

    if (boardHints.length) {
      let minPenalty = Infinity;
      for (const b of boardHints) {
        const ratio = Math.max(w / b.w, h / b.h);
        const penalty = ratio <= 1.05 ? 2 * (1 - ratio) : 10 + 5 * Math.log10(ratio);
        minPenalty = Math.min(minPenalty, penalty);
      }
      score += minPenalty;
    }
    if (score < bestScore) { best = cand; bestScore = score; }
  }
  const chosen = best || fallback;
  return { ...chosen, warning: warn(chosen) };
}

function parseFields(str) {
  const out = {};
  const list = parseFieldList(str);
  for (const f of list) out[f.letter] = f.value;
  return out;
}

function parseFieldList(str) {
  const out = [];
  const re = /([XYRIJ])([+-]?(?:\d+(?:\.\d*)?|\.\d+))/gi;
  let m;
  while ((m = re.exec(str)) !== null) {
    out.push({ letter: m[1].toUpperCase(), value: m[2] });
  }
  return out;
}

function parseCoord(raw, intDigits, decDigits, unitScale, leadingZerosStripped = true) {
  if (raw === undefined || raw === null || raw === "") return null;
  let s = String(raw).trim();
  let neg = false;
  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  if (!s) return null;
  let v;
  if (s.includes(".")) {
    v = parseFloat(s);
  } else {
    const total = Math.max(1, intDigits + decDigits);
    if (s.length < total) s = leadingZerosStripped ? s.padStart(total, "0") : s.padEnd(total, "0");
    // Never silently truncate leading digits: a wrong default format must not fold
    // coordinates into a small bogus range. Use the actual integer width instead.
    const width = Math.max(total, s.length);
    if (decDigits <= 0) {
      v = parseInt(s, 10) || 0;
    } else {
      v = parseInt(s.slice(0, width - decDigits), 10) || 0;
      v += (parseInt(s.slice(width - decDigits), 10) || 0) / Math.pow(10, decDigits);
    }
  }
  if (!Number.isFinite(v)) return null;
  return (neg ? -v : v) * unitScale;
}

export function parseExcellon(text, name = "unnamed.drl") {
  const warnings = [];
  const src = String(text || "").replace(/\r\n?/g, "\n");
  if (/[\u0000-\u0008\u000e-\u001f]/.test(src)) {
    warnings.push("Binary control bytes detected: binary Excellon is not supported");
  }
  const lines = src.split("\n");

  // Pre-scan header metadata so tool diameters and coordinates use the final unit/format.
  let unit = "MM";
  let unitScale = 1; // mm per Excellon coordinate unit
  let xInt = 2;
  let xDec = 4;
  let leadingZerosStripped = true;
  let hasExplicitFormat = false;
  let drillType = "";
  let extents = null;
  const toolDias = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const upperLine = trimmed.toUpperCase();
    if (trimmed && !trimmed.startsWith(";") && /\bT\d{1,3}\b/.test(upperLine) && !/^M48/.test(upperLine)
      && !/^T\d{1,3}C/.test(upperLine)) break;
    const fmtMatch = /(?:FILE_FORMAT|FORMAT)\s*=?\s*\{?(\d+)\s*:\s*(\d+)/i.exec(rawLine);
    if (fmtMatch) {
      xInt = Math.max(1, Math.min(6, parseInt(fmtMatch[1], 10)));
      xDec = Math.max(0, Math.min(6, parseInt(fmtMatch[2], 10)));
      hasExplicitFormat = true;
    }
    const extMatch = /;EXTENTS:\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+))\s+([-+]?(?:\d+(?:\.\d*)?|\.\d+))\s+([-+]?(?:\d+(?:\.\d*)?|\.\d+))\s+([-+]?(?:\d+(?:\.\d*)?|\.\d+))/i.exec(rawLine);
    if (extMatch) extents = [1, 2, 3, 4].map((k) => parseFloat(extMatch[k]));
    const typeMatch = /;TYPE\s*=\s*([A-Z0-9_-]+)/i.exec(rawLine);
    if (typeMatch) drillType = typeMatch[1].toUpperCase();
    const toolDef = /^T\d{1,3}C([+-]?(?:\d+(?:\.\d*)?|\.\d+))/i.exec(trimmed);
    if (toolDef) {
      const dia = parseFloat(toolDef[1]);
      if (Number.isFinite(dia) && dia > 0) toolDias.push(dia);
    }
    if (/\bMETRIC\b/.test(upperLine)) { unit = "MM"; unitScale = 1; leadingZerosStripped = !/\bTZ\b/.test(upperLine); }
    if (/\bINCH(?:ES)?\b/.test(upperLine)) { unit = "INCH"; unitScale = MM_PER_INCH; leadingZerosStripped = !/\bTZ\b/.test(upperLine); }
    if (/^%/.test(trimmed) || /^M95\b/.test(upperLine)) break;
  }
  if (!hasExplicitFormat) {
    const inferred = inferCoordinateFormat(lines, extents, unitScale, toolDias);
    if (inferred) {
      xInt = inferred.xInt;
      xDec = inferred.xDec;
      if (inferred.warning) warnings.push(inferred.warning);
    }
  }

  let incremental = false;
  let inHeader = true;
  let sawM48 = false;
  let sawEnd = false;
  let slotMode = false;
  let slotStart = null;

  const tools = {};
  const apertures = {};
  const apertureUsage = {};
  const primitives = [];
  let curX = 0;
  let curY = 0;
  let currentTool = null;

  const getTool = (code) => tools[code];

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    let line = lines[lineNo].trim();
    if (!line) continue;
    const comment = line.startsWith(";");
    const upper = line.toUpperCase();

    if (comment) {
      const fmtMatch = /(?:FILE_FORMAT|FORMAT)\s*=?\s*\{?(\d+)\s*:\s*(\d+)/i.exec(line);
      if (fmtMatch) {
        xInt = Math.max(1, Math.min(6, parseInt(fmtMatch[1], 10)));
        xDec = Math.max(0, Math.min(6, parseInt(fmtMatch[2], 10)));
      }
      const typeMatch = /;TYPE\s*=\s*([A-Z0-9_-]+)/i.exec(line);
      if (typeMatch) drillType = typeMatch[1].toUpperCase();
      continue;
    }

    if (upper === "M48" || /^M48\b/.test(upper)) {
      sawM48 = true;
      inHeader = true;
      continue;
    }
    if (upper === "%" || upper === "M95" || upper === "M30" || upper === "M18" || upper === "M00" || upper === "M01") {
      if (upper === "%" || upper === "M95") inHeader = false;
      if (upper === "M30") sawEnd = true;
      continue;
    }
    if (upper === "M15") {
      // M15 begins a milled slot at the current tool position (set by the preceding G00).
      slotMode = true;
      slotStart = { x: curX, y: curY };
      continue;
    }
    if (upper === "M16") {
      if (slotMode && slotStart && currentTool !== null
        && Math.hypot(curX - slotStart.x, curY - slotStart.y) > 1e-6) {
        primitives.push({ type: "line", d: currentTool, x1: slotStart.x, y1: slotStart.y, x2: curX, y2: curY, polarity: "D", slot: true });
        apertureUsage[currentTool] = (apertureUsage[currentTool] || 0) + 1;
      }
      slotMode = false;
      slotStart = null;
      continue;
    }
    if (upper === "G90") { incremental = false; continue; }
    if (upper === "G91") { incremental = true; continue; }
    if (/^G0?[057]\b/.test(upper)) continue; // G05 / G07 / G75 misc drill modes

    // Unit declarations (usually in header, tolerate anywhere)
    if (/\bMETRIC\b/.test(upper)) {
      unit = "MM";
      unitScale = 1;
      leadingZerosStripped = !/\bTZ\b/.test(upper);
      continue;
    }
    if (/\bINCH(?:ES)?\b/.test(upper)) {
      unit = "INCH";
      unitScale = MM_PER_INCH;
      leadingZerosStripped = !/\bTZ\b/.test(upper);
      continue;
    }

    // Tool definition: T01C0.3000[,F...,S...]
    const toolDef = /^T(\d{1,3})C([+-]?(?:\d+(?:\.\d*)?|\.\d+))/i.exec(line);
    if (toolDef) {
      const code = parseInt(toolDef[1], 10);
      const rawDia = toolDef[2];
      let dia = rawDia.includes(".")
        ? parseFloat(rawDia)
        : (parseFloat(rawDia) || 0) / Math.pow(10, xDec);
      dia *= unitScale;
      if (dia > 0) {
        tools[code] = { code, diameter: dia };
        apertures[code] = {
          code,
          shape: "C",
          diameter: dia,
          shapes: [{ shape: "C", cx: 0, cy: 0, diameter: dia, rotation: 0 }]
        };
      } else {
        warnings.push(`Line ${lineNo + 1}: invalid diameter for T${code}`);
      }
      continue;
    }

    // Tool selection: T01 / T00 (cancel)
    const toolSel = /^T(\d{1,3})\b/i.exec(line);
    if (toolSel && !/[XY]/.test(upper)) {
      const code = parseInt(toolSel[1], 10);
      currentTool = code === 0 ? null : code;
      if (code !== 0 && !getTool(code)) {
        warnings.push(`Line ${lineNo + 1}: T${code} selected without tool definition`);
      }
      continue;
    }

    // Coordinate block: X..Y..[R..][G85X..Y..]; fields are often concatenated without spaces.
    const g85Pos = upper.indexOf("G85");
    const mainFields = parseFields(g85Pos >= 0 ? line.slice(0, g85Pos) : line);
    const slotFields = g85Pos >= 0 ? parseFields(line.slice(g85Pos + 3)) : {};
    if (g85Pos >= 0 && mainFields.X === undefined && mainFields.Y === undefined) {
      // G85X..Y..X..Y.. form: both slot endpoints follow the G85 code.
      const fl = parseFieldList(line.slice(g85Pos + 3));
      const xs = fl.filter((f) => f.letter === "X");
      const ys = fl.filter((f) => f.letter === "Y");
      if (xs.length >= 2 && ys.length >= 2 && currentTool !== null && getTool(currentTool)) {
        const x1 = parseCoord(xs[0].value, xInt, xDec, unitScale, leadingZerosStripped);
        const y1 = parseCoord(ys[0].value, xInt, xDec, unitScale, leadingZerosStripped);
        const x2 = parseCoord(xs[1].value, xInt, xDec, unitScale, leadingZerosStripped);
        const y2 = parseCoord(ys[1].value, xInt, xDec, unitScale, leadingZerosStripped);
        if (x1 !== null && y1 !== null && x2 !== null && y2 !== null) {
          primitives.push({ type: "line", d: currentTool, x1, y1, x2, y2, polarity: "D", slot: true });
          apertureUsage[currentTool] = (apertureUsage[currentTool] || 0) + 1;
          curX = x2;
          curY = y2;
        }
      }
      continue;
    }
    const arcCw = /G0*2(?![0-9])/.test(upper) ? true
      : (/G0*3(?![0-9])/.test(upper) ? false : null);
    const hasArcFields = arcCw !== null
      && (mainFields.I !== undefined || mainFields.J !== undefined || mainFields.R !== undefined);
    if (mainFields.X !== undefined || mainFields.Y !== undefined || hasArcFields) {
      inHeader = false;
      const nx = mainFields.X !== undefined
        ? parseCoord(mainFields.X, xInt, xDec, unitScale, leadingZerosStripped)
        : (incremental ? 0 : curX);
      const ny = mainFields.Y !== undefined
        ? parseCoord(mainFields.Y, xInt, xDec, unitScale, leadingZerosStripped)
        : (incremental ? 0 : curY);
      if (nx === null || ny === null) {
        warnings.push(`Line ${lineNo + 1}: invalid coordinate`);
        continue;
      }
      const nextX = incremental ? curX + nx : nx;
      const nextY = incremental ? curY + ny : ny;
      const tool = currentTool !== null ? getTool(currentTool) : null;
      const repeat = mainFields.R !== undefined ? Math.max(1, Math.min(1000, parseInt(mainFields.R, 10) || 1)) : 1;

      if (slotMode) {
        // G00 inside M15..M16 repositions to a new slot start; G01 routes to the end.
        if (/^G0*0(?![0-9])/.test(upper)) slotStart = { x: nextX, y: nextY };
        else if (!slotStart) slotStart = { x: nextX, y: nextY };
        curX = nextX;
        curY = nextY;
        continue;
      }

      if (/G0*0(?![0-9])/.test(upper) || /G0*1(?![0-9])/.test(upper)) {
        // G00 rapid positioning / G01 linear routing is a move, not a drilled hole.
        // Coordinates are often concatenated (G00X2000Y2000), so no word boundary.
        if (/G0*1(?![0-9])/.test(upper) && tool) {
          primitives.push({ type: "line", d: currentTool, x1: curX, y1: curY, x2: nextX, y2: nextY, polarity: "D", route: true });
          apertureUsage[currentTool] = (apertureUsage[currentTool] || 0) + 1;
        }
        curX = nextX;
        curY = nextY;
        continue;
      }

      if (!tool) {
        warnings.push(`Line ${lineNo + 1}: coordinate without active tool`);
        curX = nextX;
        curY = nextY;
        continue;
      }

      if (arcCw !== null || (slotFields.X === undefined && slotFields.Y === undefined && hasArcFields)) {
        // G02 / G03 circular routing: I/J = center offset from start point, R = radius.
        let geo = null;
        if (mainFields.I !== undefined || mainFields.J !== undefined) {
          const ox = mainFields.I !== undefined
            ? parseCoord(mainFields.I, xInt, xDec, unitScale, leadingZerosStripped) : 0;
          const oy = mainFields.J !== undefined
            ? parseCoord(mainFields.J, xInt, xDec, unitScale, leadingZerosStripped) : 0;
          if (ox !== null && oy !== null) {
            const cx = curX + ox;
            const cy = curY + oy;
            const r = Math.hypot(curX - cx, curY - cy);
            if (r > 1e-6) {
              const a0 = Math.atan2(curY - cy, curX - cx);
              const full = Math.hypot(nextX - curX, nextY - curY) < 1e-6;
              const a1 = Math.atan2(nextY - cy, nextX - cx);
              geo = { cx, cy, r, a0, sweep: full ? (arcCw ? -TWO_PI : TWO_PI) : normalizedSweep(a0, a1, arcCw) };
            }
          }
        } else if (mainFields.R !== undefined) {
          const radius = parseCoord(mainFields.R, xInt, xDec, unitScale, leadingZerosStripped);
          if (radius !== null && radius > 0) {
            geo = arcFromRadius(curX, curY, nextX, nextY, radius, arcCw);
          }
        }
        if (geo && Math.abs(geo.sweep) > 1e-6) {
          primitives.push({
            type: "arc", d: currentTool, x1: curX, y1: curY, x2: nextX, y2: nextY,
            cx: geo.cx, cy: geo.cy, r: geo.r, a0: geo.a0, sweep: geo.sweep,
            polarity: "D", route: true, slot: true
          });
          apertureUsage[currentTool] = (apertureUsage[currentTool] || 0) + 1;
        } else {
          warnings.push(`Line ${lineNo + 1}: invalid G0${arcCw ? 2 : 3} arc geometry`);
        }
        curX = nextX;
        curY = nextY;
        continue;
      }

      if (slotFields.X !== undefined || slotFields.Y !== undefined) {
        const sx = slotFields.X !== undefined ? parseCoord(slotFields.X, xInt, xDec, unitScale, leadingZerosStripped) : 0;
        const sy = slotFields.Y !== undefined ? parseCoord(slotFields.Y, xInt, xDec, unitScale, leadingZerosStripped) : 0;
        if (sx !== null && sy !== null) {
          const ex = incremental ? nextX + sx : sx;
          const ey = incremental ? nextY + sy : sy;
          primitives.push({ type: "line", d: currentTool, x1: nextX, y1: nextY, x2: ex, y2: ey, polarity: "D", slot: true });
          apertureUsage[currentTool] = (apertureUsage[currentTool] || 0) + 1;
          curX = ex;
          curY = ey;
        }
      } else {
        // R repeat steps along the most recent move vector (works in both absolute and incremental modes).
        const stepX = nextX - curX;
        const stepY = nextY - curY;
        for (let k = 0; k < repeat; k++) {
          const px = nextX + k * stepX;
          const py = nextY + k * stepY;
          primitives.push({ type: "flash", d: currentTool, x: px, y: py, polarity: "D", tool: currentTool });
          apertureUsage[currentTool] = (apertureUsage[currentTool] || 0) + 1;
        }
        curX = nextX + (repeat - 1) * stepX;
        curY = nextY + (repeat - 1) * stepY;
      }
      continue;
    }

    if (inHeader && !sawM48 && !/^[#\s]/.test(line)) {
      warnings.push(`Line ${lineNo + 1}: unrecognized header line`);
    }
  }

  if (!primitives.length) {
    warnings.push("No drill coordinates found");
  }
  if (!sawM48 && !sawEnd && !primitives.length) {
    warnings.push("Not a valid Excellon NC drill file");
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let flash = 0, line = 0, arc = 0;
  for (const p of primitives) {
    const ap = apertures[p.d];
    const r = ap ? ap.diameter / 2 : 0;
    if (p.type === "flash") {
      flash++;
      minX = Math.min(minX, p.x - r);
      minY = Math.min(minY, p.y - r);
      maxX = Math.max(maxX, p.x + r);
      maxY = Math.max(maxY, p.y + r);
    } else {
      if (p.type === "arc") arc++;
      else line++;
      const pts = p.type === "arc" ? arcBoundsPoints(p) : [{ x: p.x1, y: p.y1 }, { x: p.x2, y: p.y2 }];
      for (const pt of pts) {
        minX = Math.min(minX, pt.x - r);
        minY = Math.min(minY, pt.y - r);
        maxX = Math.max(maxX, pt.x + r);
        maxY = Math.max(maxY, pt.y + r);
      }
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0; minY = 0; maxX = 0; maxY = 0;
  }

  return {
    name,
    kind: "excellon",
    unit,
    format: { leadingZerosStripped, incremental, xInt, xDec, yInt: xInt, yDec: xDec },
    drillType,
    tools: Object.values(tools),
    apertures,
    macros: {},
    layers: [],
    primitives,
    stats: {
      total: primitives.length,
      flash,
      line,
      arc,
      region: 0,
      drill: flash,
      slot: line + arc,
      apertureCount: Object.keys(apertures).length,
      apertureUsage,
      warnings: warnings.slice(0, 50),
      warningCount: warnings.length
    },
    bbox: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
  };
}
