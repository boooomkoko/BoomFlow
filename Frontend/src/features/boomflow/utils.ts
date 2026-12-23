import i18n from "@/i18n";
import {
  DEFAULT_FONT_FAMILY_OPTIONS,
  FONT_STYLE_TOGGLE_ORDER
} from "@/features/boomflow/constants";
import type {
  ApiError,
  BmpTextRenderInput,
  FontStyleToggle,
  FontStyleValue,
  LogEntry,
  ResolvedError
} from "@/features/boomflow/types";

const FONT_STYLE_LABEL_MAP: Record<FontStyleToggle, string> = {
  bold: "Bold",
  italic: "Italic",
  underline: "Underline"
};

const FONT_FAMILY_STYLE_SUFFIX =
  /\s+(Regular|Bold|Italic|Oblique|Light|SemiBold|Semi Bold|DemiBold|Medium|Black|Narrow|Condensed|Heavy|Thin|ExtraLight|UltraLight|常规|标准|粗体|斜体|粗斜体|细体|中等|半粗|特粗|窄体)$/i;

const GENERIC_FONT_FAMILIES = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy"]);

const CANVAS_FONT_FALLBACKS = ["Segoe UI", "Microsoft YaHei", "SimSun", "sans-serif"];

function cleanFontFamilyName(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n;]/g, " ")
    .replace(/^['\"]|['\"]$/g, "")
    .trim();
}

function stripFontFamilyStyleSuffix(value: string): string {
  let next = value.trim();
  for (let index = 0; index < 2; index += 1) {
    const stripped = next.replace(FONT_FAMILY_STYLE_SUFFIX, "").trim();
    if (!stripped || stripped === next) {
      return next;
    }
    next = stripped;
  }
  return next;
}

function quoteCssFontFamily(value: string): string {
  const normalized = cleanFontFamilyName(value);
  if (GENERIC_FONT_FAMILIES.has(normalized.toLowerCase())) {
    return normalized;
  }
  return `"${normalized.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function resolveCanvasFontFamilyCandidates(font: unknown): string[] {
  const raw = cleanFontFamilyName(font || "Arial") || "Arial";
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    const normalized = cleanFontFamilyName(value);
    if (!normalized) {
      return;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(normalized);
  };
  const addWithStyleFallback = (value: unknown) => {
    const normalized = cleanFontFamilyName(value);
    add(normalized);
    add(stripFontFamilyStyleSuffix(normalized));
  };

  addWithStyleFallback(raw);
  for (const alias of raw.split(/\s*&\s*/)) {
    addWithStyleFallback(alias);
  }

  return candidates.length ? candidates : ["Arial"];
}

export function resolveCanvasFontFamilyStyle(font: unknown): string {
  const familyNames = [...resolveCanvasFontFamilyCandidates(font), ...CANVAS_FONT_FALLBACKS];
  const seen = new Set<string>();
  return familyNames
    .filter((familyName) => {
      const key = familyName.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    })
    .map(quoteCssFontFamily)
    .join(", ");
}

export function mergeFontFamilyOptions(systemFonts: string[] = []): string[] {
  const normalize = (value: unknown): string => String(value ?? "").trim();
  const seen = new Set<string>();
  const preferred: string[] = [];
  const extras: string[] = [];

  for (const fontName of DEFAULT_FONT_FAMILY_OPTIONS) {
    const normalized = normalize(fontName);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    preferred.push(normalized);
  }

  for (const fontName of Array.isArray(systemFonts) ? systemFonts : []) {
    const normalized = normalize(fontName);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    extras.push(normalized);
  }

  extras.sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base", numeric: true })
  );

  return [...preferred, ...extras];
}

export function normalizeFontStyleToggles(style: FontStyleValue): FontStyleToggle[] {
  const asList = Array.isArray(style)
    ? style
    : String(style ?? "")
        .split(/[,\s|]+/)
        .map((item) => item.trim())
        .filter(Boolean);

  const legacyMap: Record<string, FontStyleToggle[]> = {
    regular: [],
    bold: ["bold"],
    italic: ["italic"],
    underline: ["underline"],
    "bold, italic": ["bold", "italic"],
    "italic, bold": ["bold", "italic"],
    "bold italic": ["bold", "italic"],
    "italic bold": ["bold", "italic"],
    strikeout: []
  };

  if (!Array.isArray(style)) {
    const legacyKey = String(style ?? "").trim().toLowerCase();
    const legacy = legacyMap[legacyKey];
    if (legacy) {
      return legacy;
    }
  }

  return FONT_STYLE_TOGGLE_ORDER.filter((token) =>
    asList.some((item) => String(item ?? "").toLowerCase() === token)
  );
}

export function formatFontStyleFromToggles(
  values: readonly string[] | null | undefined
): string {
  const normalized = FONT_STYLE_TOGGLE_ORDER.filter(
    (token) => Array.isArray(values) && values.includes(token)
  );

  if (!normalized.length) {
    return "Regular";
  }

  return normalized.map((token) => FONT_STYLE_LABEL_MAP[token]).join(", ");
}

export function resolveCanvasFontStyle(style: FontStyleValue): string {
  const toggles = normalizeFontStyleToggles(style);
  const isBold = toggles.includes("bold");
  const isItalic = toggles.includes("italic");

  if (isBold && isItalic) {
    return "italic bold";
  }
  if (isBold) {
    return "bold";
  }
  if (isItalic) {
    return "italic";
  }
  return "normal";
}

function resolveCanvasFontSizePx(sizeMm: number): number {
  return Math.max(120, Math.min(600, Math.round(Number(sizeMm || 3) * 40)));
}

function resolveCanvasFontSpec(input: Pick<BmpTextRenderInput, "font" | "style" | "sizeMm">): string {
  return `${resolveCanvasFontStyle(input.style)} ${resolveCanvasFontSizePx(input.sizeMm)}px ${resolveCanvasFontFamilyStyle(input.font)}`;
}

export async function prepareCanvasFontForText(input: BmpTextRenderInput): Promise<void> {
  if (typeof document === "undefined" || !document.fonts?.load) {
    return;
  }
  try {
    await document.fonts.load(resolveCanvasFontSpec(input), String(input.text ?? ""));
  } catch {
    // Canvas will still render with the fallback stack if the selected family is unavailable.
  }
}

export function toFiniteNumber(value: unknown, fallback = 0): number {
  const next = Number(value);
  return Number.isFinite(next) ? next : fallback;
}

export function toFileUrl(filePath: string): string {
  const normalized = String(filePath ?? "").trim().replace(/\\/g, "/");
  if (!normalized) {
    return "";
  }
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return encodeURI(`file:///${normalized}`);
  }
  if (normalized.startsWith("/")) {
    return encodeURI(`file://${normalized}`);
  }
  return encodeURI(`file:///${normalized}`);
}

