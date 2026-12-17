import type { TFunction } from "i18next";

import type { DesignQaIssueItem, DesignQaReport } from "@/features/boomflow/generated";

export interface LocalizedQaIssueText {
  title: string;
  detail: string;
  net: string | null;
}

export function localizeQaNetName(
  raw: string | null | undefined,
  t: TFunction<"design-qa">
): string {
  const s = (raw ?? "").trim();
  if (!s || s === "Not a Net") return t("issueMessages.notANet");
  if (s === "Dummy Net") return t("issueMessages.dummyNet");
  return s;
}

function localizeSide(raw: string, t: TFunction<"design-qa">): string {
  const u = raw.trim().toUpperCase();
  if (u === "TOP") return t("issueMessages.sideTop");
  if (u === "BOTTOM") return t("issueMessages.sideBottom");
  return raw;
}

function localizeTitle(item: DesignQaIssueItem, t: TFunction<"design-qa">): string {
  const raw = item.title || "";
  let m: RegExpMatchArray | null;

  switch (item.ruleId) {
    case "general_design_unit": {
      m = raw.match(/^Unit=([^,]*),\s*Accuracy=(-?\d+)/);
      if (m) {
        return t("issueMessages.titles.designUnit", { unit: m[1] || "-", accuracy: m[2] });
      }
      break;
    }
    case "general_check_drc": {
      return t("issueMessages.titles.drc", { name: raw });
    }
    case "package_comp_origin": {
      m = raw.match(/^Component:\s*(.*?)\s+Offset:\s*([+-]?\d+(?:\.\d+)?)/);
      if (m) {
        return t("issueMessages.titles.compOrigin", { comp: m[1], offset: m[2] });
      }
      break;
    }
    case "design_cline_acute": {
      m = raw.match(/^Angle:\s*([+-]?\d+(?:\.\d+)?)\s*deg/);
      if (m) {
        return t("issueMessages.titles.angle", { angle: m[1] });
      }
      break;
    }
    case "design_dup_shape": {
      m = raw.match(/^Suspected signal net:\s*(.*)$/);
      if (m) {
        return t("issueMessages.titles.suspectedSignalNet", {
          net: localizeQaNetName(m[1], t)
        });
      }
      break;
    }
    case "design_invalid_symbol": {
      m = raw.match(/^Package:\s*(.*)$/);
      if (m) {
        return t("issueMessages.titles.package", { pkg: m[1] });
      }
      break;
    }
    case "process_via_kind": {
      m = raw.match(/^VIA:\s*(.*?)\s+Drill:\s*([+-]?\d+(?:\.\d+)?)\s*\(x(\d+)\)/);
      if (m) {
        return t("issueMessages.titles.viaKind", {
          name: m[1],
          drill: m[2],
          count: m[3]
        });
      }
      break;
    }
    case "process_check_silk_width": {
      m = raw.match(/^Width:\s*([+-]?\d+(?:\.\d+)?)/);
      if (m) {
        return t("issueMessages.titles.width", { width: m[1] });
      }
      break;
    }
    case "process_copper_rate": {
      if (raw === "ROUTE KEEPIN/ALL not found") {
        return t("issueMessages.titles.copperNoRki");
      }
      if (raw === "Cannot get copper area info") {
        return t("issueMessages.titles.copperBadArea");
      }
      m = raw.match(
        /^Outer copper ratio diff ([+-]?\d+(?:\.\d+)?) > 0\.20 \(TOP=([+-]?\d+(?:\.\d+)?), BOT=([+-]?\d+(?:\.\d+)?)\)/
      );
      if (m) {
        return t("issueMessages.titles.copperOuter", {
          diff: m[1],
          top: m[2],
          bot: m[3]
        });
      }
      m = raw.match(
        /^Inner copper ratio diff ([+-]?\d+(?:\.\d+)?) > 0\.40 \(L2-L(\d+)=([+-]?\d+(?:\.\d+)?), L(\d+)-L(\d+)=([+-]?\d+(?:\.\d+)?)\)/
      );
      if (m) {
        return t("issueMessages.titles.copperInner", {
          diff: m[1],
          upperEnd: m[2],
          upperRate: m[3],
          lowerStart: m[4],
          lowerEnd: m[5],
          lowerRate: m[6]
        });
      }
      break;
    }
    case "process_nc_route_path_check": {
      if (raw === "Confirm NC Route Path geometry") {
        return t("issueMessages.titles.ncRoute");
      }
      break;
    }
  }

  // Generic prefix localizers shared across FP_QA rules
  m = raw.match(/^Component:\s*(.*)$/);
  if (m) return t("issueMessages.titles.component", { comp: m[1] });

  m = raw.match(/^Padstack:\s*(.*)$/);
  if (m) return t("issueMessages.titles.padstack", { pad: m[1] });

  m = raw.match(/^Net:\s*(.*)$/);
  if (m) return t("issueMessages.titles.net", { net: localizeQaNetName(m[1], t) });

  m = raw.match(/^Text:\s*(.*)$/);
  if (m) return t("issueMessages.titles.text", { text: m[1] });

  return raw;
}

