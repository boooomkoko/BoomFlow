// RS-274X Gerber parser (Ucamco spec 2019.06 / 2021.02) for Allegro .art / .gbr.
// Pure ES2022, zero dependencies. All coordinates and dimensions are emitted in millimetres.

const MM_PER_INCH = 25.4;
const TWO_PI = Math.PI * 2;

function tokenize(src) {
  const blocks = [];
  let i = 0;
  let buf = "";
  let inExt = false;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === "%") {
      if (inExt) {
        const body = buf.trim().replace(/\*+$/, "");
        if (body) blocks.push({ ext: true, body });
        buf = "";
        inExt = false;
      } else {
        const body = buf.trim();
        if (body) blocks.push({ ext: false, body });
        buf = "";
        inExt = true;
      }
      i++;
      continue;
    }
    if (!inExt && ch === "*") {
      const body = buf.trim();
      if (body) blocks.push({ ext: false, body });
      buf = "";
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  const tail = buf.trim().replace(/\*+$/, "");
  if (tail) blocks.push({ ext: inExt, body: tail });
  return blocks;
}

function splitWords(body) {
  const out = [];
  const re = /([A-Za-z])([+-]?(?:\d+(?:\.\d*)?|\.\d+)?)/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    out.push({ letter: m[1].toUpperCase(), value: m[2] });
  }
  return out;
}

function parseCoord(raw, intDigits, decDigits, leadingZerosStripped) {
  if (raw === undefined || raw === "" || raw === null) return null;
  let s = String(raw).trim();
  let neg = false;
  if (s.startsWith("-")) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  if (!s) return null;
  if (s.includes(".")) {
    const v = parseFloat(s);
    return Number.isFinite(v) ? (neg ? -v : v) : null;
  }
  const total = intDigits + decDigits;
  if (s.length < total) {
    s = leadingZerosStripped ? s.padStart(total, "0") : s.padEnd(total, "0");
  }
  if (decDigits <= 0) {
    const v = parseInt(s, 10) || 0;
    return neg ? -v : v;
  }
  let intPart;
  let decPart;
  if (s.length > total) {
    const cut = s.length - decDigits;
    intPart = s.slice(0, cut);
    decPart = s.slice(cut);
  } else {
    intPart = s.slice(0, intDigits);
    decPart = s.slice(intDigits);
  }
  const v = (parseInt(intPart || "0", 10) || 0) + (parseInt(decPart || "0", 10) || 0) / Math.pow(10, decPart.length);
  return neg ? -v : v;
}

// Safe arithmetic evaluator for aperture macro parameters (no eval / Function).
// Both RS-274X '$n' and legacy Allegro '#n' parameter references are supported.
function evalMacroNumber(expr, params) {
  let s = String(expr === undefined || expr === null ? "0" : expr).trim();
  s = s.replace(/[#$](\d+)/g, (_m, idx) => {
    const v = params[Number(idx) - 1];
    return v === undefined ? "0" : String(v);
  });
  const tokens = [];
  const re = /\s*(\d+(?:\.\d*)?|\.\d+|[+*/()+-])/g;
  let cursor = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index !== cursor) return parseFloat(s) || 0;
    tokens.push(m[1]);
    cursor = re.lastIndex;
  }
  if (cursor !== s.length || tokens.length === 0) return parseFloat(s) || 0;
  let pos = 0;
  function factor() {
    const t = tokens[pos];
    if (t === "+") { pos++; return factor(); }
    if (t === "-") { pos++; return -factor(); }
    if (t === "(") {
      pos++;
      const v = sum();
      if (tokens[pos] === ")") pos++;
      return v;
    }
    pos++;
    return parseFloat(t) || 0;
  }
  function product() {
    let v = factor();
    while (pos < tokens.length && (tokens[pos] === "*" || tokens[pos] === "/")) {
      const op = tokens[pos++];
      const rhs = factor();
      v = op === "*" ? v * rhs : (rhs === 0 ? 0 : v / rhs);
    }
    return v;
  }
  function sum() {
    let v = product();
    while (pos < tokens.length && (tokens[pos] === "+" || tokens[pos] === "-")) {
      const op = tokens[pos++];
      const rhs = product();
      v = op === "+" ? v + rhs : v - rhs;
    }
    return v;
  }
  return sum();
}

