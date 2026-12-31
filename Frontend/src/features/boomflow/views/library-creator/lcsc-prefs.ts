import type {
  LcscComponentNameOverride,
  LcscGeneratePayload,
  LcscOutputLayout,
} from "@/features/boomflow/types";

export const LCSC_PREFS_STORAGE_KEY = "boomflow.lcsc.generatePrefs.v1";

export type LcscOlbMode = "merged" | "per_component";

export interface LcscPersistedPrefs {
  mode: "new" | "append";
  olbMode: LcscOlbMode;
  outputLayout: LcscOutputLayout;
  outputDir: string;
  appendOlbFile: string;
  appendPcbDir: string;
  appendStepDir: string;
  appendDevicesDir: string;
  duplicatePolicy: "skip" | "overwrite";
  generateOlb: boolean;
  generateAllegro: boolean;
  downloadStep: boolean;
  bindStep3d: boolean;
  stripLcedaLogo: boolean;
  thermalPasteWindowing: boolean;
  downloadDatasheet: boolean;
  generateDevicesTxt: boolean;
  nameCompat31: boolean;
  encryptedEnvMode: boolean;
  forcePassivePins: boolean;
  deduplicatePinNames: boolean;
}

export const DEFAULT_LCSC_PREFS: LcscPersistedPrefs = {
  mode: "new",
  olbMode: "merged",
  outputLayout: "standard",
  outputDir: "",
  appendOlbFile: "",
  appendPcbDir: "",
  appendStepDir: "",
  appendDevicesDir: "",
  duplicatePolicy: "skip",
  generateOlb: true,
  generateAllegro: true,
  downloadStep: true,
  bindStep3d: true,
  stripLcedaLogo: true,
  thermalPasteWindowing: true,
  downloadDatasheet: false,
  generateDevicesTxt: false,
  nameCompat31: false,
  encryptedEnvMode: false,
  forcePassivePins: true,
  deduplicatePinNames: true,
};

export function defaultLcscLibName(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `JLC-LIB-${y}${m}${d}`;
}