function localizeDetail(item: DesignQaIssueItem, t: TFunction<"design-qa">): string {
  const raw = item.detail || "";
  let m: RegExpMatchArray | null;

  switch (item.ruleId) {
    case "general_design_unit": {
      m = raw.match(/Current unit is ([^,]+), accuracy is (-?\d+)/);
      if (m) {
        return t("issueMessages.details.designUnit", { unit: m[1], accuracy: m[2] });
      }
      break;
    }
    case "general_check_drc": {
      m = raw.match(/^DRC:\s*(.*)\s+\(([^)]*)\)$/);
      if (m) {
        return t("issueMessages.details.checkDrc", { name: m[1], layer: m[2] || "-" });
      }
      break;
    }
    case "package_no_refdes": {
      m = raw.match(/^Component (.*?) has no attached REF DES/);
      if (m) {
        return t("issueMessages.details.noRefdes", { comp: m[1] });
      }
      break;
    }
    case "package_symbol_orient": {
      m = raw.match(/^Origin \(([^,]+),\s*([^)]+)\) is outside symbol bounding box/);
      if (m) {
        return t("issueMessages.details.symbolOrient", {
          comp: item.refdes || "",
          x: m[1],
          y: m[2]
        });
      }
      break;
    }
    case "package_comp_origin": {
      m = raw.match(
        /^Origin-to-body-center offset ([+-]?\d+(?:\.\d+)?) exceeds ([+-]?\d+(?:\.\d+)?) \(([+-]?\d+(?:\.\d+)?) mil\)/
      );
      if (m) {
        return t("issueMessages.details.compOrigin", {
          offset: m[1],
          limit: m[2],
          limitMil: m[3]
        });
      }
      break;
    }
    case "package_no_place_bound": {
      m = raw.match(/^Component (.*?) has no PACKAGE GEOMETRY\/PLACE_BOUND shape/);
      if (m) {
        return t("issueMessages.details.noPlaceBound", { comp: m[1] });
      }
      break;
    }
    case "package_pad_no_solder": {
      m = raw.match(/^SMD pin (.*?) \(([^)]*)\) missing (PIN\/SOLDERMASK_(?:TOP|BOTTOM)) REGULAR pad/);
      if (m) {
        return t("issueMessages.details.padNoSolder", {
          pin: m[1],
          pad: m[2],
          layer: m[3]
        });
      }
      break;
    }
    case "package_pad_no_paste": {
      m = raw.match(/^SMD pin (.*?) \(([^)]*)\) missing (PIN\/PASTEMASK_(?:TOP|BOTTOM)) REGULAR pad/);
      if (m) {
        return t("issueMessages.details.padNoPaste", {
          pin: m[1],
          pad: m[2],
          layer: m[3]
        });
      }
      break;
    }
    case "design_cline_acute": {
      m = raw.match(
        /^Acute\/right cline bend ([+-]?\d+(?:\.\d+)?) deg on (.*?) \(Net: ([^)]*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.clineAcute", {
          angle: m[1],
          layer: m[2],
          net: localizeQaNetName(m[3], t)
        });
      }
      break;
    }
    case "design_dangling_cline": {
      m = raw.match(/^Dangling cline on (.*?) \(Net: ([^,]*), connections < 2\)\.?$/);
      if (m) {
        return t("issueMessages.details.danglingCline", {
          layer: m[1],
          net: localizeQaNetName(m[2], t)
        });
      }
      break;
    }
    case "design_dangling_via": {
      m = raw.match(/^Dangling via (.*?) \(Net: ([^,]*), ([^)]*)\)\.?$/);
      if (m) {
        const reasonKey =
          m[3] === "connections < 2"
            ? "issueMessages.danglingViaFewConn"
            : "issueMessages.danglingViaSingleLayer";
        return t("issueMessages.details.danglingVia", {
          via: m[1] || "-",
          net: localizeQaNetName(m[2], t),
          reason: t(reasonKey)
        });
      }
      break;
    }
    case "design_dup_shape": {
      m = raw.match(/^Copper shape on (.*?) assigned to non-power net (.*?)\.?$/);
      if (m) {
        return t("issueMessages.details.dupShape", {
          layer: m[1],
          net: localizeQaNetName(m[2], t)
        });
      }
      break;
    }
    case "design_via_overlap": {
      m = raw.match(/^Overlapping vias at identical coordinate on net (.*?)\.?$/);
      if (m) {
        return t("issueMessages.details.viaOverlap", {
          net: localizeQaNetName(m[1], t)
        });
      }
      break;
    }
    case "design_short_cline": {
      m = raw.match(
        /^Short cline segment \(len=([+-]?\d+(?:\.\d+)?), width\/20=([+-]?\d+(?:\.\d+)?)\.\.width\/2=([+-]?\d+(?:\.\d+)?)\) on (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.shortCline", {
          len: m[1],
          min: m[2],
          max: m[3],
          layer: m[4]
        });
      }
      break;
    }
    case "design_anti_etch_via": {
      m = raw.match(/^Negative plane thermal\/drill crosses anti-etch boundary on (.*?)\.?$/);
      if (m) {
        return t("issueMessages.details.antiEtchVia", { layer: m[1] });
      }
      break;
    }
    case "design_invalid_symbol": {
      m = raw.match(/^Unassigned symbol instance '(.*)' matches a component package/);
      if (m) {
        return t("issueMessages.details.invalidSymbol", { pkg: m[1] });
      }
      break;
    }
    case "electrical_single_net": {
      m = raw.match(/^Single-pin net (.*?) connected only to (.*?)\.?$/);
      if (m) {
        return t("issueMessages.details.singleNet", {
          net: localizeQaNetName(m[1], t),
          pin: m[2]
        });
      }
      break;
    }
    case "electrical_single_pin_comp": {
      m = raw.match(
        /^Multi-pin component (.*?) \((\d+) pins\) has only 1 non-dummy net pin connected/
      );
      if (m) {
        return t("issueMessages.details.singlePinComp", {
          comp: m[1],
          pins: m[2]
        });
      }
      break;
    }
    case "process_via_kind": {
      m = raw.match(
        /^Design has (\d+) distinct via drill diameters \(> 2\)\. Padstack (.*?) drill=([+-]?\d+(?:\.\d+)?), count=(\d+)\.?$/
      );
      if (m) {
        return t("issueMessages.details.viaKind", {
          kinds: m[1],
          pad: m[2],
          drill: m[3],
          count: m[4]
        });
      }
      break;
    }
    case "process_etch_on_solder": {
      m = raw.match(/^Pin\/Via exposed by soldermask opening on (TOP|BOTTOM) \(Net: ([^)]*)\)\.?$/);
      if (m) {
        return t("issueMessages.details.etchOnSolderPinVia", {
          side: localizeSide(m[1], t),
          net: localizeQaNetName(m[2], t)
        });
      }
      m = raw.match(/^Etch copper intersects soldermask opening on (TOP|BOTTOM) \(Net: ([^)]*)\)\.?$/);
      if (m) {
        return t("issueMessages.details.etchOnSolderEtch", {
          side: localizeSide(m[1], t),
          net: localizeQaNetName(m[2], t)
        });
      }
      break;
    }
    case "process_check_silk_width": {
      m = raw.match(
        /^Silkscreen line width ([+-]?\d+(?:\.\d+)?) < min ([+-]?\d+(?:\.\d+)?) on (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.silkWidthLine", {
          val: m[1],
          min: m[2],
          layer: m[3]
        });
      }
      m = raw.match(
        /^Silkscreen shape min dimension ([+-]?\d+(?:\.\d+)?) < min ([+-]?\d+(?:\.\d+)?) on (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.silkWidthShape", {
          val: m[1],
          min: m[2],
          layer: m[3]
        });
      }
      m = raw.match(
        /^Silkscreen text '(.*)' photoWidth ([+-]?\d+(?:\.\d+)?) < min ([+-]?\d+(?:\.\d+)?) on (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.silkWidthText", {
          text: m[1],
          val: m[2],
          min: m[3],
          layer: m[4]
        });
      }
      break;
    }
    case "process_text_direction": {
      m = raw.match(
        /^Silkscreen text '(.*)' rotation=([+-]?\d+(?:\.\d+)?) deg \(mirrored=([^)]*)\) on (.*?)\.?$/
      );
      if (m) {
        const isMir = m[3].trim().toLowerCase() === "t";
        return t("issueMessages.details.textDirection", {
          text: m[1],
          angle: m[2],
          mirror: isMir ? t("issueMessages.mirroredYes") : t("issueMessages.mirroredNo"),
          layer: m[4]
        });
      }
      break;
    }
    case "process_refdes_no_same_layer": {
      m = raw.match(/^RefDes '(.*)' on (.*?) mismatches symbol side\/mirror/);
      if (m) {
        return t("issueMessages.details.refdesNoSameLayer", {
          ref: m[1],
          layer: m[2]
        });
      }
      break;
    }
    case "process_line_to_pin_acute": {
      m = raw.match(/^Acute trace exit \(< 50 deg\) at SMD pin (.*?) \(Net: ([^)]*)\)\.?$/);
      if (m) {
        return t("issueMessages.details.lineToPinAcute", {
          pin: m[1],
          net: localizeQaNetName(m[2], t)
        });
      }
      break;
    }
    case "process_text_to_solder_mask": {
      m = raw.match(/^Silkscreen text '(.*)' overlaps soldermask opening \(([^)]*)\)\.?$/);
      if (m) {
        return t("issueMessages.details.textToSolderMask", {
          text: m[1],
          layer: m[2]
        });
      }
      break;
    }
    case "process_text_mirror": {
      m = raw.match(/^TOP silkscreen text '(.*)' is mirrored \(([^)]*)\)\.?$/);
      if (m) {
        return t("issueMessages.details.textMirrorTop", {
          text: m[1],
          layer: m[2]
        });
      }
      m = raw.match(/^BOTTOM silkscreen text '(.*)' is NOT mirrored \(([^)]*)\)\.?$/);
      if (m) {
        return t("issueMessages.details.textMirrorBottom", {
          text: m[1],
          layer: m[2]
        });
      }
      break;
    }
    case "process_copper_rate": {
      if (raw.includes("Cannot find ROUTE KEEPIN/ALL")) {
        return t("issueMessages.details.copperNoRki");
      }
      if (raw.includes("Invalid ROUTE KEEPIN/ALL area")) {
        return t("issueMessages.details.copperBadArea");
      }
      m = raw.match(
        /Outer layer copper ratio difference exceeds 0\.2\. Top=([+-]?\d+(?:\.\d+)?), Bottom=([+-]?\d+(?:\.\d+)?)/
      );
      if (m) {
        return t("issueMessages.details.copperOuter", { top: m[1], bot: m[2] });
      }
      m = raw.match(
        /Inner layer copper ratio difference exceeds 0\.4\. L2-L(\d+)=([+-]?\d+(?:\.\d+)?), L(\d+)-L(\d+)=([+-]?\d+(?:\.\d+)?)/
      );
      if (m) {
        return t("issueMessages.details.copperInner", {
          upperEnd: m[1],
          upperRate: m[2],
          lowerStart: m[3],
          lowerEnd: m[4],
          lowerRate: m[5]
        });
      }
      break;
    }
    case "process_nc_route_path_check": {
      if (raw.includes("NCROUTE_PATH line/shape found")) {
        return t("issueMessages.details.ncRoute");
      }
      break;
    }
  }

  return raw;
}