// Parse %AM body. Raw expressions are kept so $n/#n parameters are substituted at AD expansion.
function parseMacro(body, warnings) {
  const parts = body.split("*").map((s) => s.trim()).filter(Boolean);
  const header = parts.shift() || "";
  const name = header.replace(/^AM/i, "").split(",")[0].trim();
  const primitives = [];
  for (const p of parts) {
    const f = p.split(",").map((s) => s.trim());
    const code = parseInt(f[0], 10);
    if (!Number.isFinite(code) || code === 0) continue; // 0 = comment
    const raw = (i) => String(f[i] === undefined ? "0" : f[i]).trim();
    if (code === 1) {
      // 1, exposure, diameter, center X, center Y, [rotation]
      primitives.push({ code, exposure: raw(1), diameter: raw(2), cx: raw(3), cy: raw(4), rotation: f[5] ? raw(5) : "0" });
    } else if (code === 20) {
      // 20, exposure, width, start X, start Y, end X, end Y, [rotation]
      primitives.push({ code, exposure: raw(1), width: raw(2), x1: raw(3), y1: raw(4), x2: raw(5), y2: raw(6), rotation: f[7] ? raw(7) : "0" });
    } else if (code === 21) {
      // 21, exposure, width, height, center X, center Y, [rotation]
      primitives.push({ code, exposure: raw(1), width: raw(2), height: raw(3), cx: raw(4), cy: raw(5), rotation: f[6] ? raw(6) : "0" });
    } else if (code === 22) {
      // 22 (deprecated lower-left line), exposure, width, height, lower-left X, lower-left Y, [rotation]
      primitives.push({ code, exposure: raw(1), width: raw(2), height: raw(3), llx: raw(4), lly: raw(5), rotation: f[6] ? raw(6) : "0" });
    } else if (code === 4) {
      // 4, exposure, #vertices, start X, start Y, subsequent points..., [rotation]
      const n = Math.max(2, Math.round(evalMacroNumber(raw(2), [])));
      const pts = [{ x: raw(3), y: raw(4) }];
      for (let k = 1; k < n; k++) {
        pts.push({ x: raw(3 + k * 2), y: raw(4 + k * 2) });
      }
      const rotIdx = 3 + n * 2;
      primitives.push({ code, exposure: raw(1), vertices: raw(2), points: pts, rotation: f[rotIdx] ? raw(rotIdx) : "0" });
    } else if (code === 5) {
      // 5, exposure, #vertices, center X, center Y, diameter, [rotation]
      primitives.push({ code, exposure: raw(1), vertices: raw(2), cx: raw(3), cy: raw(4), diameter: raw(5), rotation: f[6] ? raw(6) : "0" });
    } else if (code === 6) {
      // 6 moire: center X, center Y, outer dia, ring thickness, gap, max rings, crosshair thickness, crosshair length, [rotation]
      primitives.push({
        code, cx: raw(1), cy: raw(2), outerDiameter: raw(3), ringThickness: raw(4),
        gap: raw(5), maxRings: raw(6), crossThickness: raw(7), crossLength: raw(8),
        rotation: f[9] ? raw(9) : "0"
      });
    } else if (code === 7) {
      // 7 thermal: center X, center Y, outer diameter, inner diameter, gap thickness, [rotation]
      primitives.push({ code, cx: raw(1), cy: raw(2), outerDiameter: raw(3), innerDiameter: raw(4), gap: raw(5), rotation: f[6] ? raw(6) : "0" });
    } else {
      warnings.push(`Unsupported aperture macro primitive ${code} in AM${name}`);
    }
  }
  return { name, primitives };
}

