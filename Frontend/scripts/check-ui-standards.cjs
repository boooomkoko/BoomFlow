#!/usr/bin/env node
/**
 * BoomFlow Pure shadcn/ui 6-Theme Automated Checker (TypeScript TSX AST)
 *
 * Enforces BoomFlow's 6-theme shadcn UI invariants across all views, components,
 * SearchCombobox, and global CSS:
 *  1. no-css-cn-override              : Global CSS must never patch `.cn-*` internals.
 *  2. no-duplicate-view-outer-padding : Non-home tool views must not add outer p-* (AppContent already provides p-3).
 *  3. home-view-gutter-parity         : HomeView must keep p-3 / px-3 aligned with AppHeader, AppFooter & AppContent.
 *  4. no-overflow-hidden-card-ancestor: Ancestors of <Card> (or Card-rooted panes) must not clip ring-1 via overflow-hidden without padding.
 *  5. no-border-color-on-card         : <Card> uses ring-1, not border; border-primary is a no-op.
 *  6. no-native-overflow-x-auto       : Disallow native overflow-x-auto (use flex-wrap or <ScrollArea orientation="horizontal">).
 *  7. no-hardcoded-scrollarea-radius  : Bordered <ScrollArea> must use SHADCN_*_RADIUS instead of rounded-md/lg/xl.
 *  8. no-scrollarea-root-max-h        : <ScrollArea> must place max-h-* on viewportClassName, never on root className.
 *  9. no-dialog-custom-padding        : <DialogContent> keeps native 6-theme padding (forbids p-4/p-5/p-6 overrides).
 * 10. no-card-content-custom-padding  : <CardContent> keeps native 6-theme padding (use <Card size="sm"> instead of p-3/p-4).
 * 11. no-hardcoded-control-height     : Native shadcn controls (Button, SelectTrigger, Input, TabsList, ToggleGroup*) must use native size tiers, not hardcoded h-5..h-10 / size-5..size-9.
 * 12. no-mixed-row-control-heights    : Horizontal toolbars must keep sibling controls on the same native height tier.
 * 13. no-hover-layout-shift           : In-flow elements must not toggle hidden <-> flex/block on hover/group-hover.
 *
 * Add `// ui-check-ignore` on the same or preceding line only for deliberate, documented exceptions.
 */

const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const FRONTEND_ROOT = path.resolve(__dirname, "..");
const BOOMFLOW_ROOT = path.join(FRONTEND_ROOT, "src", "features", "boomflow");
const INDEX_CSS_PATH = path.join(FRONTEND_ROOT, "src", "index.css");
const SCAN_DIRS = [
  path.join(BOOMFLOW_ROOT, "layout"),
  path.join(BOOMFLOW_ROOT, "views"),
  path.join(BOOMFLOW_ROOT, "components"),
];
const EXTRA_TSX_FILES = [
  path.join(FRONTEND_ROOT, "src", "components", "ui", "search-combobox.tsx"),
];

const CARD_ROOTED_COMPONENTS = new Set(["Card", "QaRuleTree", "QaIssueTable"]);
const PORTAL_TAGS = new Set([
  "PopoverContent",
  "DropdownMenuContent",
  "DialogContent",
  "AlertDialogContent",
  "HoverCardContent",
  "SelectContent",
]);
const ROW_CONTROLS = new Set([
  "Button",
  "SelectTrigger",
  "Input",
  "InputGroup",
  "SearchCombobox",
  "ToggleGroup",
]);
const HEIGHT_PROTECTED_CONTROLS = new Set([
  "Button",
  "SelectTrigger",
  "Input",
  "TabsList",
  "ToggleGroup",
  "ToggleGroupItem",
]);

