// BoomFlow Official Plugin: boomflow.erp-part-enricher
// Managed QuickJS-ng sandbox entrypoint (pure ES2020, zero Node/browser APIs).
// Implements:
//   - hook(ctx) for `enrich:capture.hoverCard` and `check:design_qa`
//   - plan(ctx) for standalone ERP catalog enrichment & part compliance audit

(function () {
  "use strict";

  const OFFLINE_CATALOG = {
    "STM32F405RGT6": {
      erpCode: "ERP-MCU-00405",
      manufacturer: "STMicroelectronics",
      category: "MCU",
      lifecycle: "Active",
      stock: 4820,
      unitPriceUsd: 4.65,
      packageTokens: ["LQFP64", "LQFP-64", "QFP64"],
      expectedValueTokens: ["STM32F405", "STM32F405RGT6"],
      preferred: true,
      link: "https://www.st.com/en/microcontrollers-microprocessors/stm32f405rg.html",
    },
    "STM32G431CBU6": {
      erpCode: "ERP-MCU-00431",
      manufacturer: "STMicroelectronics",
      category: "MCU",
      lifecycle: "Active",
      stock: 9150,
      unitPriceUsd: 2.18,
      packageTokens: ["UFQFPN48", "QFN48", "QFN-48"],
      expectedValueTokens: ["STM32G431", "STM32G431CBU6"],
      preferred: true,
      link: "https://www.st.com/en/microcontrollers-microprocessors/stm32g431cb.html",
    },
    "ESP32-S3-WROOM-1-N16R8": {
      erpCode: "ERP-RF-00302",
      manufacturer: "Espressif",
      category: "Wireless Module",
      lifecycle: "Active",
      stock: 3400,
      unitPriceUsd: 3.15,
      packageTokens: ["WROOM-1", "WROOM1", "ESP32-S3-WROOM"],
      expectedValueTokens: ["ESP32-S3", "WROOM"],
      preferred: true,
      link: "https://www.espressif.com/en/products/modules",
    },
    "TPS54302DDCR": {
      erpCode: "ERP-PWR-05430",
      manufacturer: "Texas Instruments",
      category: "Buck Converter",
      lifecycle: "Active",
      stock: 16500,
      unitPriceUsd: 0.48,
      packageTokens: ["SOT23-6", "SOT-23-6", "TSOT23-6", "DDC"],
      expectedValueTokens: ["TPS54302"],
      preferred: true,
      link: "https://www.ti.com/product/TPS54302",
    },
    "AMS1117-3.3": {
      erpCode: "ERP-PWR-01117",
      manufacturer: "AMS",
      category: "LDO Regulator",
      lifecycle: "NRND",
      stock: 1200,
      unitPriceUsd: 0.09,
      packageTokens: ["SOT223", "SOT-223"],
      expectedValueTokens: ["AMS1117", "3.3V", "3V3"],
      preferred: false,
      link: "https://flow.boooom.cn/avl/ERP-PWR-01117",
    },
    "LM358DR": {
      erpCode: "ERP-ANA-00358",
      manufacturer: "Texas Instruments",
      category: "Op-Amp",
      lifecycle: "Active",
      stock: 28000,
      unitPriceUsd: 0.11,
      packageTokens: ["SOIC8", "SOIC-8", "SOP8", "SOP-8"],
      expectedValueTokens: ["LM358"],
      preferred: true,
      link: "https://www.ti.com/product/LM358",
    },
    "MAX232ECSE+": {
      erpCode: "ERP-IF-00232",
      manufacturer: "Analog Devices",
      category: "RS-232 Transceiver",
      lifecycle: "Obsolete",
      stock: 0,
      unitPriceUsd: 1.95,
      packageTokens: ["SOIC16", "SOIC-16", "SOP16"],
      expectedValueTokens: ["MAX232"],
      preferred: false,
      link: "https://flow.boooom.cn/avl/ERP-IF-00232",
    },
    "USBLC6-2SC6": {
      erpCode: "ERP-ESD-00006",
      manufacturer: "STMicroelectronics",
      category: "ESD Protection",
      lifecycle: "Active",
      stock: 34200,
      unitPriceUsd: 0.14,
      packageTokens: ["SOT23-6", "SOT-23-6", "SC70-6"],
      expectedValueTokens: ["USBLC6", "ESD"],
      preferred: true,
      link: "https://www.st.com/en/protection-devices/usblc6-2.html",
    },
    "RC0402FR-0710KL": {
      erpCode: "ERP-RES-0402-10K",
      manufacturer: "Yageo",
      category: "Resistor",
      lifecycle: "Active",
      stock: 420000,
      unitPriceUsd: 0.002,
      packageTokens: ["0402"],
      expectedValueTokens: ["10K", "10.0K", "10000"],
      preferred: true,
      link: "https://flow.boooom.cn/avl/ERP-RES-0402-10K",
    },
    "RC0603FR-07100RL": {
      erpCode: "ERP-RES-0603-100R",
      manufacturer: "Yageo",
      category: "Resistor",
      lifecycle: "Active",
      stock: 310000,
      unitPriceUsd: 0.003,
      packageTokens: ["0603"],
      expectedValueTokens: ["100R", "100", "100OHM"],
      preferred: true,
      link: "https://flow.boooom.cn/avl/ERP-RES-0603-100R",
    },
    "CL05B104KO5NNNC": {
      erpCode: "ERP-CAP-0402-100N",
      manufacturer: "Samsung Electro-Mechanics",
      category: "MLCC Capacitor",
      lifecycle: "Active",
      stock: 680000,
      unitPriceUsd: 0.004,
      packageTokens: ["0402"],
      expectedValueTokens: ["100NF", "0.1UF", "100N", "104"],
      preferred: true,
      link: "https://flow.boooom.cn/avl/ERP-CAP-0402-100N",
    },
    "GRM188R61C106MA73D": {
      erpCode: "ERP-CAP-0603-10U",
      manufacturer: "Murata",
      category: "MLCC Capacitor",
      lifecycle: "Active",
      stock: 195000,
      unitPriceUsd: 0.018,
      packageTokens: ["0603"],
      expectedValueTokens: ["10UF", "10U", "106"],
      preferred: true,
      link: "https://flow.boooom.cn/avl/ERP-CAP-0603-10U",
    },
  };

  const PLACEHOLDER_MPNS = {
    "": true,
    "TBD": true,
    "TBA": true,
    "N/A": true,
    "NA": true,
    "NONE": true,
    "UNKNOWN": true,
    "-": true,
  };

  const IMPERIAL_SIZES = ["0201", "0402", "0603", "0805", "1206", "1210", "2512"];

  function normUpper(val) {
    return String(val === null || val === undefined ? "" : val).trim().toUpperCase();
  }

  function compactToken(val) {
    return normUpper(val).replace(/[^A-Z0-9.+]/g, "");
  }

  function lookupCatalog(mpnRaw) {
    const key = normUpper(mpnRaw);
    if (!key) return null;
    if (OFFLINE_CATALOG[key]) {
      return { mpn: key, entry: OFFLINE_CATALOG[key] };
    }
    const keys = Object.keys(OFFLINE_CATALOG);
    const compactQuery = compactToken(key);
    for (let i = 0; i < keys.length; i += 1) {
      if (compactToken(keys[i]) === compactQuery) {
        return { mpn: keys[i], entry: OFFLINE_CATALOG[keys[i]] };
      }
    }
    return null;
  }

  function extractSizeCode(text) {
    const s = normUpper(text);
    for (let i = 0; i < IMPERIAL_SIZES.length; i += 1) {
      if (s.indexOf(IMPERIAL_SIZES[i]) >= 0) {
        return IMPERIAL_SIZES[i];
      }
    }
    return null;
  }

  function footprintMatchesCatalog(footprint, entry) {
    const fp = compactToken(footprint);
    if (!fp || !entry || !Array.isArray(entry.packageTokens) || entry.packageTokens.length === 0) {
      return true;
    }
    for (let i = 0; i < entry.packageTokens.length; i += 1) {
      if (fp.indexOf(compactToken(entry.packageTokens[i])) >= 0) {
        return true;
      }
    }
    return false;
  }

  function valueMatchesCatalog(value, entry) {
    const v = compactToken(value);
    if (!v || !entry || !Array.isArray(entry.expectedValueTokens) || entry.expectedValueTokens.length === 0) {
      return true;
    }
    for (let i = 0; i < entry.expectedValueTokens.length; i += 1) {
      const tok = compactToken(entry.expectedValueTokens[i]);
      if (v === tok || v.indexOf(tok) >= 0) {
        return true;
      }
    }
    return false;
  }

  function detectPassiveHeuristicMismatch(mpn, footprint, value) {
    const fpSize = extractSizeCode(footprint);
    const mpnSize = extractSizeCode(mpn);
    if (fpSize && mpnSize && fpSize !== mpnSize) {
      return (
        "MPN implies " +
        mpnSize +
        " package but schematic footprint specifies " +
        fpSize +
        " (" +
        footprint +
        ")."
      );
    }

    const valUpper = normUpper(value).replace(/\s+/g, "");
    if (fpSize === "0201" || fpSize === "0402") {
      const capMatch = /^(\d+(?:\.\d+)?)UF/.exec(valUpper);
      if (capMatch && Number(capMatch[1]) >= 47) {
        return (
          "Suspicious capacitance value '" +
          value +
          "' assigned to compact " +
          fpSize +
          " footprint '" +
          footprint +
          "'."
        );
      }
      const pwrMatch = /(\d+(?:\.\d+)?)W\b/.exec(normUpper(value));
      if (pwrMatch && Number(pwrMatch[1]) >= 0.5) {
        return (
          "High power rating '" +
          value +
          "' conflicts with small " +
          fpSize +
          " footprint '" +
          footprint +
          "'."
        );
      }
    }
    return null;
  }

  function lifecycleBadge(lifecycle) {
    if (lifecycle === "Active") return "success";
    if (lifecycle === "NRND") return "warning";
    if (lifecycle === "Obsolete") return "destructive";
    return "secondary";
  }

  function extractMinimalPart(source) {
    const src = source && typeof source === "object" ? source : {};
    const nested = src.part && typeof src.part === "object" ? src.part : src;
    return {
      objectKey: String(nested.objectKey || (nested.refdes ? "part/" + nested.refdes : "part/unknown")),
      refdes: String(nested.refdes || "").trim(),
      mpn: String(nested.mpn || nested.MPN || nested.manufacturerPartNumber || "").trim(),
      footprint: String(nested.footprint || nested.pcbFootprint || "").trim(),
      value: String(nested.value || "").trim(),
      dnp: nested.dnp === true || normUpper(nested.value) === "DNP",
    };
  }

  function evaluateHoverCard(part) {
    const mpnNorm = normUpper(part.mpn);
    if (!mpnNorm || PLACEHOLDER_MPNS[mpnNorm]) {
      const items = [
        {
          label: "ERP Status",
          value: "Missing MPN (cannot query AVL)",
          badge: "warning",
          link: null,
        },
      ];
      const heuristic = detectPassiveHeuristicMismatch(part.mpn, part.footprint, part.value);
      if (heuristic) {
        items.push({
          label: "Footprint Check",
          value: heuristic,
          badge: "destructive",
          link: null,
        });
      }
      return { items: items };
    }

    const found = lookupCatalog(part.mpn);
    if (!found) {
      const items = [
        {
          label: "ERP Status",
          value: "Unlisted in Local AVL",
          badge: "secondary",
          link: null,
        },
        {
          label: "Query MPN",
          value: part.mpn,
          badge: null,
          link: null,
        },
      ];
      const heuristic = detectPassiveHeuristicMismatch(part.mpn, part.footprint, part.value);
      if (heuristic) {
        items.push({
          label: "Footprint Check",
          value: heuristic,
          badge: "warning",
          link: null,
        });
      }
      return { items: items };
    }

    const entry = found.entry;
    const fpOk = footprintMatchesCatalog(part.footprint, entry);
    const valOk = valueMatchesCatalog(part.value, entry);

    const items = [
      {
        label: "ERP Code",
        value: entry.erpCode + " (" + entry.manufacturer + ")",
        badge: entry.preferred ? "default" : "secondary",
        link: entry.link,
      },
      {
        label: "Lifecycle",
        value: entry.lifecycle,
        badge: lifecycleBadge(entry.lifecycle),
        link: null,
      },
      {
        label: "Stock / Unit Price",
        value: String(entry.stock) + " pcs | $" + entry.unitPriceUsd.toFixed(entry.unitPriceUsd < 0.05 ? 3 : 2),
        badge: entry.stock > 0 ? "success" : "destructive",
        link: null,
      },
    ];

    if (!fpOk || !valOk) {
      const mismatchReasons = [];
      if (!fpOk) {
        mismatchReasons.push(
          "Footprint '" + part.footprint + "' != expected [" + entry.packageTokens.join("/") + "]"
        );
      }
      if (!valOk) {
        mismatchReasons.push(
          "Value '" + part.value + "' != expected [" + entry.expectedValueTokens.join("/") + "]"
        );
      }
      items.push({
        label: "Spec Verification",
        value: mismatchReasons.join("; "),
        badge: "destructive",
        link: null,
      });
    } else {
      items.push({
        label: "Spec Verification",
        value: "Footprint & value match AVL",
        badge: "success",
        link: null,
      });
    }

    return { items: items };
  }

  function collectPartsList(ctx) {
    const payload = ctx.payload && typeof ctx.payload === "object" ? ctx.payload : {};
    const ir = ctx.ir && typeof ctx.ir === "object" ? ctx.ir : {};
    if (Array.isArray(payload.parts)) return payload.parts;
    if (Array.isArray(payload.components)) return payload.components;
    if (Array.isArray(ir.parts)) return ir.parts;
    if (Array.isArray(ir.components)) return ir.components;
    if (payload.mpn !== undefined || payload.footprint !== undefined || payload.value !== undefined) {
      return [payload];
    }
    return [];
  }

  function evaluateDesignQa(rawParts, includeUnknownInfo) {
    const findings = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = extractMinimalPart(rawParts[i]);
      const mpnNorm = normUpper(part.mpn);
      const labelPrefix = part.refdes ? part.refdes + ": " : "";

      if (part.dnp) {
        continue;
      }

      if (!mpnNorm || PLACEHOLDER_MPNS[mpnNorm]) {
        findings.push({
          ruleId: "ERP_MISSING_MPN",
          severity: "error",
          objectKey: part.objectKey,
          message:
            labelPrefix +
            "Missing or placeholder MPN ('" +
            (part.mpn || "<empty>") +
            "'); assign an approved manufacturer part number.",
        });
      }

      const found = mpnNorm && !PLACEHOLDER_MPNS[mpnNorm] ? lookupCatalog(part.mpn) : null;
      if (found) {
        const entry = found.entry;
        if (entry.lifecycle === "Obsolete") {
          findings.push({
            ruleId: "ERP_PART_OBSOLETE",
            severity: "error",
            objectKey: part.objectKey,
            message:
              labelPrefix +
              "MPN '" +
              found.mpn +
              "' (" +
              entry.erpCode +
              ") is marked Obsolete with zero warehouse stock.",
          });
        } else if (entry.lifecycle === "NRND") {
          findings.push({
            ruleId: "ERP_PART_NRND",
            severity: "warning",
            objectKey: part.objectKey,
            message:
              labelPrefix +
              "MPN '" +
              found.mpn +
              "' (" +
              entry.erpCode +
              ") is Not Recommended for New Designs (NRND).",
          });
        }

        if (!footprintMatchesCatalog(part.footprint, entry)) {
          findings.push({
            ruleId: "ERP_FOOTPRINT_MISMATCH",
            severity: "error",
            objectKey: part.objectKey,
            message:
              labelPrefix +
              "Footprint '" +
              part.footprint +
              "' does not match catalog package [" +
              entry.packageTokens.join(", ") +
              "] for MPN '" +
              found.mpn +
              "'.",
          });
        }

        if (!valueMatchesCatalog(part.value, entry)) {
          findings.push({
            ruleId: "ERP_VALUE_MISMATCH",
            severity: "warning",
            objectKey: part.objectKey,
            message:
              labelPrefix +
              "Schematic value '" +
              part.value +
              "' conflicts with catalog nominal value [" +
              entry.expectedValueTokens.join(", ") +
              "] for MPN '" +
              found.mpn +
              "'.",
          });
        }
      } else {
        const heuristic = detectPassiveHeuristicMismatch(part.mpn, part.footprint, part.value);
        if (heuristic) {
          findings.push({
            ruleId: "ERP_FOOTPRINT_VALUE_MISMATCH",
            severity: "warning",
            objectKey: part.objectKey,
            message: labelPrefix + heuristic,
          });
        }
        if (includeUnknownInfo && mpnNorm && !PLACEHOLDER_MPNS[mpnNorm]) {
          findings.push({
            ruleId: "ERP_UNKNOWN_MPN",
            severity: "info",
            objectKey: part.objectKey,
            message:
              labelPrefix +
              "MPN '" +
              part.mpn +
              "' was not found in the local offline ERP catalog.",
          });
        }
      }
    }
    return { findings: findings };
  }

  function hook(ctx) {
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    const eventName = String(safeCtx.hookEvent || "").trim();
    const cmdId = String(safeCtx.commandId || "").trim();

    if (eventName === "enrich:capture.hoverCard" || cmdId === "boomflow_erp_part_enricher_hover") {
      const part = extractMinimalPart(safeCtx.payload || safeCtx.args || {});
      return evaluateHoverCard(part);
    }

    if (eventName === "check:design_qa" || cmdId === "boomflow_erp_part_enricher_qa") {
      const parts = collectPartsList(safeCtx);
      return evaluateDesignQa(parts, true);
    }

    return {
      items: [],
      findings: [],
    };
  }

  function plan(ctx) {
    const safeCtx = ctx && typeof ctx === "object" ? ctx : {};
    const args = safeCtx.args && typeof safeCtx.args === "object" ? safeCtx.args : {};
    const mpnQuery = String(args.mpnQuery || "").trim();
    const mpnFilter = normUpper(args.mpnFilter || "");
    const onlyIssues = args.onlyIssues === true;
    const includeUnmatched = args.includeUnmatched !== false;
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(2000, Math.floor(limitRaw)) : 200;

    let rawParts = collectPartsList(safeCtx);
    if (mpnQuery) {
      rawParts = [
        {
          objectKey: "query/" + mpnQuery,
          refdes: "QUERY",
          mpn: mpnQuery,
          footprint: String(args.footprintQuery || ""),
          value: String(args.valueQuery || ""),
        },
      ];
    }

    const qaRes = evaluateDesignQa(rawParts, includeUnmatched);
    const findingsByObj = Object.create(null);
    for (let i = 0; i < qaRes.findings.length; i += 1) {
      const f = qaRes.findings[i];
      if (!findingsByObj[f.objectKey]) findingsByObj[f.objectKey] = [];
      findingsByObj[f.objectKey].push(f.ruleId);
    }

    const rows = [];
    let matchedInCatalog = 0;
    let missingMpnCount = 0;
    let issuePartCount = 0;

    for (let i = 0; i < rawParts.length; i += 1) {
      const part = extractMinimalPart(rawParts[i]);
      if (mpnFilter && normUpper(part.mpn).indexOf(mpnFilter) < 0 && normUpper(part.refdes).indexOf(mpnFilter) < 0) {
        continue;
      }

      const found = lookupCatalog(part.mpn);
      const partIssues = findingsByObj[part.objectKey] || [];
      const hasIssue = partIssues.length > 0;
      if (found) matchedInCatalog += 1;
      if (!normUpper(part.mpn) || PLACEHOLDER_MPNS[normUpper(part.mpn)]) missingMpnCount += 1;
      if (hasIssue) issuePartCount += 1;

      if (onlyIssues && !hasIssue) continue;
      if (!includeUnmatched && !found && !hasIssue) continue;

      rows.push({
        objectKey: part.objectKey,
        refdes: part.refdes,
        mpn: part.mpn || "<missing>",
        value: part.value,
        footprint: part.footprint,
        erpCode: found ? found.entry.erpCode : "-",
        lifecycle: found ? found.entry.lifecycle : "Unlisted",
        stock: found ? found.entry.stock : null,
        issues: partIssues.join(", "),
      });
    }

    const warnings = [];
    for (let i = 0; i < qaRes.findings.length; i += 1) {
      const f = qaRes.findings[i];
      if (f.severity === "error" || f.severity === "warning") {
        warnings.push("[" + f.ruleId + "] " + f.message);
      }
    }

    return {
      operations: [],
      report: {
        summary: {
          catalogSize: Object.keys(OFFLINE_CATALOG).length,
          scannedParts: rawParts.length,
          matchedInCatalog: matchedInCatalog,
          missingMpnCount: missingMpnCount,
          partsWithIssues: issuePartCount,
          totalFindings: qaRes.findings.length,
        },
        rows: rows.slice(0, limit),
        warnings: warnings,
      },
    };
  }

  if (typeof globalThis !== "undefined") {
    globalThis.plan = plan;
    globalThis.hook = hook;
  }
  if (typeof module !== "undefined" && module && typeof module.exports === "object") {
    module.exports = { plan: plan, hook: hook };
  }
})();