function expandMacro(macro, params, unitScale, warnings) {
  const num = (expr) => evalMacroNumber(String(expr === undefined ? "0" : expr), params);
  const len = (expr) => num(expr) * unitScale;
  const deg = (expr) => (num(expr) * Math.PI) / 180;
  const exp = (expr) => (expr === undefined ? 1 : num(expr)) >= 0.5 ? 1 : 0;
  const shapes = [];
  for (const p of macro.primitives) {
    const rot = deg(p.rotation);
    if (p.code === 1) {
      shapes.push({
        shape: "C", exposure: exp(p.exposure),
        cx: len(p.cx), cy: len(p.cy), diameter: Math.max(0, len(p.diameter)), rotation: rot
      });
    } else if (p.code === 20) {
      shapes.push({
        shape: "LINE", exposure: exp(p.exposure),
        x1: len(p.x1), y1: len(p.y1), x2: len(p.x2), y2: len(p.y2),
        width: Math.max(0, len(p.width)), rotation: rot
      });
    } else if (p.code === 21) {
      shapes.push({
        shape: "R", exposure: exp(p.exposure),
        cx: len(p.cx), cy: len(p.cy), width: Math.max(0, len(p.width)),
        height: Math.max(0, len(p.height)), rotation: rot
      });
    } else if (p.code === 22) {
      shapes.push({
        shape: "R", exposure: exp(p.exposure),
        cx: len(p.llx) + len(p.width) / 2, cy: len(p.lly) + len(p.height) / 2,
        width: Math.max(0, len(p.width)), height: Math.max(0, len(p.height)), rotation: rot
      });
    } else if (p.code === 4) {
      const n = Math.max(2, Math.round(num(p.vertices)));
      const pts = p.points.slice(0, n).map((pt) => ({ x: len(pt.x), y: len(pt.y) }));
      shapes.push({ shape: "OUTLINE", exposure: exp(p.exposure), points: pts, rotation: rot });
    } else if (p.code === 5) {
      shapes.push({
        shape: "P", exposure: exp(p.exposure),
        cx: len(p.cx), cy: len(p.cy), vertices: Math.max(3, Math.round(num(p.vertices))),
        diameter: Math.max(0, len(p.diameter)), rotation: rot
      });
    } else if (p.code === 6) {
      shapes.push({
        shape: "MOIRE", exposure: 1,
        cx: len(p.cx), cy: len(p.cy), outerDiameter: Math.max(0, len(p.outerDiameter)),
        ringThickness: Math.max(0, len(p.ringThickness)), gap: Math.max(0, len(p.gap)),
        maxRings: Math.max(0, Math.round(num(p.maxRings))),
        crossThickness: Math.max(0, len(p.crossThickness)),
        crossLength: Math.max(0, len(p.crossLength)), rotation: rot
      });
    } else if (p.code === 7) {
      shapes.push({
        shape: "THERMAL", exposure: 1,
        cx: len(p.cx), cy: len(p.cy),
        outerDiameter: Math.max(0, len(p.outerDiameter)),
        innerDiameter: Math.max(0, len(p.innerDiameter)),
        gap: Math.max(0, len(p.gap)), rotation: rot
      });
    }
  }
  if (!shapes.length) warnings.push(`Macro ${macro.name} expanded to zero primitives`);
  return shapes;
}

// Standard AD parameters use 'X' as separator; tolerate ',' as well.
function adFields(rest) {
  return rest.replace(/\*.*$/, "").replace(/,/g, "X").split(/X/i).map((s) => s.trim()).filter((s) => s.length > 0);
}

function parseAperture(body, macros, unitScale, warnings) {
  const clean = body.trim().replace(/\*+$/, "");
  // Legacy Allegro macro aperture: %ADD11MACRO11*% (no 'Y,' type letter).
  const legacy = /^ADD(\d+)([A-Za-z][A-Za-z0-9_.-]*)(.*)$/.exec(clean);
  if (legacy && macros[legacy[2]]) {
    const code = String(parseInt(legacy[1], 10));
    const macro = macros[legacy[2]];
    const params = adFields(legacy[3]).map((f) => evalMacroNumber(f, []));
    return {
      code, shape: "Y", macroName: legacy[2],
      shapes: expandMacro(macro, params, unitScale, warnings)
    };
  }
  const m = /^ADD(\d+)([A-Za-z])(.*)$/.exec(clean);
  if (!m) return null;
  const code = String(parseInt(m[1], 10));
  const shape = m[2].toUpperCase();
  const fields = adFields(m[3]);
  const num = (i) => parseFloat(fields[i] || "0") * unitScale || 0;
  if (shape === "C") {
    const diameter = num(0);
    const hole = fields.length > 1 ? num(1) : 0;
    return { code, shape: "C", diameter, hole, shapes: [{ shape: "C", exposure: 1, cx: 0, cy: 0, diameter, hole, rotation: 0 }] };
  }
  if (shape === "R" || shape === "O") {
    const width = num(0);
    const height = fields.length > 1 ? num(1) : width;
    const hole = fields.length > 2 ? num(2) : 0;
    return { code, shape, width, height, hole, rotation: 0, shapes: [{ shape, exposure: 1, cx: 0, cy: 0, width, height, hole, rotation: 0 }] };
  }
  if (shape === "P") {
    const diameter = num(0);
    const vertices = Math.max(3, Math.round(parseFloat(fields[1] || "0") || 0));
    const rotation = ((parseFloat(fields[2] || "0") || 0) * Math.PI) / 180;
    const hole = fields.length > 3 ? num(3) : 0;
    return { code, shape: "P", diameter, vertices, rotation, hole, shapes: [{ shape: "P", exposure: 1, cx: 0, cy: 0, diameter, vertices, hole, rotation }] };
  }
  if (shape === "Y") {
    const macroName = String(fields[0] || "").trim();
    const macro = macros[macroName];
    if (!macro) {
      warnings.push(`D${code} references undefined macro ${macroName}`);
      return { code, shape: "UNKNOWN", shapes: [] };
    }
    const params = fields.slice(1).map((f) => evalMacroNumber(f, []));
    const shapes = expandMacro(macro, params, unitScale, warnings);
    return { code, shape: "Y", macroName, shapes };
  }
  warnings.push(`Unsupported aperture type ${shape} for D${code}`);
  return { code, shape: "UNKNOWN", shapes: [] };
}