function walkTsx(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsx(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function isIgnored(lines, lineNum) {
  const cur = lines[lineNum - 1] || "";
  const prev = lines[lineNum - 2] || "";
  return cur.includes("ui-check-ignore") || prev.includes("ui-check-ignore");
}

function getAttrNode(openingEl, attrName) {
  for (const prop of openingEl.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText() === attrName) {
      return prop;
    }
  }
  return null;
}

function getAttrText(openingEl, attrName, sf) {
  const attr = getAttrNode(openingEl, attrName);
  if (!attr || !attr.initializer) return "";
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    return attr.initializer.expression.getText(sf).replace(/\s+/g, " ").trim();
  }
  return "";
}

/**
 * Extracts all static string tokens from a className attribute (both plain strings and cn(...) arguments).
 */
function extractStaticClassStrings(openingEl, sf) {
  const attr = getAttrNode(openingEl, "className");
  if (!attr || !attr.initializer) return [];
  const out = [];
  function collect(node) {
    if (!node) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push(node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      out.push(node.head.text);
      for (const span of node.templateSpans) {
        collect(span.expression);
        out.push(span.literal.text);
      }
      return;
    }
    ts.forEachChild(node, collect);
  }
  if (ts.isStringLiteral(attr.initializer)) {
    out.push(attr.initializer.text);
  } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    collect(attr.initializer.expression);
  }
  return out;
}

function getClassTokens(openingEl, sf) {
  return extractStaticClassStrings(openingEl, sf)
    .join(" ")
    .split(/\s+/)
    .filter(Boolean);
}

