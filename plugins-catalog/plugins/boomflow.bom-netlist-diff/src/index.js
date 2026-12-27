// BoomFlow Official P4 Showcase Plugin: boomflow.bom-netlist-diff
// Managed QuickJS-ng comparator (pure ES2020, zero Node/browser APIs).
// Explicitly binds BOTH Allegro Board IR (ctx.ir) and OrCAD Capture Schematic IR
// (ctx.args.schematicIr), computes structured BOM vs PCB netlist diff rows,
// skips DNP/DNR parts when configured, enforces maxRows table budget, and emits
// read-only highlightItems.v1 for mismatched/extra PCB components.

(function () {
  "use strict";

  const STATUS_RANK = {
    missing_in_pcb: 0,
    extra_in_pcb: 1,
    footprint_mismatch: 2,
    value_mismatch: 3,
    matched: 4,
  };

  const DNP_TEXT_TOKENS = {
    DNP: true,
    DNR: true,
    DNI: true,
    NC: true,
    NM: true,
    NOPOP: true,
    NO_POP: true,
    UNPOP: true,
    "DO NOT POPULATE": true,
    "DO NOT INSTALL": true,
    "DO NOT PLACE": true,
    "NOT POPULATED": true,
  };

  const TRUTHY_FLAG = {
    TRUE: true,
    YES: true,
    Y: true,
    "1": true,
    DNP: true,
    DNR: true,
    DNI: true,
  };

  const FALSY_POPULATE = {
    FALSE: true,
    NO: true,
    N: true,
    "0": true,
    DNP: true,
    DNR: true,
    DNI: true,
  };

  function cleanStr(val) {
    if (val === null || val === undefined) return "";
    return String(val).trim();
  }

  function normRefdes(val) {
    return cleanStr(val).toUpperCase();
  }

  function normFootprint(val, caseInsensitive) {
    const s = cleanStr(val);
    return caseInsensitive ? s.toUpperCase() : s;
  }

  function normValue(val) {
    return cleanStr(val).replace(/\s+/g, "").toUpperCase();
  }

  function compareNaturalRefdes(a, b) {
    const re = /^([A-Z_]+)(\d+)(.*)$/;
    const ma = re.exec(a);
    const mb = re.exec(b);
    if (ma && mb) {
      if (ma[1] !== mb[1]) return ma[1] < mb[1] ? -1 : 1;
      const na = parseInt(ma[2], 10);
      const nb = parseInt(mb[2], 10);
      if (na !== nb) return na - nb;
      if (ma[3] !== mb[3]) return ma[3] < mb[3] ? -1 : 1;
      return 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function isValidObjectKey(key) {
    if (typeof key !== "string") return false;
    const s = key.trim();
    if (!s || s.length > 256) return false;
    const lower = s.toLowerCase();
    if (lower.startsWith("dbid:") || lower.startsWith("ptr:") || lower.startsWith("0x")) {
      return false;
    }
    if (/[\s\\]/.test(s)) return false;
    return true;
  }

  function readMergedProps(part) {
    const merged = Object.create(null);
    const sources = [part.instanceProps, part.occOverrides, part.effectiveProps];
    for (let i = 0; i < sources.length; i += 1) {
      const bag = sources[i];
      if (!bag || typeof bag !== "object") continue;
      const keys = Object.keys(bag);
      for (let k = 0; k < keys.length; k += 1) {
        const key = keys[k];
        const val = cleanStr(bag[key]);
        if (val) {
          merged[key.trim().toUpperCase()] = val;
        }
      }
    }
    return merged;
  }

  function isPartDnp(part, mergedProps) {
    const valUpper = cleanStr(part.value).toUpperCase();
    if (valUpper) {
      if (DNP_TEXT_TOKENS[valUpper]) return true;
      if (
        valUpper.indexOf("(DNP)") >= 0 ||
        valUpper.indexOf("(DNR)") >= 0 ||
        valUpper.indexOf("(DNI)") >= 0 ||
        valUpper.endsWith("_DNP") ||
        valUpper.endsWith("_DNR")
      ) {
        return true;
      }
    }

    const dnpKeys = ["DNP", "DNR", "DNI", "NO_POP", "NOPOP", "BOM_IGNORE", "DO_NOT_POPULATE"];
    for (let i = 0; i < dnpKeys.length; i += 1) {
      const v = cleanStr(mergedProps[dnpKeys[i]]).toUpperCase();
      if (v && TRUTHY_FLAG[v]) return true;
    }

    const popKeys = ["POPULATE", "MOUNT", "INSTALL", "BOM_INCLUDE"];
    for (let i = 0; i < popKeys.length; i += 1) {
      const v = cleanStr(mergedProps[popKeys[i]]).toUpperCase();
      if (v && FALSY_POPULATE[v]) return true;
    }

    const statusKeys = ["STATUS", "ASSEMBLY", "PART_STATUS", "FIT"];
    for (let i = 0; i < statusKeys.length; i += 1) {
      const v = cleanStr(mergedProps[statusKeys[i]]).toUpperCase();
      if (v && DNP_TEXT_TOKENS[v]) return true;
    }

    return false;
  }

  function extractPcbValue(comp) {
    const direct = cleanStr(comp.value || comp.deviceValue || comp.partValue);
    if (direct) return direct;
    if (comp.properties && typeof comp.properties === "object") {
      const pVal = cleanStr(comp.properties.value || comp.properties.Value || comp.properties.VALUE);
      if (pVal) return pVal;
    }
    if (comp.effectiveProps && typeof comp.effectiveProps === "object") {
      const eVal = cleanStr(
        comp.effectiveProps.value || comp.effectiveProps.Value || comp.effectiveProps.VALUE
      );
      if (eVal) return eVal;
    }
    return "";
  }

  function normalizeContext(ctx, legacyArgs) {
    if (ctx && typeof ctx === "object" && ctx.ir === undefined && ctx.irVersion !== undefined) {
      return {
        commandId: "boomflow_bom_netlist_diff_compare",
        args: legacyArgs && typeof legacyArgs === "object" ? legacyArgs : {},
        ir: ctx,
      };
    }
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    return {
      commandId: safeCtx.commandId || "boomflow_bom_netlist_diff_compare",
      args: safeCtx.args && typeof safeCtx.args === "object" ? safeCtx.args : {},
      ir: safeCtx.ir && typeof safeCtx.ir === "object" ? safeCtx.ir : {},
    };
  }

  function plan(ctx, legacyArgs) {
    const norm = normalizeContext(ctx, legacyArgs);
    const boardIr = norm.ir;
    const args = norm.args;
    const schematicIr =
      args.schematicIr && typeof args.schematicIr === "object" ? args.schematicIr : null;

    const ignoreDnp = args.ignoreDnp !== false;
    const caseInsensitiveFootprint = args.caseInsensitiveFootprint !== false;
    const compareValues = args.compareValues !== false;
    const highlightMismatches = args.highlightMismatches !== false;
    const statusFilter = cleanStr(args.statusFilter || "all").toLowerCase();
    const refdesPrefix = normRefdes(args.refdesPrefix || "");

    const maxRowsNum = Number(args.maxRows);
    const maxRows =
      Number.isFinite(maxRowsNum) && maxRowsNum >= 1
        ? Math.min(5000, Math.floor(maxRowsNum))
        : 500;

    const warnings = [];
    function pushWarning(msg) {
      if (warnings.indexOf(msg) < 0) {
        warnings.push(msg);
      }
    }

    const boardSnapshotId = cleanStr(boardIr.snapshotId) || "unbound_board_snapshot";
    const boardDesignName =
      cleanStr(boardIr.designMeta && boardIr.designMeta.boardName) ||
      cleanStr(boardIr.designIdentity) ||
      "<unnamed board>";
    const boardComponents = Array.isArray(boardIr.components) ? boardIr.components : [];
    const boardNets = Array.isArray(boardIr.nets) ? boardIr.nets : [];

    if (boardIr.complete === false) {
      pushWarning("Allegro Board IR snapshot is marked incomplete; PCB component list may be partial.");
    }

    const schematicBound = Boolean(schematicIr && typeof schematicIr === "object");
    const schematicSnapshotId = schematicBound
      ? cleanStr(schematicIr.snapshotId) || "unbound_schematic_snapshot"
      : "missing_schematic_snapshot";
    const schematicProjectName = schematicBound
      ? cleanStr(schematicIr.projectMeta && schematicIr.projectMeta.projectName) ||
        cleanStr(schematicIr.dsnPath) ||
        "<unnamed schematic>"
      : "<not bound>";
    const schematicDsnPath = schematicBound ? cleanStr(schematicIr.dsnPath) : "";
    const schematicParts =
      schematicBound && Array.isArray(schematicIr.parts) ? schematicIr.parts : [];

    if (!schematicBound) {
      pushWarning(
        "Schematic IR snapshot (args.schematicIr) was not provided; all PCB components will be reported as extra_in_pcb."
      );
    } else if (schematicIr.complete === false) {
      pushWarning(
        "OrCAD Capture Schematic IR snapshot is marked incomplete; BOM part list may be partial."
      );
    }

    // Index Schematic BOM parts by normalized refdes (deduplicating multi-section gates cleanly)
    const bomMap = Object.create(null);
    const dnpSkippedSet = Object.create(null);
    let rawBomPartCount = 0;

    for (let i = 0; i < schematicParts.length; i += 1) {
      const part = schematicParts[i];
      if (!part || typeof part !== "object") continue;
      const refdes = normRefdes(part.refdes);
      if (!refdes) continue;
      rawBomPartCount += 1;

      const mergedProps = readMergedProps(part);
      const dnp = isPartDnp(part, mergedProps);
      const footprint =
        cleanStr(part.footprint) ||
        cleanStr(mergedProps["PCB FOOTPRINT"]) ||
        cleanStr(mergedProps.FOOTPRINT);
      const value = cleanStr(part.value) || cleanStr(mergedProps.VALUE);
      const mpn = cleanStr(part.mpn) || cleanStr(mergedProps.MPN);
      const schObjectKey = cleanStr(part.objectKey) || null;
      const hierPath = cleanStr(part.hierPath) || null;
      const pageName = cleanStr(part.pageName) || null;

      if (!bomMap[refdes]) {
        bomMap[refdes] = {
          refdes: refdes,
          footprint: footprint,
          value: value,
          mpn: mpn,
          schObjectKey: schObjectKey,
          hierPath: hierPath,
          pageName: pageName,
          isDnp: dnp,
        };
      } else {
        const existing = bomMap[refdes];
        if (!existing.footprint && footprint) existing.footprint = footprint;
        if (!existing.value && value) existing.value = value;
        if (!existing.mpn && mpn) existing.mpn = mpn;
        if (!existing.schObjectKey && schObjectKey) existing.schObjectKey = schObjectKey;
        if (!existing.hierPath && hierPath) existing.hierPath = hierPath;
        if (!existing.pageName && pageName) existing.pageName = pageName;
        if (dnp) existing.isDnp = true;
      }
    }

    const activeBomMap = Object.create(null);
    const bomKeys = Object.keys(bomMap);
    for (let i = 0; i < bomKeys.length; i += 1) {
      const key = bomKeys[i];
      const entry = bomMap[key];
      if (ignoreDnp && entry.isDnp) {
        dnpSkippedSet[key] = true;
      } else {
        activeBomMap[key] = entry;
      }
    }

    // Index Allegro PCB components by normalized refdes
    const pcbMap = Object.create(null);
    let duplicatePcbRefdesCount = 0;
    for (let i = 0; i < boardComponents.length; i += 1) {
      const comp = boardComponents[i];
      if (!comp || typeof comp !== "object") continue;
      const refdes = normRefdes(comp.refdes);
      if (!refdes) continue;

      if (pcbMap[refdes]) {
        duplicatePcbRefdesCount += 1;
        continue;
      }
      pcbMap[refdes] = {
        refdes: refdes,
        footprint: cleanStr(comp.footprint),
        value: extractPcbValue(comp),
        layer: cleanStr(comp.layer) || null,
        pcbObjectKey: cleanStr(comp.objectKey) || null,
      };
    }
    if (duplicatePcbRefdesCount > 0) {
      pushWarning(
        "Detected " + duplicatePcbRefdesCount + " duplicate refdes entry(ies) in Board IR components."
      );
    }

    // Union of active BOM refdes and non-DNP PCB refdes
    const allRefdesSet = Object.create(null);
    const activeBomKeys = Object.keys(activeBomMap);
    for (let i = 0; i < activeBomKeys.length; i += 1) {
      allRefdesSet[activeBomKeys[i]] = true;
    }
    const pcbKeys = Object.keys(pcbMap);
    for (let i = 0; i < pcbKeys.length; i += 1) {
      const key = pcbKeys[i];
      if (ignoreDnp && dnpSkippedSet[key]) {
        continue;
      }
      allRefdesSet[key] = true;
    }

    const allRows = [];
    let matchedCount = 0;
    let missingInPcbCount = 0;
    let extraInPcbCount = 0;
    let footprintMismatchCount = 0;
    let valueMismatchCount = 0;

    const unionKeys = Object.keys(allRefdesSet);
    for (let i = 0; i < unionKeys.length; i += 1) {
      const refdes = unionKeys[i];
      const bom = activeBomMap[refdes] || null;
      const pcb = pcbMap[refdes] || null;

      let status = "matched";
      let detail = "Refdes and footprint match between Schematic BOM and Allegro PCB.";

      if (bom && !pcb) {
        status = "missing_in_pcb";
        missingInPcbCount += 1;
        detail =
          "Present in Schematic BOM (" +
          (bom.footprint || "no footprint") +
          ") but missing in Allegro PCB.";
      } else if (!bom && pcb) {
        status = "extra_in_pcb";
        extraInPcbCount += 1;
        detail =
          "Placed on Allegro PCB (" +
          (pcb.footprint || "no footprint") +
          ") but absent from Schematic BOM.";
      } else if (bom && pcb) {
        const bomFp = normFootprint(bom.footprint, caseInsensitiveFootprint);
        const pcbFp = normFootprint(pcb.footprint, caseInsensitiveFootprint);
        const bomVal = normValue(bom.value);
        const pcbVal = normValue(pcb.value);

        const fpDiff = bomFp !== pcbFp;
        const valDiff = compareValues && Boolean(bomVal) && Boolean(pcbVal) && bomVal !== pcbVal;

        if (fpDiff) {
          status = "footprint_mismatch";
          footprintMismatchCount += 1;
          detail =
            "Footprint mismatch: BOM='" +
            (bom.footprint || "<empty>") +
            "' vs PCB='" +
            (pcb.footprint || "<empty>") +
            "'" +
            (valDiff
              ? "; Value mismatch: BOM='" + bom.value + "' vs PCB='" + pcb.value + "'"
              : "");
        } else if (valDiff) {
          status = "value_mismatch";
          valueMismatchCount += 1;
          detail =
            "Value mismatch: BOM='" + bom.value + "' vs PCB='" + pcb.value + "'";
        } else {
          status = "matched";
          matchedCount += 1;
        }
      }

      allRows.push({
        refdes: refdes,
        status: status,
        bomFootprint: bom ? bom.footprint || null : null,
        pcbFootprint: pcb ? pcb.footprint || null : null,
        bomValue: bom ? bom.value || null : null,
        pcbValue: pcb ? pcb.value || null : null,
        mpn: bom ? bom.mpn || null : null,
        pcbLayer: pcb ? pcb.layer : null,
        hierPath: bom ? bom.hierPath : null,
        pageName: bom ? bom.pageName : null,
        pcbObjectKey: pcb ? pcb.pcbObjectKey : null,
        schObjectKey: bom ? bom.schObjectKey : null,
        detail: detail,
      });
    }

    // Deterministic ordering: issues first, then natural refdes order
    allRows.sort(function (a, b) {
      const ra = STATUS_RANK[a.status] !== undefined ? STATUS_RANK[a.status] : 9;
      const rb = STATUS_RANK[b.status] !== undefined ? STATUS_RANK[b.status] : 9;
      if (ra !== rb) return ra - rb;
      return compareNaturalRefdes(a.refdes, b.refdes);
    });

    // Apply optional prefix and status filter
    const filteredRows = [];
    for (let i = 0; i < allRows.length; i += 1) {
      const row = allRows[i];
      if (refdesPrefix && !row.refdes.startsWith(refdesPrefix)) {
        continue;
      }
      if (statusFilter && statusFilter !== "all") {
        if (statusFilter === "issues") {
          if (row.status === "matched") continue;
        } else if (statusFilter === "mismatch") {
          if (row.status !== "footprint_mismatch" && row.status !== "value_mismatch") {
            continue;
          }
        } else if (row.status !== statusFilter) {
          continue;
        }
      }
      filteredRows.push(row);
    }

    const truncated = filteredRows.length > maxRows;
    const returnedRows = truncated ? filteredRows.slice(0, maxRows) : filteredRows;
    if (truncated) {
      pushWarning(
        "Diff rows truncated to maxRows=" +
          maxRows +
          " (total filtered rows: " +
          filteredRows.length +
          "). Narrow refdesPrefix or statusFilter to inspect remaining items."
      );
    }

    // Emit read-only highlightItems.v1 for PCB mismatches / extras
    const operations = [];
    if (highlightMismatches) {
      const seenHighlight = Object.create(null);
      const highlightKeys = [];
      for (let i = 0; i < filteredRows.length && highlightKeys.length < 200; i += 1) {
        const row = filteredRows[i];
        if (row.status === "matched" || row.status === "missing_in_pcb") {
          continue;
        }
        if (row.pcbObjectKey && isValidObjectKey(row.pcbObjectKey) && !seenHighlight[row.pcbObjectKey]) {
          seenHighlight[row.pcbObjectKey] = true;
          highlightKeys.push(row.pcbObjectKey);
        }
      }
      if (highlightKeys.length > 0) {
        operations.push({
          op: "highlightItems.v1",
          objectKeys: highlightKeys,
          color: "#ef4444",
          zoom: true,
        });
      }
    }

    const dnpSkipped = Object.keys(dnpSkippedSet).sort(compareNaturalRefdes);
    const issueCount =
      missingInPcbCount + extraInPcbCount + footprintMismatchCount + valueMismatchCount;

    return {
      operations: operations,
      report: {
        snapshots: {
          boardSnapshotId: boardSnapshotId,
          boardDesignName: boardDesignName,
          boardSessionId: cleanStr(boardIr.sessionId) || null,
          boardDocumentEpoch:
            typeof boardIr.documentEpoch === "number" ? boardIr.documentEpoch : null,
          boardDesignRevision:
            typeof boardIr.designRevision === "number" ? boardIr.designRevision : null,
          boardComponentCount: boardComponents.length,
          boardNetCount: boardNets.length,
          boardComplete: boardIr.complete !== false,
          schematicBound: schematicBound,
          schematicSnapshotId: schematicSnapshotId,
          schematicProjectName: schematicProjectName,
          schematicDsnPath: schematicDsnPath || null,
          schematicSessionId: schematicBound ? cleanStr(schematicIr.sessionId) || null : null,
          schematicDocumentEpoch:
            schematicBound && typeof schematicIr.documentEpoch === "number"
              ? schematicIr.documentEpoch
              : null,
          schematicDesignRevision:
            schematicBound && typeof schematicIr.designRevision === "number"
              ? schematicIr.designRevision
              : null,
          schematicPartCount: rawBomPartCount,
          schematicComplete: schematicBound ? schematicIr.complete !== false : false,
        },
        summary: {
          boardSnapshotId: boardSnapshotId,
          schematicSnapshotId: schematicSnapshotId,
          totalBomParts: bomKeys.length,
          dnpSkippedCount: dnpSkipped.length,
          activeBomParts: activeBomKeys.length,
          totalPcbComponents: pcbKeys.length,
          totalRows: filteredRows.length,
          returnedRows: returnedRows.length,
          matchedCount: matchedCount,
          missingInPcbCount: missingInPcbCount,
          extraInPcbCount: extraInPcbCount,
          footprintMismatchCount: footprintMismatchCount,
          valueMismatchCount: valueMismatchCount,
          issueCount: issueCount,
          maxRows: maxRows,
          truncated: truncated,
        },
        truncated: truncated,
        dnpSkipped: dnpSkipped,
        rows: returnedRows,
        warnings: warnings,
      },
    };
  }

  if (typeof globalThis !== "undefined") {
    globalThis.plan = plan;
  }
  if (typeof module !== "undefined" && module && typeof module.exports === "object") {
    module.exports = { plan: plan };
  }
})();
