// Managed QuickJS-ng plugin: zanford.schematic-quick-tools
// Read-only attribute checks for the workbench and design QA.
// Zero external network/filesystem access.

(function () {
  "use strict";

  const ILLEGAL_REF_RE = /[^A-Za-z0-9_?-]/;
  const ILLEGAL_FP_RE = /[^A-Za-z0-9_.\-+]/;
  const DNP_RE = /(?:^|[\s_\-/])(NC|DNP|DNI|NM|NO[\s_-]*STUFF|UNPOP)(?:$|[\s_\-/])/i;

  function toBool(v, fallback) {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      if (s === "true" || s === "1" || s === "yes") return true;
      if (s === "false" || s === "0" || s === "no") return false;
    }
    return fallback;
  }

  function runChecks(ir, opts) {
    if (!ir || !Array.isArray(ir.parts) || ir.complete === false) throw Error("Incomplete schematic IR");
    const parts = Array.isArray(ir && ir.parts) ? ir.parts : [];
    const checkDupRef = toBool(opts.checkDupRef, true);
    const checkUnannotated = toBool(opts.checkUnannotated, true);
    const checkIllegalChars = toBool(opts.checkIllegalChars, true);
    const checkMissingFootprint = toBool(opts.checkMissingFootprint, true);
    const checkDnpAudit = toBool(opts.checkDnpAudit, true);
    const highlightErrors = toBool(opts.highlightErrors, true);
    const maxRows = Math.max(1, Math.min(2000, Number(opts.maxRows) || 500));

    const issues = [];
    const refGroups = new Map();
    const errorKeys = new Set();

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const eff = (part.effectiveProps && typeof part.effectiveProps === "object") ? part.effectiveProps : {};
      const ref = String(part.refdes || eff["Part Reference"] || "").trim();
      const fp = String(part.footprint || eff["PCB Footprint"] || "").trim();
      const val = String(part.value || eff["Value"] || "").trim();
      const page = String(part.pageName || "");
      const hier = String(part.hierPath || "/");
      const objectKey = String(part.objectKey || "");

      if (ref) {
        const key = ref.toUpperCase();
        const bucket = refGroups.get(key) || [];
        bucket.push({ ref, page, hier, objectKey });
        refGroups.set(key, bucket);
      }

      if (checkUnannotated && (!ref || ref.indexOf("?") >= 0)) {
        issues.push({
          severity: "error",
          ruleId: "unannotated",
          ruleLabel: "Unannotated Refdes",
          refdes: ref || "(empty)",
          page,
          hierPath: hier,
          objectKey,
          detail: "Reference designator is empty or contains '?'"
        });
        if (objectKey) errorKeys.add(objectKey);
      }

      if (checkIllegalChars && ref && ILLEGAL_REF_RE.test(ref)) {
        issues.push({
          severity: "error",
          ruleId: "illegal_char",
          ruleLabel: "Illegal Refdes Char",
          refdes: ref,
          page,
          hierPath: hier,
          objectKey,
          detail: "Refdes contains characters outside [A-Za-z0-9_?-]"
        });
        if (objectKey) errorKeys.add(objectKey);
      }

      if (checkIllegalChars && fp && ILLEGAL_FP_RE.test(fp)) {
        issues.push({
          severity: "warning",
          ruleId: "illegal_char",
          ruleLabel: "Illegal Footprint Char",
          refdes: ref || "(empty)",
          page,
          hierPath: hier,
          objectKey,
          detail: "PCB Footprint '" + fp + "' contains whitespace or special symbols"
        });
      }

      if (checkMissingFootprint && !fp) {
        issues.push({
          severity: "warning",
          ruleId: "missing_footprint",
          ruleLabel: "Missing Footprint",
          refdes: ref || "(empty)",
          page,
          hierPath: hier,
          objectKey,
          detail: "Part has no PCB Footprint assigned"
        });
      }

      if (checkDnpAudit) {
        const combined = [val, String(eff["DNP"] || ""), String(eff["NC"] || ""), String(eff["Populate"] || "")].join(" ");
        if (DNP_RE.test(combined)) {
          issues.push({
            severity: "info",
            ruleId: "dnp_audit",
            ruleLabel: "DNP / NC Part",
            refdes: ref || "(empty)",
            page,
            hierPath: hier,
            objectKey,
            detail: "Marked as NC/DNP (Value='" + val + "')"
          });
        }
      }
    }

    if (checkDupRef) {
      for (const [upperRef, bucket] of refGroups.entries()) {
        if (upperRef.indexOf("?") >= 0) continue;
        if (bucket.length <= 1) continue;
        const distinctKeys = new Set(bucket.map((b) => b.objectKey || (b.hier + ":" + b.page)));
        if (distinctKeys.size <= 1) continue;
        const pages = Array.from(new Set(bucket.map((b) => b.page || b.hier))).join(", ");
        for (const item of bucket) {
          issues.push({
            severity: "error",
            ruleId: "dup_ref",
            ruleLabel: "Duplicate Refdes",
            refdes: item.ref,
            page: item.page,
            hierPath: item.hier,
            objectKey: item.objectKey,
            detail: "Duplicate refdes '" + item.ref + "' occurs " + bucket.length + " times (" + pages + ")"
          });
          if (item.objectKey) errorKeys.add(item.objectKey);
        }
      }
    }

    const sevOrder = { error: 0, warning: 1, info: 2 };
    issues.sort((a, b) => (sevOrder[a.severity] - sevOrder[b.severity]) || a.refdes.localeCompare(b.refdes));

    const errorCount = issues.filter((i) => i.severity === "error").length;
    const warningCount = issues.filter((i) => i.severity === "warning").length;
    const infoCount = issues.filter((i) => i.severity === "info").length;

    const operations = [];
    if (highlightErrors && errorKeys.size > 0) {
      operations.push({
        op: "highlightItems.v1",
        objectKeys: Array.from(errorKeys).slice(0, 200),
        color: "#ef4444",
        zoom: false
      });
    }

    return {
      totalParts: parts.length,
      totalIssues: issues.length,
      errorCount,
      warningCount,
      infoCount,
      rows: issues.slice(0, maxRows),
      operations
    };
  }

  function plan(ctx) {
    const ir = (ctx && ctx.ir) || {};
    const args = (ctx && ctx.args) || {};
    const res = runChecks(ir, args);
    return {
      summary: "Scanned " + res.totalParts + " part(s): " + res.errorCount + " error(s), " + res.warningCount + " warning(s), " + res.infoCount + " DNP/NC info",
      operations: res.operations,
      report: {
        summary: {
          totalParts: res.totalParts,
          totalIssues: res.totalIssues,
          errorCount: res.errorCount,
          warningCount: res.warningCount,
          infoCount: res.infoCount
        },
        rows: res.rows
      }
    };
  }

  function hook(ctx) {
    const ir = (ctx && ctx.ir) || {};
    const res = runChecks(ir, { highlightErrors: false, checkDnpAudit: false });
    return {
      findings: res.rows.map((r) => ({
        ruleId: "quick_drc." + r.ruleId,
        severity: r.severity,
        objectKey: r.objectKey || ("part/" + r.refdes),
        message: "[" + r.refdes + "] " + r.detail
      }))
    };
  }

  module.exports = { plan, hook };
})();
