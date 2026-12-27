// BoomFlow Official Plugin: boomflow.refdes-align
// Managed QuickJS-ng sandbox entrypoint (pure ES2020, zero Node/browser APIs).
// Proposes validated moveRefdes.v1 MutationOps with exact expect preconditions.

(function () {
  "use strict";

  function unitToMilsFactor(unit) {
    const u = String(unit || "mm").trim().toLowerCase();
    if (u === "mil" || u === "mils") return 1.0;
    if (u === "inch" || u === "inches" || u === "in") return 1000.0;
    if (u === "mm" || u === "millimeter" || u === "millimeters") return 1000.0 / 25.4;
    if (u === "um" || u === "micron" || u === "microns") return 1.0 / 25.4;
    if (u === "cm" || u === "centimeter" || u === "centimeters") return 10000.0 / 25.4;
    return null;
  }

  function roundToAccuracy(val, accuracy) {
    const acc = Number.isInteger(accuracy) && accuracy >= 0 && accuracy <= 8 ? accuracy : 4;
    const scale = Math.pow(10, acc);
    const rounded = Math.round(val * scale) / scale;
    return Object.is(rounded, -0) ? 0 : rounded;
  }

  function parseLengthToDb(input, boardUnits, accuracy) {
    if (input === null || input === undefined) {
      return { ok: true, valueDb: 0 };
    }
    const dbFactor = unitToMilsFactor(boardUnits || "mm");
    if (dbFactor === null) {
      return { ok: false, valueDb: 0, error: "Unsupported board unit: " + String(boardUnits) };
    }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) {
        return { ok: false, valueDb: 0, error: "Non-finite offset value" };
      }
      return { ok: true, valueDb: roundToAccuracy(input, accuracy) };
    }
    if (typeof input === "object") {
      const numVal = Number(input.value);
      if (!Number.isFinite(numVal)) {
        return { ok: false, valueDb: 0, error: "Non-finite length.value in offset parameter" };
      }
      const srcUnit = input.unit || boardUnits || "mm";
      const srcFactor = unitToMilsFactor(srcUnit);
      if (srcFactor === null) {
        return { ok: false, valueDb: 0, error: "Unsupported length unit: " + String(srcUnit) };
      }
      const converted = (numVal * srcFactor) / dbFactor;
      return { ok: true, valueDb: roundToAccuracy(converted, accuracy) };
    }
    return { ok: false, valueDb: 0, error: "Invalid offset parameter type" };
  }

  function naturalCompare(a, b) {
    const sa = String(a || "");
    const sb = String(b || "");
    const re = /^([A-Za-z_]+)(\d+)(.*)$/;
    const ma = re.exec(sa);
    const mb = re.exec(sb);
    if (ma && mb && ma[1] === mb[1]) {
      const na = parseInt(ma[2], 10);
      const nb = parseInt(mb[2], 10);
      if (na !== nb) return na - nb;
      return ma[3] < mb[3] ? -1 : ma[3] > mb[3] ? 1 : 0;
    }
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }

  function buildSelectionSet(selection) {
    const set = Object.create(null);
    if (!Array.isArray(selection)) return set;
    for (let i = 0; i < selection.length; i += 1) {
      const item = selection[i];
      if (typeof item === "string" && item.trim()) {
        set[item.trim().toUpperCase()] = true;
      } else if (item && typeof item === "object") {
        if (item.objectKey) set[String(item.objectKey).trim().toUpperCase()] = true;
        if (item.refdes) set[String(item.refdes).trim().toUpperCase()] = true;
      }
    }
    return set;
  }

  function normalizeContext(ctx, legacyArgs) {
    if (ctx && typeof ctx === "object" && ctx.ir === undefined && ctx.irVersion !== undefined) {
      return {
        commandId: "boomflow_refdes_align_plan",
        args: legacyArgs && typeof legacyArgs === "object" ? legacyArgs : {},
        ir: ctx,
      };
    }
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    return {
      commandId: safeCtx.commandId || "boomflow_refdes_align_plan",
      args: safeCtx.args && typeof safeCtx.args === "object" ? safeCtx.args : {},
      ir: safeCtx.ir && typeof safeCtx.ir === "object" ? safeCtx.ir : {},
    };
  }

  function plan(ctx, legacyArgs) {
    const norm = normalizeContext(ctx, legacyArgs);
    const ir = norm.ir;
    const args = norm.args;

    const boardUnits = String(ir.units || "mm");
    const accuracy = Number.isInteger(ir.accuracy) ? ir.accuracy : 4;
    const epsilon = Math.pow(10, -Math.min(Math.max(accuracy, 1), 6)) * 0.5;

    const mode = args.mode === "offset" ? "offset" : "center";
    const skipLocked = args.skipLocked !== false;
    const refdesPrefix = String(args.refdesPrefix || "").trim().toUpperCase();
    const layerFilter = String(args.layerFilter || "all").trim().toUpperCase();
    const onlySelected = args.onlySelected === true;

    const warnings = [];
    let dxDb = 0;
    let dyDb = 0;
    if (mode === "offset") {
      const ox = parseLengthToDb(args.offsetX, boardUnits, accuracy);
      const oy = parseLengthToDb(args.offsetY, boardUnits, accuracy);
      if (!ox.ok) {
        warnings.push("Invalid offsetX: " + ox.error + "; falling back to 0.");
      } else {
        dxDb = ox.valueDb;
      }
      if (!oy.ok) {
        warnings.push("Invalid offsetY: " + oy.error + "; falling back to 0.");
      } else {
        dyDb = oy.valueDb;
      }
    }

    const selectionSet = buildSelectionSet(ir.selection);
    const components = Array.isArray(ir.components) ? ir.components.slice() : [];
    components.sort(function (a, b) {
      return naturalCompare(a && a.refdes, b && b.refdes);
    });

    const operations = [];
    const rows = [];

    let matchedComponents = 0;
    let proposedCount = 0;
    let unchangedCount = 0;
    let skippedLockedCount = 0;
    let skippedMissingTextCount = 0;

    for (let i = 0; i < components.length; i += 1) {
      const comp = components[i];
      if (!comp || typeof comp !== "object") continue;

      const refdes = String(comp.refdes || "").trim();
      const compKey = String(comp.objectKey || ("comp/" + refdes));
      const compLayer = String(comp.layer || "").trim().toUpperCase();

      if (refdesPrefix && refdes.toUpperCase().indexOf(refdesPrefix) !== 0) {
        continue;
      }
      if (layerFilter !== "ALL" && compLayer !== layerFilter) {
        continue;
      }
      if (onlySelected) {
        const keyMatched =
          selectionSet[compKey.toUpperCase()] ||
          selectionSet[refdes.toUpperCase()];
        if (!keyMatched) continue;
      }

      matchedComponents += 1;

      const cx = Number(comp.xDb);
      const cy = Number(comp.yDb);
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
        warnings.push("Component '" + refdes + "' has non-finite coordinates; skipped.");
        continue;
      }

      const rt = comp.refdesText;
      if (!rt || typeof rt !== "object" || !rt.objectKey || !Number.isFinite(Number(rt.xDb)) || !Number.isFinite(Number(rt.yDb))) {
        skippedMissingTextCount += 1;
        warnings.push("Component '" + refdes + "' is missing refdesText geometry; skipped.");
        rows.push({
          objectKey: compKey,
          refdes: refdes,
          layer: comp.layer || "",
          status: "missing_refdes_text",
          currentXDb: null,
          currentYDb: null,
          targetXDb: null,
          targetYDb: null,
        });
        continue;
      }

      const curX = roundToAccuracy(Number(rt.xDb), accuracy);
      const curY = roundToAccuracy(Number(rt.yDb), accuracy);
      const isLocked = rt.locked === true;

      if (isLocked) {
        skippedLockedCount += 1;
        if (!skipLocked) {
          warnings.push(
            "Refdes '" +
              refdes +
              "' (" +
              rt.objectKey +
              ") is locked; moveRefdes.v1 requires locked=false precondition and will not move locked labels."
          );
        }
        rows.push({
          objectKey: rt.objectKey,
          refdes: refdes,
          layer: rt.layer || comp.layer || "",
          status: "skipped_locked",
          currentXDb: curX,
          currentYDb: curY,
          targetXDb: curX,
          targetYDb: curY,
        });
        continue;
      }

      const targetX = roundToAccuracy(cx + dxDb, accuracy);
      const targetY = roundToAccuracy(cy + dyDb, accuracy);

      if (Math.abs(targetX - curX) <= epsilon && Math.abs(targetY - curY) <= epsilon) {
        unchangedCount += 1;
        rows.push({
          objectKey: rt.objectKey,
          refdes: refdes,
          layer: rt.layer || comp.layer || "",
          status: "already_aligned",
          currentXDb: curX,
          currentYDb: curY,
          targetXDb: targetX,
          targetYDb: targetY,
        });
        continue;
      }

      operations.push({
        op: "moveRefdes.v1",
        objectKey: String(rt.objectKey),
        expect: {
          xDb: curX,
          yDb: curY,
          locked: false,
        },
        set: {
          xDb: targetX,
          yDb: targetY,
        },
      });
      proposedCount += 1;

      rows.push({
        objectKey: String(rt.objectKey),
        refdes: refdes,
        layer: rt.layer || comp.layer || "",
        status: "proposed",
        currentXDb: curX,
        currentYDb: curY,
        targetXDb: targetX,
        targetYDb: targetY,
      });
    }

    if (ir.complete === false) {
      warnings.push("Board IR snapshot is marked incomplete; verify full component list before applying.");
    }

    return {
      operations: operations,
      report: {
        summary: {
          mode: mode,
          boardUnits: boardUnits,
          offsetXDb: dxDb,
          offsetYDb: dyDb,
          matchedComponents: matchedComponents,
          proposedMoves: proposedCount,
          alreadyAligned: unchangedCount,
          skippedLocked: skippedLockedCount,
          skippedMissingText: skippedMissingTextCount,
        },
        rows: rows,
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