export function localizeQaIssue(
  item: DesignQaIssueItem,
  t: TFunction<"design-qa">
): LocalizedQaIssueText {
  return {
    title: localizeTitle(item, t),
    detail: localizeDetail(item, t),
    net: item.net ? localizeQaNetName(item.net, t) : null
  };
}

const ERROR_CODE_KEY_MAP: Record<string, string> = {
  DESIGN_QA_CONTEXT_INVALID: "errors.contextFailed",
  DESIGN_QA_CONTEXT_FAILED: "errors.contextFailed",
  DESIGN_QA_CONTEXT_DECODE_FAILED: "errors.contextFailed",
  DESIGN_QA_RULE_INVALID: "errors.ruleFailed",
  DESIGN_QA_RULE_FAILED: "errors.ruleFailed",
  DESIGN_QA_FOCUS_INVALID: "errors.focusFailed",
  DESIGN_QA_FOCUS_FAILED: "errors.focusFailed",
  DESIGN_QA_FOCUS_DECODE_FAILED: "errors.focusFailed",
  DESIGN_QA_RESTORE_INVALID: "errors.restoreFailed",
  DESIGN_QA_RESTORE_FAILED: "errors.restoreFailed",
  DESIGN_QA_RESTORE_DECODE_FAILED: "errors.restoreFailed",
  DESIGN_QA_REFLINK_INVALID: "errors.refLinkFailed",
  DESIGN_QA_REFLINK_FAILED: "errors.refLinkFailed",
  DESIGN_QA_REFLINK_DECODE_FAILED: "errors.refLinkFailed",
  DESIGN_QA_CLEAR_INVALID: "errors.clearFailed",
  DESIGN_QA_CLEAR_FAILED: "errors.clearFailed",
  DESIGN_QA_CLEAR_DECODE_FAILED: "errors.clearFailed",
  DESIGN_QA_FIX_EMPTY: "errors.fixEmpty",
  DESIGN_QA_FIX_INVALID: "errors.fixFailed",
  DESIGN_QA_FIX_FAILED: "errors.fixFailed",
  DESIGN_QA_FIX_DECODE_FAILED: "errors.fixFailed",
  DESIGN_QA_WAIVER_SERIALIZE_FAILED: "errors.waiverSaveFailed",
  DESIGN_QA_WAIVER_WRITE_FAILED: "errors.waiverSaveFailed",
  DESIGN_QA_NO_REPORT: "errors.noReport",
  DESIGN_QA_EXPORT_PATH_EMPTY: "errors.exportPathEmpty",
  DESIGN_QA_EXPORT_WRITE_FAILED: "errors.exportWriteFailed"
};

