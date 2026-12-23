import type { IbomConfig, IbomExportResult } from "@/features/boomflow/types";

export type IbomMainTab = "interactive" | "bom";
export type IbomRightTab = "layers" | "inspect";
export type IbomNarrowPane = "canvas" | "list" | "inspector";
export type IbomBomSortKey = "ref" | "qty" | "val" | "footprint";
export type IbomSideFilter = "ALL" | "F" | "B";

export interface DisplayBomRow {
  key: string;
  refs: string[];
  val: string;
  footprint: string;
  layerLabel: "F" | "B" | "F+B";
  isDnp: boolean;
  extraSample: Record<string, string>;
}

export type IbomExportMeta = Omit<IbomExportResult, "data">;

export const DEFAULT_IBOM_CONFIG: IbomConfig = {
  pcbDirs: [],
  includeSubdirs: true,
  exportOptions: {
    includeCopper: true,
    textsAsSvgPaths: true,
    excludeDnp: false,
    revision: "",
    company: "",
    encryptedEnvMode: false
  }
};

export function normalizeIbomConfig(raw: Partial<IbomConfig> | null | undefined): IbomConfig {
  const opts = raw?.exportOptions ?? DEFAULT_IBOM_CONFIG.exportOptions;
  return {
    pcbDirs: Array.isArray(raw?.pcbDirs) ? raw.pcbDirs : [],
    includeSubdirs: raw?.includeSubdirs !== false,
    exportOptions: {
      includeCopper: opts.includeCopper !== false,
      textsAsSvgPaths: opts.textsAsSvgPaths !== false,
      excludeDnp: opts.excludeDnp === true,
      revision: typeof opts.revision === "string" ? opts.revision : "",
      company: typeof opts.company === "string" ? opts.company : "",
      encryptedEnvMode: opts.encryptedEnvMode === true
    }
  };
}

export function loadBoardChecklist(key: string): { placed: Set<string>; sourced: Set<string> } {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { placed: new Set(), sourced: new Set() };
    const parsed = JSON.parse(raw) as { placed?: string[]; sourced?: string[] };
    return {
      placed: new Set(Array.isArray(parsed.placed) ? parsed.placed : []),
      sourced: new Set(Array.isArray(parsed.sourced) ? parsed.sourced : [])
    };
  } catch {
    return { placed: new Set(), sourced: new Set() };
  }
}

export function saveBoardChecklist(key: string, placed: Set<string>, sourced: Set<string>): void {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({ placed: Array.from(placed), sourced: Array.from(sourced) })
    );
  } catch {
    // ignore storage errors
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMtime(ms: number): string {
  if (!ms) return "-";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function buildDefaultExportPath(
  sourcePath: string,
  designName: string,
  suffix: string
): string {
  const safeName =
    (designName || "board")
      .replace(/\.(brd|mcm|sip|json)$/i, "")
      .replace(/[\\/:*?"<>|]+/g, "_")
      .trim() || "board";
  const fileName = `${safeName}${suffix}`;
  const trimmed = (sourcePath || "").trim();
  if (!trimmed) return fileName;
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (idx <= 0) return fileName;
  return `${trimmed.slice(0, idx)}\\${fileName}`;
}

export function buildBomTsv(
  rows: DisplayBomRow[],
  placedRefs: Set<string>,
  sourcedRefs: Set<string>
): string {
  const header = ["备料", "贴片", "数量", "位号", "数值", "封装", "贴装面", "DNP", "器件类型/料号"];
  const lines = [header.join("\t")];
  for (const r of rows) {
    const sourced = r.refs.every((rf) => sourcedRefs.has(rf)) ? "Y" : "";
    const placed = r.refs.every((rf) => placedRefs.has(rf)) ? "Y" : "";
    const extra =
      r.extraSample.PART_NUMBER || r.extraSample.MPN || r.extraSample.DEVICE || "";
    const cols = [
      sourced,
      placed,
      String(r.refs.length),
      r.refs.join(", "),
      r.val || "",
      r.footprint || "",
      r.layerLabel,
      r.isDnp ? "DNP" : "",
      extra
    ].map((cell) => cell.replace(/[\t\r\n]+/g, " "));
    lines.push(cols.join("\t"));
  }
  return lines.join("\n");
}