const FRIENDLY_BRIDGE_ERROR_CODES = new Set([
  "SESSION_AMBIGUOUS",
  "SESSION_NOT_FOUND",
  "NO_ACTIVE_ALLEGRO",
  "SESSION_BRIDGE_OFFLINE"
]);

function localizeKnownErrorMessage(
  code: string,
  rawMessage: string,
  detail: string
): string {
  const trimmedDetail = detail.trim();
  switch (code) {
    case "SESSION_AMBIGUOUS":
      return trimmedDetail
        ? i18n.t("errors:sessionAmbiguousWithPorts", { ports: trimmedDetail })
        : i18n.t("errors:sessionAmbiguous");
    case "SESSION_NOT_FOUND":
      return i18n.t("errors:sessionNotFound");
    case "NO_ACTIVE_ALLEGRO":
      return i18n.t("errors:noActiveAllegro");
    case "SESSION_BRIDGE_OFFLINE":
      return i18n.t("errors:sessionBridgeOffline");
    default:
      return rawMessage;
  }
}

export function resolveError(
  error: unknown,
  fallbackCode = "UNKNOWN_ERROR"
): ResolvedError {
  const unknownError = error as Partial<Error> & {
    meta?: Partial<ApiError["meta"]>;
  };
  const meta = unknownError.meta;
  const code = meta?.code ?? fallbackCode;
  const rawMessage = meta?.message ?? unknownError.message ?? "Unknown error";
  const detail = meta?.detail ?? "";

  return {
    code,
    message: localizeKnownErrorMessage(code, rawMessage, detail),
    detail
  };
}

export function formatResolvedError(resolved: ResolvedError): string {
  const message = resolved.message.trim();
  const detail = resolved.detail.trim();
  if (FRIENDLY_BRIDGE_ERROR_CODES.has(resolved.code)) {
    return message || detail;
  }
  if (!detail) return message;
  if (!message || detail.includes(message)) return detail;
  return `${message} (${detail})`;
}

