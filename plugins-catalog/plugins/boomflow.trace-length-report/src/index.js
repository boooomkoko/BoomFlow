// BoomFlow Official Plugin: boomflow.trace-length-report
// Managed QuickJS-ng sandbox entrypoint (pure ES2020, zero Node/browser APIs).
// Computes exact planar line + arc lengths and separate via vertical Z-lengths
// from Canonical Board IR v1 without ever treating missing stackup thickness as 0.

(function () {
  "use strict";

  function toMmFactor(units) {
    const u = String(units || "mm").trim().toLowerCase();
    if (u === "mm" || u === "millimeter" || u === "millimeters") return 1.0;
    if (u === "mil" || u === "mils") return 0.0254;
    if (u === "inch" || u === "inches" || u === "in") return 25.4;
    if (u === "um" || u === "micron" || u === "microns") return 0.001;
    if (u === "cm" || u === "centimeter" || u === "centimeters") return 10.0;
    return 1.0;
  }

  function round4(val) {
    return Math.round(val * 10000) / 10000;
  }

  function isFiniteNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  function normalizeLayerKey(raw) {
    const s = String(raw || "").trim().toUpperCase();
    if (!s) return "";
    const slash = s.lastIndexOf("/");
    return slash >= 0 ? s.slice(slash + 1).trim() : s;
  }

  function buildStackupIndex(stackup) {
    const byKey = Object.create(null);
    const list = Array.isArray(stackup) ? stackup : [];
    for (let i = 0; i < list.length; i += 1) {
      const layer = list[i];
      if (!layer || typeof layer !== "object") continue;
      const keys = [
        String(layer.subclass || "").trim().toUpperCase(),
        String(layer.name || "").trim().toUpperCase(),
        normalizeLayerKey(layer.subclass),
        normalizeLayerKey(layer.name),
      ];
      for (let k = 0; k < keys.length; k += 1) {
        const key = keys[k];
        if (key && byKey[key] === undefined) {
          byKey[key] = i;
        }
      }
    }
    return { list: list, byKey: byKey };
  }

  function resolveLayerIdx(stackupIdx, layerName) {
    const raw = String(layerName || "").trim().toUpperCase();
    if (!raw) return -1;
    if (stackupIdx.byKey[raw] !== undefined) return stackupIdx.byKey[raw];
    const norm = normalizeLayerKey(raw);
    if (norm && stackupIdx.byKey[norm] !== undefined) return stackupIdx.byKey[norm];
    return -1;
  }

  function computeTrackLengthDb(track) {
    if (!track || typeof track !== "object") return { kind: "line", lengthDb: 0, valid: false };
    const x1 = Number(track.x1Db);
    const y1 = Number(track.y1Db);
    const x2 = Number(track.x2Db);
    const y2 = Number(track.y2Db);
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      return { kind: String(track.kind || "line"), lengthDb: 0, valid: false };
    }

    const kind = String(track.kind || "line").toLowerCase();
    if (kind === "arc" && isFiniteNum(track.cxDb) && isFiniteNum(track.cyDb) && isFiniteNum(track.sweepDeg)) {
      let radius = Math.hypot(x1 - track.cxDb, y1 - track.cyDb);
      if (radius === 0) {
        radius = Math.hypot(x2 - track.cxDb, y2 - track.cyDb);
      }
      const arcLen = radius * Math.abs(track.sweepDeg) * (Math.PI / 180.0);
      return { kind: "arc", lengthDb: arcLen, valid: true };
    }

    const lineLen = Math.hypot(x2 - x1, y2 - y1);
    return { kind: "line", lengthDb: lineLen, valid: true };
  }

  function computeViaZLength(via, stackupIdx) {
    const startIdx = resolveLayerIdx(stackupIdx, via.startLayer);
    const endIdx = resolveLayerIdx(stackupIdx, via.endLayer);
    if (startIdx < 0 || endIdx < 0) {
      return {
        unknown: true,
        zMm: null,
        reason:
          "Via " +
          String(via.objectKey || "<unnamed>") +
          " references unmapped stackup layer(s): " +
          String(via.startLayer || "<none>") +
          " -> " +
          String(via.endLayer || "<none>"),
      };
    }

    if (startIdx === endIdx) {
      return { unknown: false, zMm: 0.0, reason: null };
    }

    const lo = Math.min(startIdx, endIdx);
    const hi = Math.max(startIdx, endIdx);
    let sumMm = 0.0;
    const missingLayers = [];

    if (hi - lo === 1) {
      const l0 = stackupIdx.list[lo];
      const l1 = stackupIdx.list[hi];
      if (!l0 || l0.thicknessMm === null || l0.thicknessMm === undefined || !isFiniteNum(l0.thicknessMm) || l0.thicknessMm < 0) {
        missingLayers.push(String((l0 && (l0.name || l0.subclass)) || "layer#" + lo));
      } else {
        sumMm += l0.thicknessMm * 0.5;
      }
      if (!l1 || l1.thicknessMm === null || l1.thicknessMm === undefined || !isFiniteNum(l1.thicknessMm) || l1.thicknessMm < 0) {
        missingLayers.push(String((l1 && (l1.name || l1.subclass)) || "layer#" + hi));
      } else {
        sumMm += l1.thicknessMm * 0.5;
      }
    } else {
      for (let i = lo + 1; i < hi; i += 1) {
        const layer = stackupIdx.list[i];
        const tMm = layer ? layer.thicknessMm : null;
        if (tMm === null || tMm === undefined || !isFiniteNum(tMm) || tMm < 0) {
          missingLayers.push(String((layer && (layer.name || layer.subclass)) || "layer#" + i));
        } else {
          sumMm += tMm;
        }
      }
    }

    if (missingLayers.length > 0) {
      return {
        unknown: true,
        zMm: null,
        reason:
          "Missing stackup thicknessMm on traversed layer(s): " +
          missingLayers.join(", "),
      };
    }

    return { unknown: false, zMm: sumMm, reason: null };
  }

  function normalizeContext(ctx, legacyArgs) {
    if (ctx && typeof ctx === "object" && ctx.ir === undefined && ctx.irVersion !== undefined) {
      return {
        commandId: "boomflow_trace_length_report_run",
        args: legacyArgs && typeof legacyArgs === "object" ? legacyArgs : {},
        ir: ctx,
      };
    }
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    return {
      commandId: safeCtx.commandId || "boomflow_trace_length_report_run",
      args: safeCtx.args && typeof safeCtx.args === "object" ? safeCtx.args : {},
      ir: safeCtx.ir && typeof safeCtx.ir === "object" ? safeCtx.ir : {},
    };
  }

  function plan(ctx, legacyArgs) {
    const norm = normalizeContext(ctx, legacyArgs);
    const ir = norm.ir;
    const args = norm.args;

    const mmFactor = toMmFactor(ir.units || "mm");
    const stackupIdx = buildStackupIndex(ir.stackup);

    const netFilter = String(args.netFilter || "").trim().toUpperCase();
    const minLengthMm = isFiniteNum(Number(args.minLengthMm)) ? Math.max(0, Number(args.minLengthMm)) : 0;
    const includeViaZ = args.includeViaZ !== false;
    const sortBy = String(args.sortBy || "planarLengthMm");
    const highlightTopNet = args.highlightTopNet === true;
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(2000, Math.floor(limitRaw)) : 100;

    const warnings = [];
    const seenWarnings = Object.create(null);
    function pushWarning(msg) {
      if (!seenWarnings[msg]) {
        seenWarnings[msg] = true;
        warnings.push(msg);
      }
    }

    const netMap = Object.create(null);
    function ensureNet(netName, objectKey, pinCount) {
      const name = String(netName || "").trim();
      if (!name) return null;
      if (!netMap[name]) {
        netMap[name] = {
          net: name,
          objectKey: objectKey || "net/" + name,
          pinCount: Number.isFinite(Number(pinCount)) ? Number(pinCount) : 0,
          lineCount: 0,
          arcCount: 0,
          lineLengthMm: 0.0,
          arcLengthMm: 0.0,
          viaCount: 0,
          viaVerticalLengthMm: 0.0,
          verticalLengthUnknown: false,
          layers: Object.create(null),
        };
      } else {
        if (objectKey && !netMap[name].objectKey) {
          netMap[name].objectKey = objectKey;
        }
        if (Number.isFinite(Number(pinCount)) && Number(pinCount) > netMap[name].pinCount) {
          netMap[name].pinCount = Number(pinCount);
        }
      }
      return netMap[name];
    }

    const irNets = Array.isArray(ir.nets) ? ir.nets : [];
    for (let i = 0; i < irNets.length; i += 1) {
      const n = irNets[i];
      if (!n || typeof n !== "object") continue;
      ensureNet(n.name, n.objectKey, n.pinCount);
    }

    const tracks = Array.isArray(ir.tracks) ? ir.tracks : [];
    let invalidTrackCount = 0;
    for (let i = 0; i < tracks.length; i += 1) {
      const tr = tracks[i];
      if (!tr || typeof tr !== "object") continue;
      const entry = ensureNet(tr.net, null, 0);
      if (!entry) continue;
      const seg = computeTrackLengthDb(tr);
      if (!seg.valid) {
        invalidTrackCount += 1;
        continue;
      }
      const lenMm = seg.lengthDb * mmFactor;
      if (seg.kind === "arc") {
        entry.arcCount += 1;
        entry.arcLengthMm += lenMm;
      } else {
        entry.lineCount += 1;
        entry.lineLengthMm += lenMm;
      }
      if (tr.layer) {
        entry.layers[String(tr.layer)] = true;
      }
    }
    if (invalidTrackCount > 0) {
      pushWarning("Skipped " + invalidTrackCount + " track segment(s) with non-finite coordinates.");
    }

    const vias = Array.isArray(ir.vias) ? ir.vias : [];
    for (let i = 0; i < vias.length; i += 1) {
      const v = vias[i];
      if (!v || typeof v !== "object") continue;
      const entry = ensureNet(v.net, null, 0);
      if (!entry) continue;
      entry.viaCount += 1;
      if (includeViaZ) {
        const zRes = computeViaZLength(v, stackupIdx);
        if (zRes.unknown) {
          entry.verticalLengthUnknown = true;
          pushWarning("Net '" + entry.net + "': " + zRes.reason + " (via Z-length marked unknown, not treated as 0).");
        } else if (isFiniteNum(zRes.zMm)) {
          entry.viaVerticalLengthMm += zRes.zMm;
        }
      }
    }

    const allRows = [];
    const netNames = Object.keys(netMap);
    let netsWithUnknownZ = 0;
    let totalPlanarAllMm = 0.0;

    for (let i = 0; i < netNames.length; i += 1) {
      const entry = netMap[netNames[i]];
      const planarMm = entry.lineLengthMm + entry.arcLengthMm;
      totalPlanarAllMm += planarMm;

      if (entry.verticalLengthUnknown) {
        netsWithUnknownZ += 1;
      }

      if (netFilter && entry.net.toUpperCase().indexOf(netFilter) < 0) {
        continue;
      }
      if (planarMm < minLengthMm) {
        continue;
      }

      const viaZOut = !includeViaZ
        ? null
        : entry.verticalLengthUnknown
          ? null
          : round4(entry.viaVerticalLengthMm);
      const totalOut = !includeViaZ
        ? round4(planarMm)
        : entry.verticalLengthUnknown
          ? null
          : round4(planarMm + entry.viaVerticalLengthMm);

      allRows.push({
        objectKey: entry.objectKey,
        net: entry.net,
        pinCount: entry.pinCount,
        lineSegments: entry.lineCount,
        arcSegments: entry.arcCount,
        lineLengthMm: round4(entry.lineLengthMm),
        arcLengthMm: round4(entry.arcLengthMm),
        planarLengthMm: round4(planarMm),
        viaCount: entry.viaCount,
        viaVerticalLengthMm: viaZOut,
        totalLengthMm: totalOut,
        verticalLengthUnknown: entry.verticalLengthUnknown,
        layers: Object.keys(entry.layers).sort().join(", "),
      });
    }

    allRows.sort(function (a, b) {
      if (sortBy === "net") {
        return a.net < b.net ? -1 : a.net > b.net ? 1 : 0;
      }
      if (sortBy === "viaCount") {
        if (b.viaCount !== a.viaCount) return b.viaCount - a.viaCount;
      } else if (sortBy === "totalLengthMm") {
        const ta = isFiniteNum(a.totalLengthMm) ? a.totalLengthMm : a.planarLengthMm;
        const tb = isFiniteNum(b.totalLengthMm) ? b.totalLengthMm : b.planarLengthMm;
        if (tb !== ta) return tb - ta;
      } else {
        if (b.planarLengthMm !== a.planarLengthMm) return b.planarLengthMm - a.planarLengthMm;
      }
      return a.net < b.net ? -1 : a.net > b.net ? 1 : 0;
    });

    const rows = allRows.slice(0, limit);
    const operations = [];

    if (highlightTopNet && rows.length > 0) {
      operations.push({
        op: "highlightItems.v1",
        objectKeys: [rows[0].objectKey],
        color: "#38bdf8",
        zoom: true,
      });
    }

    if (ir.complete === false) {
      pushWarning("Board IR snapshot is marked incomplete; computed trace lengths may omit unfetched geometry.");
    }

    return {
      operations: operations,
      report: {
        summary: {
          irUnits: String(ir.units || "mm"),
          stackupLayerCount: stackupIdx.list.length,
          totalNetsScanned: netNames.length,
          matchedNets: allRows.length,
          returnedNets: rows.length,
          totalTracksScanned: tracks.length,
          totalViasScanned: vias.length,
          totalPlanarLengthMm: round4(totalPlanarAllMm),
          netsWithUnknownVerticalLength: netsWithUnknownZ,
          topNet: rows.length > 0 ? rows[0].net : null,
          topNetPlanarLengthMm: rows.length > 0 ? rows[0].planarLengthMm : null,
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