// Compute arc center and sweep according to G74 (single quadrant) / G75 (multi quadrant).
function arcGeometry(x1, y1, x2, y2, cx, cy, cw, quadrant) {
  const r1 = Math.hypot(x1 - cx, y1 - cy);
  const r2 = Math.hypot(x2 - cx, y2 - cy);
  const r = (r1 + r2) / 2;
  if (!Number.isFinite(r) || r <= 1e-9) {
    return { cx, cy, r: 0, a0: 0, sweep: 0, full: false, degenerate: true };
  }
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  const full = Math.hypot(x1 - x2, y1 - y2) < 1e-6;
  let sweep;
  if (full) {
    sweep = cw ? -TWO_PI : TWO_PI;
  } else if (quadrant === "G74") {
    // Single quadrant mode: arc must span at most 90 degrees.
    let ccwSweep = a1 - a0;
    while (ccwSweep < 0) ccwSweep += TWO_PI;
    while (ccwSweep >= TWO_PI) ccwSweep -= TWO_PI;
    const cwSweep = ccwSweep - TWO_PI;
    sweep = Math.abs(ccwSweep) <= Math.abs(cwSweep) ? ccwSweep : cwSweep;
  } else {
    // Direction-based sweep (G02 clockwise = negative, G03 counter-clockwise = positive).
    // For compliant G74 arcs this is automatically <= 90 degrees; for legacy Allegro
    // files that emit G74 with multi-quadrant arcs this still yields the intended arc.
    sweep = a1 - a0;
    if (cw) {
      while (sweep > 0) sweep -= TWO_PI;
      while (sweep <= -TWO_PI) sweep += TWO_PI;
    } else {
      while (sweep < 0) sweep += TWO_PI;
      while (sweep >= TWO_PI) sweep -= TWO_PI;
    }
  }
  return { cx, cy, r, a0, sweep, full, degenerate: false, ellipseMismatch: Math.abs(r1 - r2) > Math.max(0.005, r * 0.002) };
}

function sampleArcPoints(geo, tol = 0.005) {
  if (geo.degenerate) return [];
  const maxAngle = geo.r > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / geo.r)) : Math.PI / 4;
  const steps = Math.max(2, Math.min(2000, Math.ceil(Math.abs(geo.sweep) / Math.max(0.01, maxAngle))));
  const pts = [];
  for (let k = 1; k <= steps; k++) {
    const a = geo.a0 + (geo.sweep * k) / steps;
    pts.push({ x: geo.cx + geo.r * Math.cos(a), y: geo.cy + geo.r * Math.sin(a) });
  }
  return pts;
}

function applyStepRepeat(sr, primitives, warnings) {
  if (!sr || (sr.countX <= 1 && sr.countY <= 1)) return primitives;
  const out = [];
  const maxTotal = 1000000;
  for (let ix = 0; ix < sr.countX; ix++) {
    for (let iy = 0; iy < sr.countY; iy++) {
      const dx = ix * sr.stepX;
      const dy = iy * sr.stepY;
      for (const p of primitives) {
        if (out.length >= maxTotal) {
          warnings.push("Step-and-repeat truncated at 1,000,000 primitives");
          return out;
        }
        out.push(translatePrimitive(p, dx, dy));
      }
    }
  }
  return out;
}

function translatePrimitive(p, dx, dy) {
  if (p.type === "line" || p.type === "arc") {
    return {
      ...p,
      x1: p.x1 + dx, y1: p.y1 + dy,
      x2: p.x2 + dx, y2: p.y2 + dy,
      cx: p.cx === undefined ? undefined : p.cx + dx,
      cy: p.cy === undefined ? undefined : p.cy + dy
    };
  }
  if (p.type === "flash") {
    return { ...p, x: p.x + dx, y: p.y + dy };
  }
  if (p.type === "region") {
    return {
      ...p,
      contours: p.contours.map((c) => c.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })))
    };
  }
  return p;
}