export function normalizeLogEntry(entry: unknown): LogEntry {
  const fallbackTimestamp = Date.now();
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const row = entry as Record<string, unknown>;
    const message = String(row.message ?? row.line ?? "").trim();
    const rawType = String(row.type ?? "").trim().toLowerCase();
    const timestamp = toFiniteNumber(row.timestamp, fallbackTimestamp);

    return {
      timestamp,
      type:
        rawType === "stderr" || rawType === "stdout" || rawType === "system"
          ? rawType
          : "system",
      message: message || JSON.stringify(row)
    };
  }

  const message = String(entry ?? "").trim();
  const lowered = message.toLowerCase();
  return {
    timestamp: fallbackTimestamp,
    type:
      lowered.includes("[error]") || lowered.includes("[error-detail]")
        ? "stderr"
        : lowered.includes("[warn]")
          ? "system"
          : "stdout",
    message
  };
}

export function buildMonochromeBmpFromText({
  text,
  font,
  style,
  sizeMm,
  mirror = false
}: BmpTextRenderInput): number[] {
  const safeText = String(text ?? "").replace(/\r?\n/g, " ").trim();
  if (!safeText) {
    throw new Error("Text is empty.");
  }

  const styleToggles = normalizeFontStyleToggles(style);
  const fontPx = resolveCanvasFontSizePx(sizeMm);
  const margin = Math.max(12, Math.ceil(fontPx * 0.3));
  const fontSpec = resolveCanvasFontSpec({ font, style, sizeMm });

  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d");
  if (!mctx) {
    throw new Error("Cannot create canvas context.");
  }

  mctx.font = fontSpec;
  const metrics = mctx.measureText(safeText);
  const ascent = Math.ceil(metrics.actualBoundingBoxAscent || fontPx * 0.8);
  const descent = Math.ceil(metrics.actualBoundingBoxDescent || fontPx * 0.2);
  const width = Math.max(1, Math.ceil(metrics.width) + margin * 2);
  const height = Math.max(1, ascent + descent + margin * 2);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Cannot create render context.");
  }

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.font = fontSpec;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#000000";
  ctx.fillText(safeText, margin, margin + ascent);

  if (styleToggles.includes("underline")) {
    ctx.strokeStyle = "#000000";
    ctx.lineWidth = Math.max(1, Math.round(fontPx * 0.07));
    const y = margin + ascent + Math.ceil(fontPx * 0.08);
    ctx.beginPath();
    ctx.moveTo(margin, y);
    ctx.lineTo(width - margin, y);
    ctx.stroke();
  }

  const rgba = ctx.getImageData(0, 0, width, height).data;
  const rowBytesRaw = Math.ceil(width / 8);
  const rowBytesPadded = Math.ceil(rowBytesRaw / 4) * 4;
  const imageSize = rowBytesPadded * height;
  const offset = 14 + 40 + 8;
  const fileSize = offset + imageSize;
  const bytes = new Uint8Array(fileSize);
  const view = new DataView(bytes.buffer);

  bytes[0] = 0x42;
  bytes[1] = 0x4d;
  view.setUint32(2, fileSize, true);
  view.setUint32(10, offset, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 1, true);
  view.setUint32(30, 0, true);
  view.setUint32(34, imageSize, true);
  view.setInt32(38, 2835, true);
  view.setInt32(42, 2835, true);
  view.setUint32(46, 2, true);
  view.setUint32(50, 0, true);

  bytes[54] = 0x00;
  bytes[55] = 0x00;
  bytes[56] = 0x00;
  bytes[57] = 0x00;
  bytes[58] = 0xff;
  bytes[59] = 0xff;
  bytes[60] = 0xff;
  bytes[61] = 0x00;

  for (let row = 0; row < height; row += 1) {
    const srcY = height - 1 - row;
    const rowOffset = offset + row * rowBytesPadded;
    for (let x = 0; x < width; x += 1) {
      const srcX = mirror ? width - 1 - x : x;
      const pixelIndex = (srcY * width + srcX) * 4;
      const r = rgba[pixelIndex];
      const g = rgba[pixelIndex + 1];
      const b = rgba[pixelIndex + 2];
      const a = rgba[pixelIndex + 3];
      const luminance = (r * 299 + g * 587 + b * 114) / 1000;
      const isWhite = a < 16 || luminance > 180;

      if (isWhite) {
        const byteIndex = rowOffset + Math.floor(x / 8);
        bytes[byteIndex] |= 1 << (7 - (x % 8));
      }
    }
  }

  return Array.from(bytes);
}

