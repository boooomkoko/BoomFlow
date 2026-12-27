// BoomFlow Official Plugin: boomflow.diffpair-auto-detect
// Managed QuickJS-ng sandbox entrypoint (pure ES2020, zero Node/browser APIs).
// Detects _DP/_DN, _P/_N, and +/- differential pairs from Board IR v1 nets,
// skips existing ir.diffPairs, and gracefully degrades to read-only
// recommendations (operations: []) when constraint write capability is absent.

(function () {
  "use strict";

  const WRITE_CAPABILITY_TOKENS = {
    diffpairswrite: true,
    "diffpairs.write": true,
    "constraints.write": true,
    "constraints.diffpair.write": true,
    "creatediffpair.v1": true,
    "ops.creatediffpair.v1": true,
    "mutation.creatediffpair.v1": true,
  };

  function hasConstraintWriteCapability(ir) {
    if (!ir || !Array.isArray(ir.supportedFields)) {
      return false;
    }
    for (let i = 0; i < ir.supportedFields.length; i += 1) {
      const token = String(ir.supportedFields[i] || "").trim().toLowerCase();
      if (WRITE_CAPABILITY_TOKENS[token]) {
        return true;
      }
    }
    return false;
  }

  function sanitizePairName(prefix, baseName, usedNames) {
    const raw = (String(prefix || "") + String(baseName || ""))
      .toUpperCase()
      .replace(/[^A-Z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const core = raw || "DIFF_PAIR";
    let candidate = core;
    let suffix = 2;
    while (usedNames[candidate]) {
      candidate = core + "_" + suffix;
      suffix += 1;
    }
    usedNames[candidate] = true;
    return candidate;
  }

  function matchNetPattern(netName, patternMode) {
    const upper = netName.toUpperCase();

    if (patternMode === "all" || patternMode === "dp_dn") {
      if (upper.length > 3 && upper.endsWith("_DP")) {
        return { base: upper.slice(0, -3), polarity: "pos", pattern: "_DP/_DN" };
      }
      if (upper.length > 3 && upper.endsWith("_DN")) {
        return { base: upper.slice(0, -3), polarity: "neg", pattern: "_DP/_DN" };
      }
    }

    if (patternMode === "all" || patternMode === "p_n") {
      if (upper.length > 2 && upper.endsWith("_P")) {
        return { base: upper.slice(0, -2), polarity: "pos", pattern: "_P/_N" };
      }
      if (upper.length > 2 && upper.endsWith("_N")) {
        return { base: upper.slice(0, -2), polarity: "neg", pattern: "_P/_N" };
      }
    }

    if (patternMode === "all" || patternMode === "plus_minus") {
      if (upper.length > 1 && upper.endsWith("+")) {
        return { base: upper.slice(0, -1), polarity: "pos", pattern: "+/-" };
      }
      if (upper.length > 1 && upper.endsWith("-")) {
        return { base: upper.slice(0, -1), polarity: "neg", pattern: "+/-" };
      }
    }

    return null;
  }

  function normalizeContext(ctx, legacyArgs) {
    if (ctx && typeof ctx === "object" && ctx.ir === undefined && ctx.irVersion !== undefined) {
      return {
        commandId: "boomflow_diffpair_auto_detect_plan",
        args: legacyArgs && typeof legacyArgs === "object" ? legacyArgs : {},
        ir: ctx,
      };
    }
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    return {
      commandId: safeCtx.commandId || "boomflow_diffpair_auto_detect_plan",
      args: safeCtx.args && typeof safeCtx.args === "object" ? safeCtx.args : {},
      ir: safeCtx.ir && typeof safeCtx.ir === "object" ? safeCtx.ir : {},
    };
  }

  function plan(ctx, legacyArgs) {
    const norm = normalizeContext(ctx, legacyArgs);
    const ir = norm.ir;
    const args = norm.args;

    const netFilter = String(args.netFilter || "").trim().toUpperCase();
    const patternModeRaw = String(args.patternMode || "all").trim().toLowerCase();
    const patternMode =
      patternModeRaw === "p_n" || patternModeRaw === "dp_dn" || patternModeRaw === "plus_minus"
        ? patternModeRaw
        : "all";
    const namePrefix = String(args.namePrefix || "").trim();
    const applyCreate = args.applyCreate !== false;
    const allowWrite = args.allowWrite !== false;
    const includeExisting = args.includeExisting !== false;

    const warnings = [];
    const existingDiffPairs = Array.isArray(ir.diffPairs) ? ir.diffPairs : [];
    const existingPairNames = Object.create(null);
    const existingMemberNets = Object.create(null);
    const existingByPairKey = Object.create(null);

    for (let i = 0; i < existingDiffPairs.length; i += 1) {
      const dp = existingDiffPairs[i];
      if (!dp || typeof dp !== "object") continue;
      const dpName = String(dp.name || "").trim();
      const pos = String(dp.posNet || "").trim();
      const neg = String(dp.negNet || "").trim();
      if (dpName) existingPairNames[dpName.toUpperCase()] = true;
      if (pos) existingMemberNets[pos.toUpperCase()] = dpName || "<existing>";
      if (neg) existingMemberNets[neg.toUpperCase()] = dpName || "<existing>";
      if (pos && neg) {
        existingByPairKey[pos.toUpperCase() + "|" + neg.toUpperCase()] = dpName;
      }
    }

    const nets = Array.isArray(ir.nets) ? ir.nets : [];
    const buckets = Object.create(null);
    const bucketOrder = [];

    for (let i = 0; i < nets.length; i += 1) {
      const n = nets[i];
      if (!n || typeof n !== "object") continue;
      const netName = String(n.name || "").trim();
      if (!netName) continue;
      if (netFilter && netName.toUpperCase().indexOf(netFilter) < 0) continue;

      const matched = matchNetPattern(netName, patternMode);
      if (!matched || !matched.base) continue;

      const bucketKey = matched.pattern + "::" + matched.base;
      if (!buckets[bucketKey]) {
        buckets[bucketKey] = {
          base: matched.base,
          pattern: matched.pattern,
          posNets: [],
          negNets: [],
        };
        bucketOrder.push(bucketKey);
      }
      if (matched.polarity === "pos") {
        buckets[bucketKey].posNets.push(netName);
      } else {
        buckets[bucketKey].negNets.push(netName);
      }
    }

    bucketOrder.sort();

    const writeCapabilityAvailable = hasConstraintWriteCapability(ir);
    const canEmitCreateOps = applyCreate && allowWrite && writeCapabilityAvailable;
    const degradedToReadOnly = applyCreate && !canEmitCreateOps;

    if (degradedToReadOnly) {
      if (!allowWrite) {
        warnings.push(
          "Write proposals are disabled by caller (allowWrite=false); degraded to read-only recommendation report with operations=[]."
        );
      } else if (!writeCapabilityAvailable) {
        warnings.push(
          "Host Board IR does not advertise diff-pair constraint write capability in supportedFields; degraded to read-only recommendation report with operations=[]."
        );
      }
    }

    const usedPairNames = Object.create(null);
    const existingKeys = Object.keys(existingPairNames);
    for (let i = 0; i < existingKeys.length; i += 1) {
      usedPairNames[existingKeys[i]] = true;
    }

    const claimedNets = Object.create(null);
    const operations = [];
    const rows = [];

    let newDetectedCount = 0;
    let skippedExistingCount = 0;
    let ambiguousCount = 0;

    for (let i = 0; i < bucketOrder.length; i += 1) {
      const b = buckets[bucketOrder[i]];
      if (b.posNets.length === 0 || b.negNets.length === 0) {
        continue;
      }
      if (b.posNets.length > 1 || b.negNets.length > 1) {
        ambiguousCount += 1;
        warnings.push(
          "Ambiguous differential net group for base '" +
            b.base +
            "' (" +
            b.pattern +
            "): pos=[" +
            b.posNets.join(", ") +
            "], neg=[" +
            b.negNets.join(", ") +
            "]; skipped."
        );
        continue;
      }

      const posNet = b.posNets[0];
      const negNet = b.negNets[0];
      const posUpper = posNet.toUpperCase();
      const negUpper = negNet.toUpperCase();

      if (claimedNets[posUpper] || claimedNets[negUpper]) {
        ambiguousCount += 1;
        warnings.push(
          "Skipping overlapping candidate (" +
            posNet +
            ", " +
            negNet +
            ") because one net was already matched by another pattern."
        );
        continue;
      }
      claimedNets[posUpper] = true;
      claimedNets[negUpper] = true;

      const existingName =
        existingByPairKey[posUpper + "|" + negUpper] ||
        existingMemberNets[posUpper] ||
        existingMemberNets[negUpper] ||
        null;

      if (existingName) {
        skippedExistingCount += 1;
        if (includeExisting) {
          rows.push({
            objectKey: "net/" + posNet,
            pairName: existingName,
            posNet: posNet,
            negNet: negNet,
            pattern: b.pattern,
            status: "existing",
          });
        }
        continue;
      }

      const pairName = sanitizePairName(namePrefix, b.base, usedPairNames);
      newDetectedCount += 1;

      if (canEmitCreateOps) {
        operations.push({
          op: "createDiffPair.v1",
          name: pairName,
          posNet: posNet,
          negNet: negNet,
        });
      }

      rows.push({
        objectKey: "net/" + posNet,
        pairName: pairName,
        posNet: posNet,
        negNet: negNet,
        pattern: b.pattern,
        status: canEmitCreateOps ? "proposed_create" : "recommended_readonly",
      });
    }

    if (ir.complete === false) {
      warnings.push("Board IR snapshot is marked incomplete; net list may be partial.");
    }

    const modeLabel = canEmitCreateOps
      ? "propose_create"
      : degradedToReadOnly
        ? "degraded_readonly"
        : "scan_only";

    return {
      operations: operations,
      report: {
        summary: {
          mode: modeLabel,
          totalNetsScanned: nets.length,
          existingDiffPairs: existingDiffPairs.length,
          newCandidatesDetected: newDetectedCount,
          proposedCreateOps: operations.length,
          skippedExistingPairs: skippedExistingCount,
          ambiguousSkipped: ambiguousCount,
          writeCapabilityAvailable: writeCapabilityAvailable,
          degradedToReadOnly: degradedToReadOnly,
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
