// Layer color schemes and perceptual-distance based color assignment.
// Pure ES module, no DOM / storage dependencies so it can be unit tested directly.

export const COLOR_POOL = [
  "#ef4444", "#f97316", "#f59e0b", "#eab308", "#84cc16", "#22c55e",
  "#10b981", "#14b8a6", "#06b6d4", "#0ea5e9", "#3b82f6", "#6366f1",
  "#8b5cf6", "#a855f7", "#d946ef", "#ec4899", "#f43f5e", "#fb7185",
  "#fb923c", "#facc15", "#a3e635", "#4ade80", "#2dd4bf", "#38bdf8",
  "#818cf8", "#c084fc", "#f472b6", "#dc2626", "#ea580c", "#ca8a04",
  "#65a30d", "#059669", "#0891b2", "#2563eb", "#7c3aed", "#be185d",
  "#94a3b8", "#d97706", "#0d9488", "#4f46e5"
];

// Lower saturation / brightness, comfortable for long viewing sessions.
export const SOFT_POOL = [
  "#e07a7a", "#e39a6c", "#dfb862", "#c2c96b", "#84c98a", "#6dc2b0",
  "#6bb6d1", "#7c9fe0", "#9d8ed8", "#c083cb", "#d984b0", "#d9828a",
  "#a9a29c", "#c78d5a", "#6fae9c", "#7d8fd1", "#b383c4", "#c97e9a",
  "#d9a86c", "#a8c46e", "#6ec4a8", "#6fa9cc", "#9b93dc", "#cf8dbc",
  "#d68a8a", "#d9a07a", "#d4bb74", "#acc46e", "#85c291", "#74bdb4",
  "#78b4c9", "#8aa4d8", "#a898d4", "#c492c5", "#cc93ae", "#c99090",
  "#b8a89a", "#c99a6e", "#7fb8a4", "#8f9fd0"
];

// Ordered hue ramp for multi-layer boards (TOP -> INNER -> BOT).
export const ORDER_COLORS = [
  "#ef4444", "#f97316", "#f59e0b", "#eab308", "#84cc16", "#22c55e",
  "#10b981", "#14b8a6", "#06b6d4", "#0ea5e9", "#3b82f6", "#6366f1",
  "#8b5cf6", "#a855f7", "#d946ef", "#ec4899", "#f43f5e", "#fb923c",
  "#a3e635", "#2dd4bf", "#38bdf8", "#818cf8", "#c084fc", "#f472b6"
];

export const SCHEMES = [
  { id: "semantic", label: "语义配色" },
  { id: "contrast", label: "高对比" },
  { id: "layer-order", label: "层序渐变" },
  { id: "soft", label: "柔和护眼" }
];

// Semantic families keep familiar PCB conventions, but each family has multiple
// distinguishable variants so many files of the same role never collide.
const SEMANTIC_RULES = [
  {
    test: /drill|drl|rout|\.rou|\.xln/i,
    candidates: ["#f59e0b", "#fb923c", "#ea580c", "#facc15", "#d97706", "#f97316"]
  },
  {
    test: /outline|edge|board|gko|profile|mech/i,
    candidates: ["#a855f7", "#c084fc", "#7c3aed", "#d946ef", "#8b5cf6"]
  },
  {
    test: /silk|legend|gto|gbo/i,
    candidates: ["#f1f5f9", "#e2e8f0", "#cbd5e1", "#94a3b8", "#38bdf8"]
  },
  {
    test: /paste|soldermask|mask|gts|gbs|\.sm|\.sp/i,
    candidates: ["#22c55e", "#4ade80", "#10b981", "#059669", "#84cc16", "#14b8a6"]
  },
  {
    test: /top|g1|\.gtl|f_cu|l1\b/i,
    candidates: ["#ef4444", "#f43f5e", "#dc2626", "#fb7185", "#e11d48"]
  },
  {
    test: /bottom|bot|gbl|b_cu/i,
    candidates: ["#3b82f6", "#38bdf8", "#2563eb", "#0ea5e9", "#6366f1"]
  }
];

// Light-theme semantically white silk is invisible; use dark slate instead.
const LIGHT_SILK = ["#475569", "#334155", "#1e293b", "#0f172a", "#7c3aed"];