function apertureExtent(ap) {
  if (!ap || !ap.shapes || !ap.shapes.length) return 0;
  let max = 0;
  for (const s of ap.shapes) {
    const rot = s.rotation || 0;
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    const px = (s.cx || 0) * cos - (s.cy || 0) * sin;
    const py = (s.cx || 0) * sin + (s.cy || 0) * cos;
    let reach = 0;
    if (s.shape === "C") reach = (s.diameter || 0) / 2;
    else if (s.shape === "R" || s.shape === "O") reach = Math.hypot((s.width || 0) / 2, (s.height || 0) / 2);
    else if (s.shape === "P") reach = (s.diameter || 0) / 2;
    else if (s.shape === "LINE") {
      const corners = [
        [s.x1, s.y1], [s.x2, s.y2],
        [(s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2]
      ];
      for (const [x, y] of corners) {
        const rx = x * cos - y * sin;
        const ry = x * sin + y * cos;
        max = Math.max(max, Math.hypot(rx, ry) + (s.width || 0) / 2);
      }
      continue;
    } else if (s.shape === "OUTLINE" || s.shape === "POLY") {
      for (const pt of s.points || []) {
        const rx = pt.x * cos - pt.y * sin;
        const ry = pt.x * sin + pt.y * cos;
        max = Math.max(max, Math.hypot(rx, ry));
      }
      continue;
    } else if (s.shape === "THERMAL" || s.shape === "MOIRE") {
      max = Math.max(max, Math.hypot(px, py) + (s.outerDiameter || 0) / 2);
      continue;
    }
    max = Math.max(max, Math.hypot(px, py) + reach);
  }
  return max;
}

export function parseGerber(text, name = "unnamed.art") {
  const warnings = [];
  const src = String(text || "").replace(/\r\n?/g, "\n");
  const blocks = tokenize(src);

  let unitScale = 1; // mm per Gerber unit
  let unit = "MM";
  let fmt = { leadingZerosStripped: true, incremental: false, xInt: 2, xDec: 4, yInt: 2, yDec: 4 };
  let hasFormat = false;
  let hasUnit = false;
  let polarity = "D";
  let imageNegative = false;
  let quadrant = "G75";
  let interpolation = "G01";
  let regionMode = false;
  let endOfFile = false;
  let currentAperture = null;
  let activeSr = null;
  let srBlock = [];
  let curX = 0;
  let curY = 0;

  const macros = {};
  const apertures = {};
  const layers = [];
  const primitives = [];
  const regionContours = [];
  let regionPath = [];
  const apertureUsage = {};

  const coord = (raw, axis) => {
    if (raw === undefined) return null;
    const intD = axis === "X" ? fmt.xInt : fmt.yInt;
    const decD = axis === "X" ? fmt.xDec : fmt.yDec;
    const val = parseCoord(raw, intD, decD, fmt.leadingZerosStripped);
    return val === null ? null : val * unitScale;
  };

  const pushPrimitive = (p) => {
    p.polarity = polarity;
    if (activeSr) srBlock.push(p);
    else primitives.push(p);
    if (currentAperture && !regionMode) {
      apertureUsage[currentAperture] = (apertureUsage[currentAperture] || 0) + 1;
    }
  };

  const flushSrBlock = () => {
    if (!activeSr) return;
    const expanded = applyStepRepeat(activeSr, srBlock, warnings);
    for (const p of expanded) primitives.push(p);
    srBlock = [];
    activeSr = null;
  };

  const flushRegion = () => {
    if (regionPath.length >= 3) regionContours.push(regionPath);
    regionPath = [];
    if (regionContours.length) {
      pushPrimitive({ type: "region", contours: regionContours.map((c) => c.slice()) });
      regionContours.length = 0;
    }
  };

  let imageRotation = 0;
  let mirrorA = 0, mirrorB = 0;
  let scaleA = 1, scaleB = 1;
  let offsetA = 0, offsetB = 0;

  // Allegro packs several extended parameters in one %...% block, e.g.
  // %FSLAX25Y25*MOIN*% and %IR0*IPPOS*OFA0.00000B0.00000*MIA0B0*SFA1.00000B1.00000*%.
  // Aperture macros (%AM...) also use '*' as primitive separator and must NOT be split.
  const handleExt = (cmd) => {
    const head = cmd.slice(0, 2).toUpperCase();
    if (head === "FS") {
      const m = /^FS([LT])([AI])X(\d)(\d)Y(\d)(\d)/i.exec(cmd);
      if (m) {
        fmt = {
          leadingZerosStripped: m[1] === "L",
          incremental: m[2] === "I",
          xInt: parseInt(m[3], 10),
          xDec: parseInt(m[4], 10),
          yInt: parseInt(m[5], 10),
          yDec: parseInt(m[6], 10)
        };
        hasFormat = true;
      } else {
        warnings.push(`Unsupported format specifier: %${cmd}%`);
      }
    } else if (head === "MO") {
      if (/^MOIN/i.test(cmd)) { unit = "INCH"; unitScale = MM_PER_INCH; }
      else if (/^MOMM/i.test(cmd)) { unit = "MM"; unitScale = 1; }
      else warnings.push(`Unsupported unit: %${cmd}%`);
      hasUnit = true;
    } else if (head === "AM") {
      const macro = parseMacro(cmd, warnings);
      if (macro.name) macros[macro.name] = macro;
    } else if (head === "AD") {
      const ap = parseAperture(cmd, macros, unitScale, warnings);
      if (ap) apertures[ap.code] = ap;
    } else if (head === "SR") {
      flushSrBlock();
      const rest = cmd.slice(2).trim();
      if (rest) {
        const g = (letter) => {
          const m = new RegExp(`${letter}(\\d+)`, "i").exec(rest);
          return m ? parseInt(m[1], 10) : 1;
        };
        // SR I/J step values use the same %FS coordinate format as X/Y.
        const d = (letter) => {
          const m = new RegExp(`${letter}([+-]?\\d+(?:\\.\\d*)?)`, "i").exec(rest);
          if (!m) return 0;
          const v = coord(m[1], letter === "J" ? "Y" : "X");
          return v === null ? 0 : v;
        };
        activeSr = {
          countX: Math.max(1, g("X")),
          countY: Math.max(1, g("Y")),
          stepX: d("I"),
          stepY: d("J")
        };
      }
    } else if (head === "LP") {
      polarity = /^LPC/i.test(cmd) ? "C" : "D";
    } else if (head === "IP") {
      imageNegative = /^IPNEG/i.test(cmd);
    } else if (head === "LN") {
      layers.push({ name: cmd.slice(2).trim(), polarity });
    } else if (head === "IR") {
      imageRotation = parseFloat(cmd.slice(2)) || 0;
    } else if (head === "MI") {
      const a = /A(\d)/i.exec(cmd);
      const b = /B(\d)/i.exec(cmd);
      if (a) mirrorA = parseInt(a[1], 10) || 0;
      if (b) mirrorB = parseInt(b[1], 10) || 0;
    } else if (head === "OF" || head === "SF") {
      const a = /A([+-]?(?:\d+(?:\.\d*)?|\.\d+))/i.exec(cmd);
      const b = /B([+-]?(?:\d+(?:\.\d*)?|\.\d+))/i.exec(cmd);
      if (head === "OF") {
        if (a) offsetA = parseFloat(a[1]) * unitScale;
        if (b) offsetB = parseFloat(b[1]) * unitScale;
      } else {
        if (a) scaleA = parseFloat(a[1]) || 1;
        if (b) scaleB = parseFloat(b[1]) || 1;
      }
    } else if (head === "LM" || head === "LR" || head === "LS") {
      warnings.push(`Deprecated transform ignored: %${cmd}%`);
    }
    // AS, IJ, IN, PF, KO, TF, TA, TO, TD, IF are image/hint parameters: ignore safely.
  };

  const VALID_G = new Set([1, 2, 3, 36, 37, 74, 75, 70, 71, 90, 91]);
  for (const block of blocks) {
    const body = block.body;
    if (block.ext) {
      if (/^AM/i.test(body)) {
        handleExt(body);
      } else {
        for (const part of body.split("*")) {
          const cmd = part.trim();
          if (cmd) handleExt(cmd);
        }
      }
      continue;
    }

    // G04 is a comment block; its text may contain letters that look like coordinates.
    if (/^G0?4\b/i.test(body)) continue;

    const words = splitWords(body);
    if (!words.length) continue;

    const gCodes = [];
    let opCode = null;
    let xRaw, yRaw, iRaw, jRaw;
    for (const w of words) {
      const L = w.letter;
      const V = w.value;
      if (L === "G") {
        const n = parseInt(V, 10);
        if (VALID_G.has(n)) gCodes.push(n);
      } else if (L === "D") {
        if (V.length > 0) opCode = parseInt(V, 10);
      } else if (L === "M") {
        if (parseInt(V, 10) === 2) endOfFile = true; // M02
      } else if (L === "X") xRaw = V;
      else if (L === "Y") yRaw = V;
      else if (L === "I") iRaw = V;
      else if (L === "J") jRaw = V;
    }

    if (endOfFile) break;

    // G-codes are state changes, NOT standalone commands: Allegro emits them in the
    // same block as coordinates, e.g. G01X320780Y146680D02* or G03X...I...J...D01*.
    for (const gc of gCodes) {
      if (gc === 70) { unit = "INCH"; unitScale = MM_PER_INCH; hasUnit = true; }
      else if (gc === 71) { unit = "MM"; unitScale = 1; hasUnit = true; }
      else if (gc === 90) fmt.incremental = false;
      else if (gc === 91) fmt.incremental = true;
      else if (gc === 74 || gc === 75) quadrant = `G${gc}`;
      else if (gc === 1 || gc === 2 || gc === 3) interpolation = `G0${gc}`;
      else if (gc === 36) { regionMode = true; regionContours.length = 0; regionPath = []; }
      else if (gc === 37) { flushRegion(); regionMode = false; }
    }

    if (opCode !== null && opCode !== 1 && opCode !== 2 && opCode !== 3) {
      const code = String(opCode);
      if (!apertures[code]) warnings.push(`D${code} selected before definition`);
      currentAperture = code;
      continue;
    }

    const xVal = coord(xRaw, "X");
    const yVal = coord(yRaw, "Y");
    const nextX = xVal === null ? curX : (fmt.incremental ? curX + xVal : xVal);
    const nextY = yVal === null ? curY : (fmt.incremental ? curY + yVal : yVal);

    if (opCode === 2) {
      if (regionMode) {
        if (regionPath.length >= 3) regionContours.push(regionPath);
        regionPath = [];
      }
      curX = nextX;
      curY = nextY;
      continue;
    }

    if (opCode === 3) {
      if (regionMode) continue;
      if (!currentAperture) {
        warnings.push("D03 flash without selected aperture");
        curX = nextX; curY = nextY;
        continue;
      }
      pushPrimitive({ type: "flash", x: nextX, y: nextY, d: currentAperture });
      curX = nextX;
      curY = nextY;
      continue;
    }

    const iVal = coord(iRaw, "X");
    const jVal = coord(jRaw, "Y");
    // A circular interpolation block must carry I/J offset; without it, treat as linear.
    const isArc = iVal !== null || jVal !== null;

    if (opCode === 1 || (opCode === null && (xVal !== null || yVal !== null))) {
      if (regionMode) {
        if (!regionPath.length) regionPath.push({ x: curX, y: curY });
        if (isArc) {
          const geo = arcGeometry(curX, curY, nextX, nextY, curX + (iVal || 0), curY + (jVal || 0), interpolation === "G02", quadrant);
          if (geo.ellipseMismatch) warnings.push("Arc start/end radii differ from center");
          for (const pt of sampleArcPoints(geo)) regionPath.push(pt);
        } else {
          regionPath.push({ x: nextX, y: nextY });
        }
        curX = nextX;
        curY = nextY;
        continue;
      }
      if (!currentAperture) {
        if (opCode === 1) warnings.push("D01 draw without selected aperture");
        curX = nextX; curY = nextY;
        continue;
      }
      if (isArc) {
        const cx = curX + (iVal || 0);
        const cy = curY + (jVal || 0);
        const cw = interpolation === "G02";
        const geo = arcGeometry(curX, curY, nextX, nextY, cx, cy, cw, quadrant);
        if (geo.ellipseMismatch) warnings.push("Arc start/end radii differ from center");
        pushPrimitive({
          type: "arc",
          x1: curX, y1: curY, x2: nextX, y2: nextY,
          cx: geo.cx, cy: geo.cy, r: geo.r,
          a0: geo.a0, sweep: geo.sweep, full: geo.full, cw,
          quadrant, d: currentAperture
        });
      } else {
        pushPrimitive({ type: "line", x1: curX, y1: curY, x2: nextX, y2: nextY, d: currentAperture });
      }
      curX = nextX;
      curY = nextY;
    }
  }

  if (regionMode) flushRegion();
  flushSrBlock();

  // Deprecated %IPNEG inverts image polarity for the whole file.
  if (imageNegative) {
    for (const p of primitives) p.polarity = p.polarity === "C" ? "D" : "C";
  }

  // Image transforms (%SF scale, %MI mirror, %IR rotation, %OF offset).
  // Allegro normally emits identity values; apply only when non-identity.
  const hasImageTransform = imageRotation !== 0 || mirrorA !== 0 || mirrorB !== 0 ||
    scaleA !== 1 || scaleB !== 1 || offsetA !== 0 || offsetB !== 0;
  if (hasImageTransform) {
    const rad = (imageRotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const tp = (x, y) => {
      let sx = x * scaleA;
      let sy = y * scaleB;
      if (mirrorA) sx = -sx;
      if (mirrorB) sy = -sy;
      return { x: sx * cos - sy * sin + offsetA, y: sx * sin + sy * cos + offsetB };
    };
    const flipOrientation = Boolean(mirrorA) !== Boolean(mirrorB);
    for (const p of primitives) {
      if (p.type === "line") {
        const a = tp(p.x1, p.y1);
        const b = tp(p.x2, p.y2);
        p.x1 = a.x; p.y1 = a.y; p.x2 = b.x; p.y2 = b.y;
      } else if (p.type === "flash") {
        const a = tp(p.x, p.y);
        p.x = a.x; p.y = a.y;
      } else if (p.type === "region") {
        p.contours = p.contours.map((c) => c.map((pt) => tp(pt.x, pt.y)));
      } else if (p.type === "arc") {
        const a = tp(p.x1, p.y1);
        const b = tp(p.x2, p.y2);
        const c = tp(p.cx, p.cy);
        const cw = flipOrientation ? !p.cw : p.cw;
        const geo = arcGeometry(a.x, a.y, b.x, b.y, c.x, c.y, cw, "G75");
        p.x1 = a.x; p.y1 = a.y; p.x2 = b.x; p.y2 = b.y;
        p.cx = geo.cx; p.cy = geo.cy; p.r = geo.r;
        p.a0 = geo.a0; p.sweep = geo.sweep; p.full = geo.full; p.cw = cw;
      }
    }
    if (scaleA === scaleB && scaleA > 0) {
      for (const ap of Object.values(apertures)) {
        for (const s of ap.shapes || []) {
          for (const k of ["diameter", "hole", "width", "height", "outerDiameter", "innerDiameter", "gap", "ringThickness", "crossThickness", "crossLength"]) {
            if (s[k]) s[k] *= scaleA;
          }
          if (s.points) for (const pt of s.points) { pt.x *= scaleA; pt.y *= scaleA; }
        }
      }
    }
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const include = (x, y, pad = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x - pad);
    minY = Math.min(minY, y - pad);
    maxX = Math.max(maxX, x + pad);
    maxY = Math.max(maxY, y + pad);
  };
  const aperturePad = (code) => apertureExtent(apertures[code]);
  for (const p of primitives) {
    if (p.type === "line") {
      const pad = aperturePad(p.d);
      include(p.x1, p.y1, pad);
      include(p.x2, p.y2, pad);
    } else if (p.type === "arc") {
      const pad = aperturePad(p.d);
      for (const pt of sampleArcPoints(p, 0.05)) include(pt.x, pt.y, pad);
      include(p.x1, p.y1, pad);
      include(p.x2, p.y2, pad);
    } else if (p.type === "flash") {
      include(p.x, p.y, aperturePad(p.d));
    } else if (p.type === "region") {
      for (const c of p.contours) for (const pt of c) include(pt.x, pt.y);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0; minY = 0; maxX = 0; maxY = 0;
  }

  const counts = { line: 0, arc: 0, flash: 0, region: 0 };
  for (const p of primitives) counts[p.type] = (counts[p.type] || 0) + 1;

  if (!hasFormat && primitives.length) warnings.push("Missing %FS format specification; assumed LAX24Y24");
  if (!hasUnit && primitives.length) warnings.push("Missing %MO unit specification; assumed MM");

  return {
    name,
    unit,
    imageNegative,
    format: { ...fmt },
    transforms: { imageRotation, mirrorA, mirrorB, scaleA, scaleB, offsetA, offsetB },
    apertures,
    macros,
    layers,
    primitives,
    stats: {
      total: primitives.length,
      ...counts,
      apertureCount: Object.keys(apertures).length,
      apertureUsage,
      warnings: warnings.slice(0, 50),
      warningCount: warnings.length
    },
    bbox: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
  };
}