const WIDE_PREF_STORAGE_PREFIX = "boomflow.wideModePref.v1.";
const WINDOW_EXPANDED_SESSION_KEY = "boomflow.windowExpandedByTool.v1";
let windowExpandedByToolFlag = false;

export function getLogicalWindowWidth(): number {
  if (typeof window === "undefined") return 0;
  const rawScale = Number(document.documentElement?.dataset?.uiScale);
  const uiScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
  return Math.round(window.innerWidth * uiScale);
}

export function setWindowExpandedByTool(expanded: boolean): void {
  windowExpandedByToolFlag = expanded;
  if (typeof window === "undefined") return;
  try {
    if (expanded) {
      window.sessionStorage.setItem(WINDOW_EXPANDED_SESSION_KEY, "1");
    } else {
      window.sessionStorage.removeItem(WINDOW_EXPANDED_SESSION_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function isWindowExpandedByTool(): boolean {
  if (windowExpandedByToolFlag) return true;
  if (typeof window === "undefined") return false;
  try {
    const stored = window.sessionStorage.getItem(WINDOW_EXPANDED_SESSION_KEY) === "1";
    if (stored) {
      windowExpandedByToolFlag = true;
    }
    return stored;
  } catch {
    return false;
  }
}

export function loadWideModePref(toolId: string): boolean {
  try {
    return window.localStorage.getItem(`${WIDE_PREF_STORAGE_PREFIX}${toolId}`) === "1";
  } catch {
    return false;
  }
}

export function saveWideModePref(toolId: string, wide: boolean): void {
  try {
    if (wide) {
      window.localStorage.setItem(`${WIDE_PREF_STORAGE_PREFIX}${toolId}`, "1");
    } else {
      window.localStorage.removeItem(`${WIDE_PREF_STORAGE_PREFIX}${toolId}`);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

/**
 * Formats a long local file/folder path using middle ellipsis so the drive/root and
 * trailing leaf folders remain readable in compact sidebars (e.g. `E:\…\PCB_LIB\Package_Symble`).
 */
export function formatMiddleEllipsisPath(rawPath: string, maxChars = 36): string {
  const value = (rawPath || "").trim();
  if (!value || value.length <= maxChars) return value;

  const sep = value.includes("\\") ? "\\" : "/";
  const isUnc = value.startsWith("\\\\");
  const trimmed = isUnc ? value.slice(2) : value;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);

  if (parts.length <= 2) {
    const keepHead = Math.max(6, Math.floor((maxChars - 1) * 0.45));
    const keepTail = Math.max(6, maxChars - 1 - keepHead);
    return `${value.slice(0, keepHead)}…${value.slice(-keepTail)}`;
  }

  const root = isUnc ? `\\\\${parts[0]}\\${parts[1]}` : parts[0];
  const restStart = isUnc ? 2 : 1;
  const tailParts = parts.slice(restStart);

  if (tailParts.length >= 2) {
    const lastTwo = `${root}${sep}…${sep}${tailParts[tailParts.length - 2]}${sep}${tailParts[tailParts.length - 1]}`;
    if (lastTwo.length <= maxChars) return lastTwo;
  }

  const last = tailParts[tailParts.length - 1] || "";
  const withLast = `${root}${sep}…${sep}${last}`;
  if (withLast.length <= maxChars) return withLast;

  const prefix = `${root}${sep}…${sep}`;
  const budget = Math.max(8, maxChars - prefix.length);
  if (last.length <= budget) return `${prefix}${last}`;
  const headLen = Math.max(3, Math.floor((budget - 1) * 0.4));
  const tailLen = Math.max(4, budget - 1 - headLen);
  return `${prefix}${last.slice(0, headLen)}…${last.slice(-tailLen)}`;
}

export interface CadencePathSafetyResult {
  safe: boolean;
  hasSpaces: boolean;
  hasChinese: boolean;
  hasOtherNonAscii: boolean;
  hasSpecialChars: boolean;
  specialChars: string[];
  reasons: string[];
}

export interface CadencePathSafetyOptions {
  /** True for filesystem paths (allows leading `C:` and `\` / `/`); false for plain names like library name. */
  allowPathSeparators?: boolean;
  locale?: "zh" | "en";
}

export const CADENCE_PATH_RULE_HINT_ZH =
  "建议路径仅包含英文字母、数字、下划线(_)或连字符(-)，不要包含空格、中文或特殊符号，避免 Cadence / OrCAD 打开或编译异常。";

export const CADENCE_PATH_RULE_HINT_EN =
  "Use ASCII letters, digits, underscores (_), or hyphens (-) only. Avoid spaces, non-ASCII/Chinese characters, and special symbols to prevent Cadence/OrCAD errors.";

/**
 * Checks whether a Cadence library path or library name is safe across OrCAD Capture,
 * Allegro PCB Editor, Tcl/SKILL bridges, and Windows CLI tools.
 */
export function checkCadencePathSafety(
  rawValue: string,
  options: CadencePathSafetyOptions = {}
): CadencePathSafetyResult {
  const { allowPathSeparators = true, locale = "zh" } = options;
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) {
    return {
      safe: true,
      hasSpaces: false,
      hasChinese: false,
      hasOtherNonAscii: false,
      hasSpecialChars: false,
      specialChars: [],
      reasons: [],
    };
  }

  let hasSpaces = false;
  let hasChinese = false;
  let hasOtherNonAscii = false;
  let hasSpecialChars = false;
  const specialSet = new Set<string>();

  const body = allowPathSeparators
    ? trimmed.replace(/^[A-Za-z]:/, "")
    : trimmed;

  for (const ch of body) {
    if (/[\s\u00A0\u3000]/.test(ch)) {
      hasSpaces = true;
      continue;
    }
    if (allowPathSeparators && (ch === "\\" || ch === "/")) {
      continue;
    }
    if (/^[A-Za-z0-9_.-]$/.test(ch)) {
      continue;
    }
    if (/^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]$/.test(ch)) {
      hasChinese = true;
      continue;
    }
    if (/^[\u3001-\u303F\uFF01-\uFFEF]$/.test(ch)) {
      hasSpecialChars = true;
      if (specialSet.size < 6) {
        specialSet.add(ch);
      }
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x7e) {
      hasOtherNonAscii = true;
      continue;
    }
    hasSpecialChars = true;
    if (code >= 0x21 && specialSet.size < 6) {
      specialSet.add(ch);
    }
  }

  const specialChars = Array.from(specialSet);
  const reasons: string[] = [];
  if (locale === "en") {
    if (hasSpaces) reasons.push("spaces");
    if (hasChinese) reasons.push("Chinese characters");
    if (hasOtherNonAscii) reasons.push("non-ASCII characters");
    if (hasSpecialChars) {
      reasons.push(
        specialChars.length > 0
          ? `special symbols (${specialChars.join(" ")})`
          : "special symbols"
      );
    }
  } else {
    if (hasSpaces) reasons.push("空格");
    if (hasChinese) reasons.push("中文");
    if (hasOtherNonAscii) reasons.push("非英文字符");
    if (hasSpecialChars) {
      reasons.push(
        specialChars.length > 0
          ? `特殊符号（${specialChars.join(" ")}）`
          : "特殊符号"
      );
    }
  }

  return {
    safe: reasons.length === 0,
    hasSpaces,
    hasChinese,
    hasOtherNonAscii,
    hasSpecialChars,
    specialChars,
    reasons,
  };
}

export function formatCadencePathWarning(
  result: CadencePathSafetyResult,
  fieldLabel?: string,
  locale: "zh" | "en" = "zh"
): string {
  if (result.safe) return "";
  if (locale === "en") {
    const issueText = result.reasons.join(", ");
    const prefix = fieldLabel ? `${fieldLabel} contains ` : "Path contains ";
    return `${prefix}${issueText}. Please use a pure ASCII path without spaces or special symbols to avoid Cadence/OrCAD errors.`;
  }
  const issueText = result.reasons.join("、");
  const prefix = fieldLabel ? `「${fieldLabel}」包含` : "所选路径包含";
  return `${prefix}${issueText}，建议改用纯英文无空格路径，避免 Cadence / OrCAD 打开或编译异常。`;
}