function localizeQaErrorText(raw: string, t: TFunction<"design-qa">): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.includes("No Allegro board design is currently open")) {
    return t("noDesignLoaded");
  }
  const unknownMatch = s.match(/Unknown FP_QA ruleId:\s*(\S+)/);
  if (unknownMatch) {
    return t("errors.unknownRule", { rule: unknownMatch[1] });
  }
  const skillMatch = s.match(/SKILL runtime error in ([a-z0-9_]+):\s*(.*)$/);
  if (skillMatch) {
    return t("issueMessages.skillRuntimeError", { rule: skillMatch[1], detail: skillMatch[2] });
  }
  const decodeMatch = s.match(/^Decode error:\s*(.*)$/);
  if (decodeMatch) {
    return t("errors.decodeError", { detail: decodeMatch[1] });
  }
  if (/timed?\s*out/i.test(s)) {
    return t("errors.timeout");
  }
  if (/bridge.*(?:not connected|offline|unavailable)/i.test(s) || /not connected to allegro/i.test(s)) {
    return t("errors.bridgeDisconnected");
  }
  return s;
}

export function localizeQaError(err: unknown, t: TFunction<"design-qa">): string {
  if (err === null || err === undefined) return "";
  if (typeof err === "string") {
    return localizeQaErrorText(err, t);
  }
  if (typeof err === "object") {
    const e = err as {
      code?: string;
      message?: string;
      meta?: { code?: string; message?: string; detail?: string };
    };
    const code = e.meta?.code || e.code || "";
    const detail = e.meta?.detail || "";
    const message = e.meta?.message || e.message || "";

    // Check specific detail/message patterns first (e.g. "No Allegro board design is currently open.")
    for (const candidate of [detail, message]) {
      if (!candidate) continue;
      const localized = localizeQaErrorText(candidate, t);
      if (localized !== candidate.trim()) {
        return localized;
      }
    }

    const mappedKey = ERROR_CODE_KEY_MAP[code];
    if (mappedKey) {
      const base = t(mappedKey);
      return detail ? `${base}: ${detail}` : base;
    }

    return localizeQaErrorText(detail || message || String(err), t);
  }
  return localizeQaErrorText(String(err), t);
}

export function localizeQaReportForExport(
  report: DesignQaReport,
  t: TFunction<"design-qa">
): DesignQaReport {
  return {
    ...report,
    results: report.results.map((r) => ({
      ...r,
      errorMessage: r.errorMessage ? localizeQaError(r.errorMessage, t) : null,
      items: r.items.map((it) => {
        const loc = localizeQaIssue(it, t);
        return {
          ...it,
          title: loc.title,
          detail: loc.detail,
          net: loc.net
        };
      })
    }))
  };
}