export function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

// Redmean perceptual RGB distance: much closer to human color difference than
// plain Euclidean RGB, and cheap enough for 32 layers x 40 candidates.
export function colorDistance(hexA, hexB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  if (!a || !b) return 0;
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  const rmean = (a.r + b.r) / 2;
  return Math.sqrt((2 + rmean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rmean) / 256) * db * db);
}

function bestUnused(candidates, used) {
  let best = null;
  let bestScore = -1;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (used.includes(c)) continue;
    let minD = Infinity;
    for (let j = 0; j < used.length; j++) {
      const d = colorDistance(c, used[j]);
      if (d < minD) minD = d;
    }
    if (!used.length) minD = 10000 - i; // preserve candidate order on first pick
    // Small tie-breaker toward earlier (primary) candidate.
    const score = minD - i * 0.01;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

export function pickDistinct(candidates, used, fallbackPool = COLOR_POOL) {
  // Never reuse a color already assigned to another layer: when a semantic
  // family's variants are exhausted, fall back to the most distinct unused
  // color from the full pool instead of colliding.
  return bestUnused(candidates, used) || bestUnused(fallbackPool, used) || candidates[0];
}

export function normalizeHex(value) {
  const s = String(value || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return null;
}

function layerRank(name) {
  const n = String(name || "").toLowerCase();
  const inner = /inner\s*(\d+)|(?:^|[_\-.])l(\d+)/.exec(n);
  if (/top|\.gtl|f_cu|g1\b/.test(n)) return 0;
  if (inner) {
    const num = parseInt(inner[1] || inner[2] || "1", 10);
    return Math.max(1, Math.min(18, Number.isFinite(num) ? num : 1));
  }
  if (/bot|\.gbl|b_cu/.test(n)) return 20;
  if (/mask|\.gts|\.gbs/.test(n)) return 22;
  if (/paste/.test(n)) return 23;
  if (/silk|legend|\.gto|\.gbo/.test(n)) return 24;
  if (/drill|drl|rout|\.rou/.test(n)) return 26;
  if (/outline|edge|gko|profile/.test(n)) return 27;
  return 21;
}

// Returns one color per layer, in the same order as `layers`.
export function assignColors(layers, scheme = "semantic", opts = {}) {
  const dark = opts.dark !== false;
  const used = Array.isArray(opts.used) ? opts.used.slice() : [];
  const colors = [];

  if (scheme === "layer-order") {
    const ranked = layers.map((layer, i) => ({ i, rank: layerRank(layer.name), name: layer.name }));
    ranked.sort((a, b) => a.rank - b.rank || a.i - b.i);
    const out = new Array(layers.length);
    ranked.forEach((item, order) => {
      const base = ORDER_COLORS[order % ORDER_COLORS.length];
      // Second and subsequent cycles shift lightness slightly for distinguishability.
      const cycle = Math.floor(order / ORDER_COLORS.length);
      let hex = base;
      if (cycle > 0) {
        const rgb = hexToRgb(base);
        const delta = (cycle % 2 === 1 ? 1 : -1) * Math.min(38, 16 * cycle);
        hex = rgbToHex(rgb.r + delta, rgb.g + delta, rgb.b + delta);
      }
      out[item.i] = hex;
      used.push(hex);
    });
    return out;
  }

  for (let i = 0; i < layers.length; i++) {
    const name = layers[i].name || "";
    let candidates = null;
    if (scheme === "semantic") {
      for (const rule of SEMANTIC_RULES) {
        if (rule.test.test(name)) {
          candidates = rule.candidates;
          if (!dark && /silk|legend/i.test(name)) candidates = LIGHT_SILK;
          break;
        }
      }
    }
    if (!candidates) {
      candidates = scheme === "soft" ? SOFT_POOL : COLOR_POOL;
    }
    const chosen = pickDistinct(candidates, used, scheme === "soft" ? SOFT_POOL : COLOR_POOL);
    used.push(chosen);
    colors.push(chosen);
  }
  return colors;
}

export function schemeLabel(id) {
  const s = SCHEMES.find((x) => x.id === id);
  return s ? s.label : SCHEMES[0].label;
}