function hasPaddingBothAxes(tokens) {
  if (tokens.some((t) => /^(?:[a-z0-9_-]+:)?p-0$/.test(t))) return false;
  const px = tokens.some((t) => /^(?:[a-z0-9_-]+:)?p(?:x|[lr])?-(?:px|[1-9]|0\.5|\[)/.test(t));
  const py = tokens.some((t) => /^(?:[a-z0-9_-]+:)?p(?:y|[tb])?-(?:px|[1-9]|0\.5|\[)/.test(t));
  return px && py;
}

function mapButtonSizeToTier(sz) {
  if (sz === "xs" || sz === "icon-xs") return "xs";
  if (sz === "sm" || sz === "icon-sm") return "sm";
  if (sz === "lg" || sz === "icon-lg") return "lg";
  return "default";
}

function parseSizePropTier(openingEl, sf) {
  const attr = getAttrNode(openingEl, "size");
  if (!attr || !attr.initializer) return "default";
  if (ts.isStringLiteral(attr.initializer)) {
    return mapButtonSizeToTier(attr.initializer.text);
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (ts.isStringLiteral(expr)) return mapButtonSizeToTier(expr.text);
    if (
      ts.isConditionalExpression(expr) &&
      ts.isStringLiteral(expr.whenTrue) &&
      ts.isStringLiteral(expr.whenFalse)
    ) {
      const t1 = mapButtonSizeToTier(expr.whenTrue.text);
      const t2 = mapButtonSizeToTier(expr.whenFalse.text);
      return t1 === t2 ? t1 : `${t1}|${t2}`;
    }
    // Fallback for dynamic size variables: skip false-positive tier mismatch
    return null;
  }
  return "default";
}

function findHardcodedControlHeight(tag, tokens) {
  for (const tok of tokens) {
    // Allow responsive or state-prefixed overrides only if not bare sizing patches? No — flag bare and responsive h-5..h-10 / size-5..size-9
    const bare = tok.replace(/^(?:sm:|md:|lg:|xl:|2xl:)/, "");
    if (/^h-(?:5|5\.5|6|6\.5|7|8|9|10)$/.test(bare)) {
      return tok;
    }
    if (tag === "Button" && /^size-(?:5|5\.5|6|6\.5|7|8|9|10)$/.test(bare)) {
      return tok;
    }
  }
  return null;
}

function classifyControl(tag, openingEl, tokens, sf) {
  if (tag === "Input" || tag === "InputGroup" || tag === "SearchCombobox") {
    const hm = findHardcodedControlHeight(tag, tokens);
    if (hm) return { kind: "explicit", val: hm };
    return { kind: "tier", val: "default" };
  }
  if (tag === "Button") {
    if (tokens.includes("h-auto")) return null;
    const hm = findHardcodedControlHeight(tag, tokens);
    if (hm) return { kind: "explicit", val: hm };
    const tier = parseSizePropTier(openingEl, sf);
    return tier ? { kind: "tier", val: tier } : null;
  }
  if (tag === "SelectTrigger") {
    const hm = findHardcodedControlHeight(tag, tokens);
    if (hm) return { kind: "explicit", val: hm };
    const sizeText = getAttrText(openingEl, "size", sf);
    return { kind: "tier", val: sizeText || "default" };
  }
  if (tag === "ToggleGroup") {
    const sizeText = getAttrText(openingEl, "size", sf);
    return { kind: "tier", val: sizeText || "default" };
  }
  return null;
}

const violations = [];
function report(rule, relPath, line, message) {
  violations.push({ rule, relPath, line, message });
}

// Rule 1: no-css-cn-override in Frontend/src/index.css
if (fs.existsSync(INDEX_CSS_PATH)) {
  const cssRel = path.relative(FRONTEND_ROOT, INDEX_CSS_PATH).replace(/\\/g, "/");
  const cssLines = fs.readFileSync(INDEX_CSS_PATH, "utf8").split(/\r?\n/);
  cssLines.forEach((line, idx) => {
    if (isIgnored(cssLines, idx + 1)) return;
    if (/\.cn-(?:button|card|select|input|tabs|dialog|toggle|badge|checkbox|switch)\b/.test(line)) {
      report(
        "no-css-cn-override",
        cssRel,
        idx + 1,
        `Do not patch shadcn \`.cn-*\` internals in index.css (${line.trim()}). Compose native shadcn primitives instead.`
      );
    }
  });
}

const files = [
  ...SCAN_DIRS.flatMap((d) => walkTsx(d)),
  ...EXTRA_TSX_FILES.filter((f) => fs.existsSync(f)),
].sort();

for (const file of files) {
  const relPath = path.relative(FRONTEND_ROOT, file).replace(/\\/g, "/");
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  // Rule 3: home-view-gutter-parity
  if (relPath.endsWith("/views/home-view.tsx")) {
    lines.forEach((line, idx) => {
      if (isIgnored(lines, idx + 1)) return;
      if (/\b(?:p-3\s+sm:p-4|px-3\s+sm:px-4)\b/.test(line)) {
        report(
          "home-view-gutter-parity",
          relPath,
          idx + 1,
          "HomeView gutter must stay `p-3` / `px-3` to align with AppHeader, AppFooter & AppContent."
        );
      }
    });
  }

  // Rule 6: no-native-overflow-x-auto & Rule 13: no-hover-layout-shift
  lines.forEach((line, idx) => {
    if (isIgnored(lines, idx + 1)) return;
    if (/\boverflow-x-auto\b/.test(line)) {
      report(
        "no-native-overflow-x-auto",
        relPath,
        idx + 1,
        "Avoid native `overflow-x-auto` (spawns Windows OS scrollbar); use `flex-wrap` or `<ScrollArea orientation=\"horizontal\">`."
      );
    }
    if (
      /\bhidden\b/.test(line) &&
      /\b(?:group-)?hover:(?:inline-flex|flex|block|inline-block|grid)\b/.test(line) &&
      !/\b(?:absolute|fixed)\b/.test(line)
    ) {
      report(
        "no-hover-layout-shift",
        relPath,
        idx + 1,
        "In-flow element toggles `hidden` on hover, causing layout jitter. Keep in-flow with `opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto`."
      );
    }
  });

  // Rule 2: no-duplicate-view-outer-padding on non-home *view.tsx root returns
  if (
    relPath.includes("/views/") &&
    relPath.endsWith("view.tsx") &&
    !relPath.endsWith("/home-view.tsx") &&
    !relPath.endsWith("/app-content.tsx")
  ) {
    for (let i = 0; i < lines.length; i += 1) {
      if (/^  return \(\s*$/.test(lines[i])) {
        const snippet = lines.slice(i + 1, i + 5).join(" ");
        const firstTag = snippet.match(/^\s*<(div|Card)\b([^>]*)>/);
        if (firstTag && !isIgnored(lines, i + 2)) {
          const m = firstTag[2].match(/className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([\s\S]*?)\})/);
          const cls = m ? (m[1] || m[2] || m[3] || "") : "";
          if (/(?:^|\s|["'`])(?:sm:|md:|lg:)?p[xytrbl]?-(?:[1-9]|2\.5|3\.5)\b/.test(cls)) {
            report(
              "no-duplicate-view-outer-padding",
              relPath,
              i + 2,
              `Root <${firstTag[1]}> adds outer padding (${cls.trim()}); AppContent already applies \`p-3\`.`
            );
          }
        }
      }
    }
  }

  let nextCondId = 1;

  function canCoexist(a, b) {
    for (const ba of a.branches) {
      for (const bb of b.branches) {
        if (ba.condId === bb.condId && ba.arm !== bb.arm) return false;
      }
    }
    return true;
  }

  // Real TypeScript JSX AST walk
  function checkElement(openingEl, ancestors, branches) {
    const tag = openingEl.tagName.getText(sf);
    const line = lineOf(openingEl);
    if (isIgnored(lines, line)) return;

    const tokens = getClassTokens(openingEl, sf);
    const rawClassText = getAttrText(openingEl, "className", sf);

    // Rule 5: no-border-color-on-card
    if (tag === "Card") {
      if (tokens.some((t) => /^(?:hover:)?border-primary(?:\/|$)/.test(t))) {
        report(
          "no-border-color-on-card",
          relPath,
          line,
          "<Card> renders its outline with `ring-1`, not `border`. Use `ring-primary` / `hover:ring-primary/50` instead."
        );
      }
    }

    // Rule 7 & 8: ScrollArea checks
    if (tag === "ScrollArea") {
      if (
        tokens.includes("border") &&
        tokens.some((t) => /^rounded-(?:sm|md|lg|xl|2xl)$/.test(t)) &&
        !rawClassText.includes("SHADCN_")
      ) {
        report(
          "no-hardcoded-scrollarea-radius",
          relPath,
          line,
          "Bordered <ScrollArea> uses hardcoded `rounded-*`; use `SHADCN_PANEL_RADIUS` or `SHADCN_ITEM_RADIUS`."
        );
      }
      const badMaxH = tokens.find((t) => /^max-h-/.test(t));
      if (badMaxH) {
        report(
          "no-scrollarea-root-max-h",
          relPath,
          line,
          `<ScrollArea> sets \`${badMaxH}\` on root className instead of \`viewportClassName\`, breaking Radix viewport scrolling.`
        );
      }
    }

    // Rule 9: no-dialog-custom-padding
    if (tag === "DialogContent") {
      const badPad = tokens.find((t) => /^(?:sm:|md:|lg:)?p-(?:[1-9]|0\.5|2\.5|3\.5)$/.test(t));
      if (badPad) {
        report(
          "no-dialog-custom-padding",
          relPath,
          line,
          `<DialogContent> overrides native 6-theme dialog padding with \`${badPad}\`. Remove it (or use intentional full-bleed \`p-0\` with structured header/ScrollArea/footer).`
        );
      }
    }

    // Rule 10: no-card-content-custom-padding
    if (tag === "CardContent") {
      const badPad = tokens.find((t) => /^(?:sm:|md:|lg:)?p-(?:[1-9]|0\.5|2\.5|3\.5)$/.test(t));
      if (badPad) {
        report(
          "no-card-content-custom-padding",
          relPath,
          line,
          `<CardContent> overrides native 6-theme padding with \`${badPad}\`. Use \`<Card size="sm">\` with default \`<CardContent>\` instead.`
        );
      }
    }

    // Rule 11: no-hardcoded-control-height
    if (HEIGHT_PROTECTED_CONTROLS.has(tag)) {
      const inInputGroup = ancestors.some((a) => a.name === "InputGroup");
      if (!inInputGroup) {
        const badH = findHardcodedControlHeight(tag, tokens);
        if (badH) {
          report(
            "no-hardcoded-control-height",
            relPath,
            line,
            `<${tag}> hardcodes \`${badH}\`, overriding native 6-theme shadcn height tiers. Use native \`size\` props (\`default\`/\`icon\`, \`sm\`/\`icon-sm\`, \`xs\`/\`icon-xs\`) instead.`
          );
        }
      }
    }

    // Rule 4: no-overflow-hidden-card-ancestor
    if (CARD_ROOTED_COMPONENTS.has(tag)) {
      let paddedBetween = false;
      for (let k = ancestors.length - 1; k >= 0; k -= 1) {
        const anc = ancestors[k];
        if (PORTAL_TAGS.has(anc.name)) break;
        if (anc.hasOverflowHidden) {
          if (!paddedBetween) {
            report(
              "no-overflow-hidden-card-ancestor",
              relPath,
              line,
              `<${tag}> (outer ring-1) is clipped by ancestor <${anc.name}> at L${anc.line} with \`overflow-hidden\` and no inner padding.`
            );
          }
          break;
        }
        if (anc.hasBothPad) paddedBetween = true;
      }
    }

    // Attach control to nearest horizontal flex row
    if (ROW_CONTROLS.has(tag)) {
      const inInputGroup = ancestors.some((a) => a.name === "InputGroup");
      if (!inInputGroup) {
        const info = classifyControl(tag, openingEl, tokens, sf);
        if (info) {
          for (let k = ancestors.length - 1; k >= 0; k -= 1) {
            const anc = ancestors[k];
            if (PORTAL_TAGS.has(anc.name) || anc.isFlexCol) break;
            if (anc.isHRow) {
              anc.controls.push({ line, tag, info, branches });
              break;
            }
          }
        }
      }
    }
  }

  function validateClosedRow(frame, ancestors) {
    if (frame.isHRow && frame.controls.length >= 2 && !isIgnored(lines, frame.line)) {
      const ctrs = frame.controls;
      let xsConflict = null;
      let tierConflict = null;
      let explicitConflict = null;

      for (let i = 0; i < ctrs.length; i += 1) {
        for (let j = i + 1; j < ctrs.length; j += 1) {
          const a = ctrs[i];
          const b = ctrs[j];
          if (!canCoexist(a, b)) continue;
          const pair = [a, b];
          const tiers = new Set(pair.filter((c) => c.info.kind === "tier").map((c) => c.info.val));
          const explicits = new Set(pair.filter((c) => c.info.kind === "explicit").map((c) => c.info.val));
          const hasXs = tiers.has("xs");
          const hasNonXsTier = [...tiers].some((t) => t !== "xs");
          const hasNonXsExplicit = [...explicits].some((h) => h !== "h-6" && h !== "h-5");

          if (!xsConflict && hasXs && (hasNonXsTier || hasNonXsExplicit)) {
            xsConflict = pair;
          } else if (!tierConflict && tiers.has("default") && tiers.has("sm")) {
            tierConflict = pair;
          } else if (!explicitConflict && explicits.size > 1) {
            explicitConflict = pair;
          }
        }
      }

      if (xsConflict) {
        const desc = xsConflict.map((c) => `L${c.line}:${c.tag}(${c.info.val})`).join(" vs ");
        report(
          "no-mixed-row-control-heights",
          relPath,
          frame.line,
          `Horizontal row mixes \`xs\` controls with taller controls: ${desc}. Unify on native shadcn \`default\` tier (when Input/InputGroup/SearchCombobox is present) or \`sm\` tier.`
        );
      } else if (tierConflict) {
        const desc = tierConflict.map((c) => `L${c.line}:${c.tag}(${c.info.val})`).join(" vs ");
        report(
          "no-mixed-row-control-heights",
          relPath,
          frame.line,
          `Horizontal row mixes \`default\` and \`sm\` height tiers: ${desc}. Keep all sibling controls on the same native tier.`
        );
      } else if (explicitConflict) {
        const desc = explicitConflict.map((c) => `L${c.line}:${c.tag}(${c.info.val})`).join(" vs ");
        report(
          "no-mixed-row-control-heights",
          relPath,
          frame.line,
          `Horizontal row mixes incompatible explicit heights: ${desc}.`
        );
      }
    }

    // Bubble controls up to an enclosing horizontal toolbar row
    if (frame.isHRow && frame.controls.length > 0) {
      for (let p = ancestors.length - 1; p >= 0; p -= 1) {
        const anc = ancestors[p];
        if (PORTAL_TAGS.has(anc.name) || anc.isFlexCol) break;
        if (anc.isHRow) {
          anc.controls.push(...frame.controls);
          break;
        }
      }
    }
  }

  function visit(node, ancestors, branches) {
    if (ts.isConditionalExpression(node)) {
      const condId = nextCondId++;
      visit(node.condition, ancestors, branches);
      visit(node.whenTrue, ancestors, [...branches, { condId, arm: 0 }]);
      visit(node.whenFalse, ancestors, [...branches, { condId, arm: 1 }]);
      return;
    }

    if (ts.isJsxSelfClosingElement(node)) {
      checkElement(node, ancestors, branches);
      // Still traverse attribute expressions (e.g. render props returning JSX)
      ts.forEachChild(node.attributes, (c) => visit(c, ancestors, branches));
      return;
    }

    if (ts.isJsxElement(node)) {
      const opening = node.openingElement;
      checkElement(opening, ancestors, branches);
      ts.forEachChild(opening.attributes, (c) => visit(c, ancestors, branches));

      const tag = opening.tagName.getText(sf);
      const tokens = getClassTokens(opening, sf);
      const isFlexCol = tokens.includes("flex-col");
      const isHRow =
        tag === "div" &&
        (tokens.includes("flex") || tokens.includes("inline-flex")) &&
        !isFlexCol &&
        (tokens.includes("items-center") ||
          tokens.includes("items-end") ||
          tokens.some((t) => t.startsWith("gap-")));
      const hasOverflowHidden =
        tokens.includes("overflow-hidden") || tokens.includes("overflow-clip");
      const hasBothPad =
        hasPaddingBothAxes(tokens) ||
        (["CardContent", "CardHeader", "CardFooter", "DialogContent"].includes(tag) &&
          !tokens.includes("p-0"));

      const frame = {
        name: tag,
        line: lineOf(opening),
        isFlexCol,
        isHRow,
        hasOverflowHidden,
        hasBothPad,
        controls: [],
      };

      const nextAncestors = [...ancestors, frame];
      for (const child of node.children) {
        visit(child, nextAncestors, branches);
      }

      validateClosedRow(frame, ancestors);
      return;
    }

    ts.forEachChild(node, (c) => visit(c, ancestors, branches));
  }

  visit(sf, [], []);
}

if (violations.length > 0) {
  console.error(`\n[BoomFlow UI Check] Found ${violations.length} violation(s):\n`);
  for (const v of violations) {
    console.error(`  ✗ ${v.relPath}:${v.line} [${v.rule}]`);
    console.error(`    ${v.message}\n`);
  }
  console.error(
    "See AGENTS.md (BoomFlow Frontend UI Standards) for the 6-theme shadcn layout & height tier spec.\n"
  );
  process.exit(1);
}

console.log(`[BoomFlow UI Check] Passed (${files.length} files + index.css verified via TS AST, 0 violations).`);
