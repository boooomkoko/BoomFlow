const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const FRONTEND_ROOT = path.resolve(__dirname, "..");
const SRC_ROOT = path.join(FRONTEND_ROOT, "src");
const ICONS_DIR = path.join(SRC_ROOT, "components", "ui", "icons");

const ICON_LIBS = [
  {
    key: "lucide",
    pkg: "lucide-react",
    outFile: path.join(ICONS_DIR, "__lucide__.ts"),
  },
  {
    key: "hugeicons",
    pkg: "@hugeicons/core-free-icons",
    outFile: path.join(ICONS_DIR, "__hugeicons__.ts"),
  },
  {
    key: "remixicon",
    pkg: "@remixicon/react",
    outFile: path.join(ICONS_DIR, "__remixicon__.ts"),
  },
];

const KEY_SET = new Set(ICON_LIBS.map((lib) => lib.key));

function walkSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, out);
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

function collectStringLiterals(node, targetSet) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    const text = node.text.trim();
    if (text) targetSet.add(text);
    return;
  }
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  ) {
    collectStringLiterals(node.expression, targetSet);
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectStringLiterals(node.whenTrue, targetSet);
    collectStringLiterals(node.whenFalse, targetSet);
    return;
  }
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectStringLiterals(node.right, targetSet);
    } else if (
      kind === ts.SyntaxKind.BarBarToken ||
      kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      collectStringLiterals(node.left, targetSet);
      collectStringLiterals(node.right, targetSet);
    }
  }
}

function resolvePackageTypesFile(pkgName) {
  const pkgRoot = path.join(FRONTEND_ROOT, "node_modules", ...pkgName.split("/"));
  const pkgJsonPath = path.join(pkgRoot, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    return null;
  }
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const candidates = [];
  if (pkgJson.types) candidates.push(pkgJson.types);
  if (pkgJson.typings) candidates.push(pkgJson.typings);
  const dotExport = pkgJson.exports && pkgJson.exports["."];
  if (dotExport && typeof dotExport === "object" && dotExport.types) {
    candidates.push(dotExport.types);
  }
  for (const rel of candidates) {
    const resolved = path.resolve(pkgRoot, rel);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return null;
}

function loadExportedSymbolsFromDts(dtsPath) {
  if (!dtsPath || !fs.existsSync(dtsPath)) {
    return null;
  }
  const content = fs.readFileSync(dtsPath, "utf8");
  const names = new Set();
  for (const m of content.matchAll(
    /\bexport\s+(?:declare\s+)?(?:const|function|class|var|let)\s+([A-Za-z0-9_$]+)/g
  )) {
    names.add(m[1]);
  }
  for (const m of content.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const asMatch = trimmed.match(/\bas\s+([A-Za-z0-9_$]+)$/);
      const name = asMatch ? asMatch[1] : trimmed;
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
        names.add(name);
      }
    }
  }
  return names;
}

function scanIconUsage() {
  const used = {
    lucide: new Set(),
    hugeicons: new Set(),
    remixicon: new Set(),
  };

  for (const file of walkSourceFiles(SRC_ROOT)) {
    const rel = path.relative(SRC_ROOT, file).replace(/\\/g, "/");
    if (rel.startsWith("components/ui/icons/")) continue;

    const text = fs.readFileSync(file, "utf8");
    if (
      !text.includes("IconPlaceholder") &&
      !text.includes("lucide") &&
      !text.includes("hugeicons") &&
      !text.includes("remixicon")
    ) {
      continue;
    }

    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      false,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );

    function visit(node) {
      if (ts.isJsxOpeningLikeElement(node)) {
        const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : "";
        if (tag === "IconPlaceholder") {
          for (const attr of node.attributes.properties) {
            if (ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name)) {
              const key = attr.name.text;
              if (KEY_SET.has(key) && attr.initializer) {
                const expr = ts.isJsxExpression(attr.initializer)
                  ? attr.initializer.expression
                  : attr.initializer;
                collectStringLiterals(expr, used[key]);
              }
            }
          }
        }
      } else if (ts.isPropertyAssignment(node)) {
        const key =
          ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
            ? node.name.text
            : "";
        if (KEY_SET.has(key)) {
          collectStringLiterals(node.initializer, used[key]);
        }
      }
      ts.forEachChild(node, visit);
    }

    visit(sf);
  }

  return used;
}

function formatBarrelFile(pkgName, names) {
  const header =
    "// Auto-generated by scripts/sync-icon-barrels.cjs (tree-shaken icon manifest).\n";
  if (names.length === 0) {
    return `${header}export {}\n`;
  }
  const body = names.map((n) => `  ${n},`).join("\n");
  return `${header}export {\n${body}\n} from "${pkgName}"\n`;
}

function main() {
  const used = scanIconUsage();
  const summary = [];

  for (const lib of ICON_LIBS) {
    const dtsPath = resolvePackageTypesFile(lib.pkg);
    const exported = loadExportedSymbolsFromDts(dtsPath);
    const allNames = [...used[lib.key]].sort();
    const validNames = exported
      ? allNames.filter((name) => exported.has(name))
      : allNames;

    const nextContent = formatBarrelFile(lib.pkg, validNames);
    const prevContent = fs.existsSync(lib.outFile)
      ? fs.readFileSync(lib.outFile, "utf8")
      : "";
    if (prevContent !== nextContent) {
      fs.writeFileSync(lib.outFile, nextContent, "utf8");
    }
    summary.push(`${lib.key}=${validNames.length}`);
  }

  process.stdout.write(`Synced icon barrels (${summary.join(", ")})\n`);
}

main();