export function loadLcscPrefs(): LcscPersistedPrefs {
  try {
    const raw = localStorage.getItem(LCSC_PREFS_STORAGE_KEY);
    if (raw) {
      const merged = { ...DEFAULT_LCSC_PREFS, ...JSON.parse(raw) };
      merged.olbMode = merged.olbMode === "per_component" ? "per_component" : "merged";
      merged.outputLayout = merged.outputLayout === "flat" ? "flat" : "standard";
      return merged;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_LCSC_PREFS;
}

export function saveLcscPrefs(prefs: LcscPersistedPrefs): void {
  try {
    localStorage.setItem(LCSC_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

export function hasConfiguredOutputTarget(prefs: LcscPersistedPrefs): boolean {
  if (prefs.mode === "append") {
    return Boolean(
      prefs.appendOlbFile.trim() ||
        (prefs.olbMode === "per_component" && prefs.appendPcbDir.trim())
    );
  }
  return Boolean(prefs.outputDir.trim());
}

function joinWinPath(base: string, ...parts: string[]): string {
  const sep = base.includes("/") && !base.includes("\\") ? "/" : "\\";
  const cleanedBase = base.replace(/[\\/]+$/, "");
  return [cleanedBase, ...parts].join(sep);
}

function parentDirOf(filePath: string): string {
  const cleaned = filePath.trim().replace(/[\\/]+$/, "");
  const idx = Math.max(cleaned.lastIndexOf("\\"), cleaned.lastIndexOf("/"));
  return idx > 0 ? cleaned.slice(0, idx) : "";
}

/**
 * Resolve the Datasheet folder inside the user's configured Cadence library path.
 * Returns null if no library output folder has been configured yet.
 */
export function resolveDatasheetDir(prefs: LcscPersistedPrefs): string | null {
  if (prefs.mode === "append") {
    const base =
      prefs.outputDir.trim() ||
      prefs.appendPcbDir.trim() ||
      parentDirOf(prefs.appendOlbFile);
    return base ? joinWinPath(base, "Datasheet") : null;
  }
  const base = prefs.outputDir.trim();
  if (!base) return null;
  return prefs.outputLayout === "flat" ? base : joinWinPath(base, "Datasheet");
}

/**
 * Client-side mirror of Rust `fixer::sanitize_cadence_identifier` for instant preview
 * of how custom footprint/symbol names will be normalized before compilation.
 */
export function sanitizeCadenceIdentifierPreview(
  raw: string,
  maxLen: number,
  fallback: string
): string {
  let out = "";
  let prevUnderscore = false;
  for (const ch of raw.trim()) {
    if (/[A-Za-z0-9-]/.test(ch)) {
      out += ch;
      prevUnderscore = false;
    } else if (ch === "_") {
      if (!prevUnderscore && out.length > 0) {
        out += "_";
        prevUnderscore = true;
      }
    } else if (!prevUnderscore && out.length > 0) {
      out += "_";
      prevUnderscore = true;
    }
  }
  const trimmed = out.replace(/^[_-]+|[_-]+$/g, "");
  let safe = trimmed || fallback;
  if (safe.length > maxLen && maxLen >= 8) {
    safe = `${safe.slice(0, maxLen - 7)}_xxxxxx`;
  }
  return safe;
}

/**
 * Build a fast, Capture-only payload for 1-click "Place in OrCAD Capture".
 * Strictly decoupled from Allegro PCB footprints, 3D STEP models, datasheets, and devices/*.txt
 * so placing symbols into Capture only compiles the .olb and enters placement immediately.
 */
export function buildQuickPlaceGeneratePayload(
  lcscCode: string,
  prefs: LcscPersistedPrefs,
  cadenceRoot?: string
): LcscGeneratePayload {
  const libName = defaultLcscLibName();
  const captureOnlyOptions: Partial<LcscGeneratePayload["options"]> = {
    generateOlb: true,
    generateAllegro: false,
    downloadStep: false,
    bindStep3d: false,
    stripLcedaLogo: false,
    downloadDatasheet: false,
    generateDevicesTxt: false,
  };
  if (prefs.mode === "append") {
    return buildLcscGeneratePayload(
      [lcscCode],
      libName,
      prefs,
      captureOnlyOptions,
      cadenceRoot
    );
  }
  if (prefs.outputLayout === "flat") {
    const flatRoot = prefs.outputDir.trim();
    return {
      lcscCodes: [lcscCode],
      libraryName: libName,
      mode: "append",
      outputDir: flatRoot,
      appendPaths: {
        olbFile: joinWinPath(flatRoot, `${libName}.olb`),
        pcbDir: flatRoot,
        stepDir: flatRoot,
        devicesDir: flatRoot,
      },
      duplicatePolicy: "skip",
      ...(cadenceRoot?.trim() ? { cadenceRoot: cadenceRoot.trim() } : {}),
      options: {
        generateOlb: true,
        olbMode: prefs.olbMode,
        outputLayout: "flat",
        generateAllegro: false,
        downloadStep: false,
        bindStep3d: false,
        stripLcedaLogo: false,
        thermalPasteWindowing: prefs.thermalPasteWindowing,
        downloadDatasheet: false,
        generateDevicesTxt: false,
        nameCompat31: prefs.nameCompat31,
        encryptedEnvMode: prefs.encryptedEnvMode,
        forcePassivePins: prefs.forcePassivePins,
        deduplicatePinNames: prefs.deduplicatePinNames,
      },
    };
  }
  const rootDir = joinWinPath(prefs.outputDir.trim(), libName);
  const cadenceDir = joinWinPath(rootDir, "Cadence");
  return {
    lcscCodes: [lcscCode],
    libraryName: libName,
    mode: "append",
    outputDir: rootDir,
    appendPaths: {
      olbFile: joinWinPath(cadenceDir, `${libName}.olb`),
      pcbDir: joinWinPath(cadenceDir, "pcb"),
      stepDir: joinWinPath(rootDir, "3D"),
      devicesDir: joinWinPath(cadenceDir, "devices"),
    },
    duplicatePolicy: "skip",
    ...(cadenceRoot?.trim() ? { cadenceRoot: cadenceRoot.trim() } : {}),
    options: {
      generateOlb: true,
      olbMode: prefs.olbMode,
      outputLayout: "standard",
      generateAllegro: false,
      downloadStep: false,
      bindStep3d: false,
      stripLcedaLogo: false,
      thermalPasteWindowing: prefs.thermalPasteWindowing,
      downloadDatasheet: false,
      generateDevicesTxt: false,
      nameCompat31: prefs.nameCompat31,
      encryptedEnvMode: prefs.encryptedEnvMode,
      forcePassivePins: prefs.forcePassivePins,
      deduplicatePinNames: prefs.deduplicatePinNames,
    },
  };
}

export function buildLcscGeneratePayload(
  lcscCodes: string[],
  libraryName: string,
  prefs: LcscPersistedPrefs,
  overrides?: Partial<LcscGeneratePayload["options"]>,
  cadenceRoot?: string,
  nameOverrides?: Record<string, LcscComponentNameOverride>
): LcscGeneratePayload {
  const cleanedNameOverrides: Record<string, LcscComponentNameOverride> = {};
  if (nameOverrides) {
    for (const [code, ov] of Object.entries(nameOverrides)) {
      const fp = ov.footprintName?.trim();
      const sym = ov.symbolName?.trim();
      if (fp || sym) {
        cleanedNameOverrides[code.trim().toUpperCase()] = {
          ...(fp ? { footprintName: fp } : {}),
          ...(sym ? { symbolName: sym } : {}),
        };
      }
    }
  }
  return {
    lcscCodes,
    libraryName: libraryName.trim(),
    mode: prefs.mode,
    outputDir: prefs.outputDir.trim(),
    appendPaths:
      prefs.mode === "append"
        ? {
            olbFile: prefs.appendOlbFile.trim(),
            pcbDir: prefs.appendPcbDir.trim(),
            stepDir: prefs.appendStepDir.trim(),
            devicesDir: prefs.appendDevicesDir.trim(),
          }
        : undefined,
    duplicatePolicy: prefs.duplicatePolicy,
    ...(cadenceRoot?.trim() ? { cadenceRoot: cadenceRoot.trim() } : {}),
    ...(Object.keys(cleanedNameOverrides).length > 0
      ? { nameOverrides: cleanedNameOverrides }
      : {}),
    options: {
      generateOlb: prefs.generateOlb,
      olbMode: prefs.olbMode,
      outputLayout: prefs.outputLayout,
      generateAllegro: prefs.generateAllegro,
      downloadStep: prefs.downloadStep,
      bindStep3d: prefs.bindStep3d,
      stripLcedaLogo: prefs.stripLcedaLogo,
      thermalPasteWindowing: prefs.thermalPasteWindowing,
      downloadDatasheet: prefs.downloadDatasheet,
      generateDevicesTxt: prefs.generateDevicesTxt,
      nameCompat31: prefs.nameCompat31,
      encryptedEnvMode: prefs.encryptedEnvMode,
      forcePassivePins: prefs.forcePassivePins,
      deduplicatePinNames: prefs.deduplicatePinNames,
      ...overrides,
    },
  };
}
