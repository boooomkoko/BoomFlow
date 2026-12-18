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
        const key = raw.includes("mm>=4")
          ? "issueMessages.titles.designUnitMetric"
          : "issueMessages.titles.designUnit";
        return t(key, { unit: m[1] || "-", accuracy: m[2] });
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
        /^Outer copper ratio diff ([+-]?\d+(?:\.\d+)?) > ([+-]?\d+(?:\.\d+)?) \(TOP=([+-]?\d+(?:\.\d+)?), BOT=([+-]?\d+(?:\.\d+)?)\)/
      );
      if (m) {
        return t("issueMessages.titles.copperOuter", {
          diff: m[1],
          limit: m[2],
          top: m[3],
          bot: m[4]
        });
      }
      m = raw.match(
        /^Inner copper ratio diff ([+-]?\d+(?:\.\d+)?) > ([+-]?\d+(?:\.\d+)?) \(L2-L(\d+)=([+-]?\d+(?:\.\d+)?), L(\d+)-L(\d+)=([+-]?\d+(?:\.\d+)?)\)/
      );
      if (m) {
        return t("issueMessages.titles.copperInner", {
          diff: m[1],
          limit: m[2],
          upperEnd: m[3],
          upperRate: m[4],
          lowerStart: m[5],
          lowerEnd: m[6],
          lowerRate: m[7]
        });
      }
      break;
    }
    case "process_nc_route_path_check": {
      if (raw === "Confirm NC Route Path geometry") {
        return t("issueMessages.titles.ncRoute");
      }
      m = raw.match(/^NC slot width ([+-]?\d+(?:\.\d+)?) mm < ([+-]?\d+(?:\.\d+)?) mm$/);
      if (m) {
        return t("issueMessages.titles.ncRouteWidth", { width: m[1], min: m[2] });
      }
      m = raw.match(/^Copper < ([+-]?\d+(?:\.\d+)?) mil from NC slot \(([^)]*)\)$/);
      if (m) {
        return t("issueMessages.titles.ncRouteCopper", { clear: m[1], layer: m[2] });
      }
      break;
    }
    case "process_aspect_ratio": {
      m = raw.match(
        /^Aspect Ratio ([+-]?\d+(?:\.\d+)?):1 > ([+-]?\d+(?:\.\d+)?):1 \(Drill ([+-]?\d+(?:\.\d+)?) mm\)$/
      );
      if (m) {
        return t("issueMessages.titles.aspectRatio", {
          ratio: m[1],
          limit: m[2],
          drill: m[3]
        });
      }
      break;
    }
    case "process_copper_trace_cap": {
      m = raw.match(
        /^Outer trace ([+-]?\d+(?:\.\d+)?) mil < ([+-]?\d+(?:\.\d+)?) mil \(([^)]*)\)$/
      );
      if (m) {
        return t("issueMessages.titles.copperTraceCap", {
          width: m[1],
          min: m[2],
          oz: m[3]
        });
      }
      break;
    }
    case "design_antipad_clearance": {
      m = raw.match(
        /^AntiPad (.*?): ([+-]?\d+(?:\.\d+)?) mil < ([+-]?\d+(?:\.\d+)?) mil \(([^)]*)\)$/
      );
      if (m) {
        return t("issueMessages.titles.antipadClearance", {
          pad: m[1],
          clear: m[2],
          min: m[3],
          layer: m[4]
        });
      }
      break;
    }
    case "electrical_two_pin_same_net": {
      m = raw.match(/^2-Pin Short:\s*(.*?)\s*->\s*(.*)$/);
      if (m) {
        return t("issueMessages.titles.twoPinSameNet", {
          comp: m[1],
          net: localizeQaNetName(m[2], t)
        });
      }
      break;
    }
    case "electrical_same_val_diff_pkg": {
      m = raw.match(/^Same Value Diff Pkg:\s*(\S+)\s+(.*?)\s+\((.*?)\s+vs\s+(.*)\)$/);
      if (m) {
        return t("issueMessages.titles.sameValDiffPkg", {
          prefix: m[1],
          val: m[2],
          pkg: m[3],
          majority: m[4]
        });
      }
      break;
    }
    case "process_annular_ring": {
      m = raw.match(
        /^Annular Ring ([+-]?\d+(?:\.\d+)?) mil < ([+-]?\d+(?:\.\d+)?) mil \(([^)]*)\)$/
      );
      if (m) {
        return t("issueMessages.titles.annularRing", {
          ring: m[1],
          min: m[2],
          pad: m[3]
        });
      }
      break;
    }
    case "si_cross_plane": {
      m = raw.match(/^Cross Plane Split:\s*(.*?)\s+\((.*?)\s*\/\s*(.*)\)$/);
      if (m) {
        return t("issueMessages.titles.crossPlaneSplit", {
          net: localizeQaNetName(m[1], t),
          planeA: m[2],
          planeB: m[3]
        });
      }
      m = raw.match(/^Cross Plane Gap:\s*(.*?)\s+\(([+-]?\d+(?:\.\d+)?) mil\)$/);
      if (m) {
        return t("issueMessages.titles.crossPlaneGap", {
          net: localizeQaNetName(m[1], t),
          span: m[2]
        });
      }
      break;
    }
    case "si_testpoint_stub": {
      m = raw.match(
        /^Testpoint Stub ([+-]?\d+(?:\.\d+)?) mil > ([+-]?\d+(?:\.\d+)?) mil \(([^)]*)\)$/
      );
      if (m) {
        return t("issueMessages.titles.testpointStub", {
          len: m[1],
          limit: m[2],
          net: localizeQaNetName(m[3], t)
        });
      }
      break;
    }
    case "dfa_refdes_proximity": {
      m = raw.match(/^RefDes '(.*)' closer to (.*)$/);
      if (m) {
        return t("issueMessages.titles.refdesProximity", {
          ref: m[1],
          neighbor: m[2]
        });
      }
      break;
    }
    case "dfa_board_edge_clear": {
      m = raw.match(
        /^Board Edge:\s*(.*?)\s+\(([+-]?\d+(?:\.\d+)?) mm < ([+-]?\d+(?:\.\d+)?) mm\)$/
      );
      if (m) {
        return t("issueMessages.titles.boardEdgeClear", {
          comp: m[1],
          dist: m[2],
          limit: m[3]
        });
      }
      m = raw.match(
        /^Mounting Hole:\s*(.*?)\s+\(([+-]?\d+(?:\.\d+)?) mm < ([+-]?\d+(?:\.\d+)?) mm\)$/
      );
      if (m) {
        return t("issueMessages.titles.mountingHoleClear", {
          comp: m[1],
          dist: m[2],
          limit: m[3]
        });
      }
      break;
    }
    case "dfa_bga_rework_clear": {
      m = raw.match(
        /^BGA Rework:\s*(.*?)\s*->\s*(.*?)\s+\(([+-]?\d+(?:\.\d+)?) mm < ([+-]?\d+(?:\.\d+)?) mm\)$/
      );
      if (m) {
        return t("issueMessages.titles.bgaReworkClear", {
          bga: m[1],
          comp: m[2],
          dist: m[3],
          limit: m[4]
        });
      }
      break;
    }
    case "dfa_wave_solder_clear": {
      m = raw.match(
        /^Wave Solder:\s*(.*?)\s*->\s*(.*?)\s+\(([+-]?\d+(?:\.\d+)?) mm < ([+-]?\d+(?:\.\d+)?) mm\)$/
      );
      if (m) {
        return t("issueMessages.titles.waveSolderClear", {
          smd: m[1],
          pth: m[2],
          dist: m[3],
          limit: m[4]
        });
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
        const key = raw.includes("mm (accuracy >= 4)")
          ? "issueMessages.details.designUnitMetric"
          : "issueMessages.details.designUnit";
        return t(key, { unit: m[1], accuracy: m[2] });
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
      m = raw.match(
        /^Near-overlapping vias on net (.*?) \(dist=([+-]?\d+(?:\.\d+)?) mil < ([+-]?\d+(?:\.\d+)?) mil\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.viaOverlapNear", {
          net: localizeQaNetName(m[1], t),
          dist: m[2],
          limit: m[3]
        });
      }
      m = raw.match(
        /^Near-overlapping vias across nets (.*?) \/ (.*?) \(dist=([+-]?\d+(?:\.\d+)?) mil < ([+-]?\d+(?:\.\d+)?) mil\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.viaOverlapCrossNet", {
          net1: localizeQaNetName(m[1], t),
          net2: localizeQaNetName(m[2], t),
          dist: m[3],
          limit: m[4]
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
        /^Design has (\d+) distinct (?:through-hole )?via drill diameters \(> (\d+)\)\. Padstack (.*?) drill=([+-]?\d+(?:\.\d+)?), count=(\d+)\.?$/
      );
      if (m) {
        return t("issueMessages.details.viaKind", {
          kinds: m[1],
          limit: m[2],
          pad: m[3],
          drill: m[4],
          count: m[5]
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
      m = raw.match(
        /^Acute trace exit \(< ([+-]?\d+(?:\.\d+)?) deg\) at SMD pin (.*?) \(Net: ([^)]*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.lineToPinAcute", {
          deg: m[1],
          pin: m[2],
          net: localizeQaNetName(m[3], t)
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
      m = raw.match(
        /^Silkscreen text '(.*)' violates ([+-]?\d+(?:\.\d+)?) mil clearance to soldermask opening \(([^)]*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.textToSolderMaskClear", {
          text: m[1],
          clear: m[2],
          layer: m[3]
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
        /Outer layer copper ratio difference exceeds ([+-]?\d+(?:\.\d+)?)\. Top=([+-]?\d+(?:\.\d+)?), Bottom=([+-]?\d+(?:\.\d+)?)/
      );
      if (m) {
        return t("issueMessages.details.copperOuter", { limit: m[1], top: m[2], bot: m[3] });
      }
      m = raw.match(
        /Inner layer copper ratio difference exceeds ([+-]?\d+(?:\.\d+)?)\. L2-L(\d+)=([+-]?\d+(?:\.\d+)?), L(\d+)-L(\d+)=([+-]?\d+(?:\.\d+)?)/
      );
      if (m) {
        return t("issueMessages.details.copperInner", {
          limit: m[1],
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
      if (raw.includes("NCROUTE_PATH line/shape found")) {
        return t("issueMessages.details.ncRoute");
      }
      m = raw.match(
        /^NCROUTE_PATH slot (?:shape min dimension |width )([+-]?\d+(?:\.\d+)?) mm is narrower than min ([+-]?\d+(?:\.\d+)?) mm/
      );
      if (m) {
        return t("issueMessages.details.ncRouteWidth", { width: m[1], min: m[2] });
      }
      m = raw.match(
        /^Etch copper on (.*?) \(Net: ([^)]*)\) is within ([+-]?\d+(?:\.\d+)?) mil of BOARD GEOMETRY\/NCROUTE_PATH/
      );
      if (m) {
        return t("issueMessages.details.ncRouteCopper", {
          layer: m[1],
          net: localizeQaNetName(m[2], t),
          clear: m[3]
        });
      }
      break;
    }
    case "process_aspect_ratio": {
      m = raw.match(
        /^Plated drill (.*?) diameter ([+-]?\d+(?:\.\d+)?) mm \(([+-]?\d+(?:\.\d+)?) mil\) on ([+-]?\d+(?:\.\d+)?) mm board gives aspect ratio ([+-]?\d+(?:\.\d+)?):1 > ([+-]?\d+(?:\.\d+)?):1\.?$/
      );
      if (m) {
        return t("issueMessages.details.aspectRatio", {
          pad: m[1],
          drill: m[2],
          drillMil: m[3],
          board: m[4],
          ratio: m[5],
          limit: m[6]
        });
      }
      break;
    }
    case "process_copper_trace_cap": {
      m = raw.match(
        /^Outer etch cline width ([+-]?\d+(?:\.\d+)?) mil \(([+-]?\d+(?:\.\d+)?) mm\) on (.*?) is below ([+-]?\d+(?:\.\d+)?) mil capability for (.*?) copper \(Net: ([^)]*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.copperTraceCap", {
          width: m[1],
          widthMm: m[2],
          layer: m[3],
          min: m[4],
          oz: m[5],
          net: localizeQaNetName(m[6], t)
        });
      }
      break;
    }
    case "design_antipad_clearance": {
      m = raw.match(
        /^Negative plane (.*?) antipad clearance ([+-]?\d+(?:\.\d+)?) mil \(radial ([+-]?\d+(?:\.\d+)?) mil\) on padstack (.*?) is below ([+-]?\d+(?:\.\d+)?) mil \(Net: ([^)]*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.antipadClearance", {
          layer: m[1],
          clear: m[2],
          radial: m[3],
          pad: m[4],
          min: m[5],
          net: localizeQaNetName(m[6], t)
        });
      }
      break;
    }
    case "electrical_two_pin_same_net": {
      m = raw.match(
        /^2-pin component (.*?) \(([^)]*)\) has both pins connected to the same net (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.twoPinSameNet", {
          comp: m[1],
          pkg: m[2],
          net: localizeQaNetName(m[3], t)
        });
      }
      break;
    }
    case "electrical_same_val_diff_pkg": {
      m = raw.match(
        /^Value '(.*)' \(([^)]*)\) uses minority package (.*?) \(x(\d+): ([^)]*)\) vs majority (.*?) \(x(\d+)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.sameValDiffPkg", {
          val: m[1],
          prefix: m[2],
          pkg: m[3],
          count: m[4],
          refs: m[5],
          majority: m[6],
          majCount: m[7]
        });
      }
      break;
    }
    case "process_annular_ring": {
      m = raw.match(
        /^Padstack (.*?) on (.*?) has annular ring ([+-]?\d+(?:\.\d+)?) mil \(pad ([+-]?\d+(?:\.\d+)?) mil, drill ([+-]?\d+(?:\.\d+)?) mil\) < ([+-]?\d+(?:\.\d+)?) mil \(Net: ([^)]*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.annularRing", {
          pad: m[1],
          layer: m[2],
          ring: m[3],
          padMil: m[4],
          drillMil: m[5],
          min: m[6],
          net: localizeQaNetName(m[7], t)
        });
      }
      break;
    }
    case "si_cross_plane": {
      m = raw.match(
        /^Trace on (.*?) \(Net: ([^)]*)\) crosses reference plane split on (.*?) \((.*?)\s*->\s*(.*)\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.crossPlaneSplit", {
          layer: m[1],
          net: localizeQaNetName(m[2], t),
          planeLayer: m[3],
          planeA: m[4],
          planeB: m[5]
        });
      }
      m = raw.match(
        /^Trace on (.*?) \(Net: ([^)]*)\) runs ([+-]?\d+(?:\.\d+)?) mil \(>= ([+-]?\d+(?:\.\d+)?) mil\) without adjacent reference plane on (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.crossPlaneGap", {
          layer: m[1],
          net: localizeQaNetName(m[2], t),
          span: m[3],
          min: m[4],
          planeLayer: m[5]
        });
      }
      break;
    }
    case "si_testpoint_stub": {
      m = raw.match(
        /^Testpoint(?:\s+(\S+))? on net (.*?) has stub length ([+-]?\d+(?:\.\d+)?) mil \(> ([+-]?\d+(?:\.\d+)?) mil\) on (.*?)\.?$/
      );
      if (m) {
        return t("issueMessages.details.testpointStub", {
          tp: m[1] || "-",
          net: localizeQaNetName(m[2], t),
          len: m[3],
          limit: m[4],
          layer: m[5]
        });
      }
      break;
    }
    case "dfa_refdes_proximity": {
      m = raw.match(
        /^RefDes '(.*)' on (TOP|BOTTOM) is closer to neighbor (.*?) \(([+-]?\d+(?:\.\d+)?) mil\) than its own component \(([+-]?\d+(?:\.\d+)?) mil\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.refdesProximity", {
          ref: m[1],
          side: localizeSide(m[2], t),
          neighbor: m[3],
          nbrDist: m[4],
          ownDist: m[5]
        });
      }
      break;
    }
    case "dfa_board_edge_clear": {
      m = raw.match(
        /^Component (.*?) \((TOP|BOTTOM)\) is ([+-]?\d+(?:\.\d+)?) mm from board edge \(< ([+-]?\d+(?:\.\d+)?) mm assembly clearance\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.boardEdgeClear", {
          comp: m[1],
          side: localizeSide(m[2], t),
          dist: m[3],
          limit: m[4]
        });
      }
      m = raw.match(
        /^Component (.*?) \((TOP|BOTTOM)\) is ([+-]?\d+(?:\.\d+)?) mm from NPTH mounting hole (.*?) \(< ([+-]?\d+(?:\.\d+)?) mm\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.mountingHoleClear", {
          comp: m[1],
          side: localizeSide(m[2], t),
          dist: m[3],
          hole: m[4],
          limit: m[5]
        });
      }
      break;
    }
    case "dfa_bga_rework_clear": {
      m = raw.match(
        /^Component (.*?) is ([+-]?\d+(?:\.\d+)?) mm from BGA (.*?) on (TOP|BOTTOM) \(< ([+-]?\d+(?:\.\d+)?) mm rework clearance\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.bgaReworkClear", {
          comp: m[1],
          dist: m[2],
          bga: m[3],
          side: localizeSide(m[4], t),
          limit: m[5]
        });
      }
      break;
    }
    case "dfa_wave_solder_clear": {
      m = raw.match(
        /^Wave-side SMD (.*?) on (TOP|BOTTOM) is ([+-]?\d+(?:\.\d+)?) mm from PTH pin (.*?) \(< ([+-]?\d+(?:\.\d+)?) mm wave solder clearance\)\.?$/
      );
      if (m) {
        return t("issueMessages.details.waveSolderClear", {
          smd: m[1],
          side: localizeSide(m[2], t),
          dist: m[3],
          pth: m[4],
          limit: m[5]
        });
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
