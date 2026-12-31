export interface FilterTerm {
  /** Original token text for lossless chip removal / AND<->OR conversion. */
  raw: string;
  /** Optional field/column selector (e.g. `fp`, `val`, `ref`, `Voltage`), undefined for full-text. */
  field?: string;
  /** Lowercased matching text. */
  value: string;
  /** True when prefixed with `-` or `!`. */
  negated: boolean;
  /** True when prefixed with `=` (or `field==value` / `field:=value`). */
  exact: boolean;
  /** True when wrapped in quotes (`"..."`). */
  quoted: boolean;
}

export interface ParsedMultiKeywordQuery {
  /** Non-empty OR branches; each branch is an array of AND terms. */
  branches: FilterTerm[][];
  /** Total number of active terms across all branches. */
  termCount: number;
  /** True when the query uses multiple keywords, OR, negation, field selector, or exact match. */
  isAdvanced: boolean;
}

export interface SearchableRecord {
  /** All full-text values searched by bare keywords (e.g. RefDes, Value, Footprint, property values). */
  values: string[];
  /**
   * Field-scoped lookup map: lowercased field key / alias -> array of candidate values.
   * For exact matching on grouped BOM RefDes, store individual RefDes strings in the array.
   */
  fields: Record<string, string[]>;
}

const FIELD_ALIAS_MAP: Record<string, string> = {
  ref: "part reference",
  refdes: "part reference",
  reference: "part reference",
  designator: "part reference",
  "part reference": "part reference",
  位号: "part reference",
  val: "value",
  value: "value",
  comment: "value",
  值: "value",
  阻值: "value",
  容值: "value",
  参数: "value",
  fp: "pcb footprint",
  footprint: "pcb footprint",
  pkg: "pcb footprint",
  package: "pcb footprint",
  "pcb footprint": "pcb footprint",
  封装: "pcb footprint",
  page: "page",
  sheet: "page",
  页: "page",
  页面: "page",
  part: "partname",
  partname: "partname",
  symbol: "partname",
  器件: "partname",
  元件: "partname",
  qty: "quantity",
  quantity: "quantity",
  数量: "quantity"
};

export function normalizeFieldKey(rawKey: string): string {
  const low = rawKey.trim().toLowerCase().replace(/\s+/g, " ");
  return FIELD_ALIAS_MAP[low] ?? low;
}

function compactFieldKey(key: string): string {
  return key.toLowerCase().replace(/[\s_-]+/g, "");
}

function splitOrSegments(raw: string): string[] {
  const segments: string[] = [];
  let buf = "";
  let inQuote = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"') {
      inQuote = !inQuote;
      buf += ch;
      continue;
    }
    if (!inQuote && (ch === "|" || ch === "｜" || ch === ";" || ch === "；")) {
      segments.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  segments.push(buf);
  return segments;
}

function tokenizeAndSegment(segment: string): string[] {
  const tokens: string[] = [];
  let buf = "";
  let inQuote = false;

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed) tokens.push(trimmed);
    buf = "";
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '"') {
      inQuote = !inQuote;
      buf += ch;
      continue;
    }
    if (!inQuote && (ch === " " || ch === "\t" || ch === "\u3000" || ch === "," || ch === "，")) {
      flush();
      continue;
    }
    buf += ch;
  }
  flush();
  return tokens;
}

function unquote(s: string): { text: string; quoted: boolean } {
  const trimmed = s.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return { text: trimmed.slice(1, -1), quoted: true };
  }
  if (trimmed.startsWith('"') && trimmed.length >= 1) {
    // Live-typing unclosed quote: treat trailing content as literal phrase
    return { text: trimmed.slice(1), quoted: true };
  }
  return { text: trimmed, quoted: false };
}

function findFieldSeparator(token: string): { idx: number; sepLen: number; isDoubleEq: boolean } | null {
  let inQuote = false;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (inQuote) continue;
    if (ch === ":" || ch === "：") {
      if (i > 0) {
        if (token[i + 1] === "=") {
          return { idx: i, sepLen: 2, isDoubleEq: true };
        }
        return { idx: i, sepLen: 1, isDoubleEq: false };
      }
      return null;
    }
    if (ch === "=") {
      if (i > 0) {
        if (token[i + 1] === "=") {
          return { idx: i, sepLen: 2, isDoubleEq: true };
        }
        return { idx: i, sepLen: 1, isDoubleEq: false };
      }
      // Leading `=` is exact-match prefix, not a field separator
      return null;
    }
  }
  return null;
}

/**
 * Parses a multi-keyword filter query supporting:
 * - Space / comma separated AND keywords: `10k 0402`, `100nF, 0402, 16V`
 * - Pipe / semicolon separated OR groups: `0402 | 0603`, `10k 0402 | 4.7k 0603`, `R1;R2;R3`
 * - Exclusion prefix `-` or `!`: `0402 -NC`, `!DNP`
 * - Field-scoped filter `field:value` / `field=value` (supports aliases like `ref`, `val`, `fp`, `page`, Chinese `封装`/`位号`, and any known column name)
 * - Exact match `=value`, `field==value`, `field:=value`
 * - Quoted literal phrases: `"100 nF"`, `"-5V"`
 */
export function parseMultiKeywordQuery(
  rawQuery: string,
  knownFieldNames?: Iterable<string>
): ParsedMultiKeywordQuery {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return { branches: [], termCount: 0, isAdvanced: false };
  }

  const knownFieldSet = new Set<string>(Object.keys(FIELD_ALIAS_MAP));
  const knownCompactSet = new Set<string>(
    Object.keys(FIELD_ALIAS_MAP).map((k) => compactFieldKey(k))
  );
  if (knownFieldNames) {
    for (const name of knownFieldNames) {
      const low = name.trim().toLowerCase();
      if (!low) continue;
      knownFieldSet.add(low);
      knownCompactSet.add(compactFieldKey(low));
    }
  }

  const orSegments = splitOrSegments(trimmed);
  const branches: FilterTerm[][] = [];

  for (const seg of orSegments) {
    const rawTokens = tokenizeAndSegment(seg);
    const terms: FilterTerm[] = [];

    for (const rawToken of rawTokens) {
      let rest = rawToken;
      let negated = false;

      // Leading `-` or `!` (only when not quoted and followed by at least 1 char)
      if ((rest.startsWith("-") || rest.startsWith("!")) && !rest.startsWith('"')) {
        if (rest.length === 1) {
          // User is mid-typing a bare `-` or `!`; ignore until a keyword follows
          continue;
        }
        negated = true;
        rest = rest.slice(1);
      }

      // Check for field-scoped filter `key:val` / `key=val` / `key==val` / `key:=val`
      const sep = findFieldSeparator(rest);
      if (sep) {
        const rawKey = unquote(rest.slice(0, sep.idx)).text.trim();
        const rawKeyLow = rawKey.toLowerCase();
        const rawKeyCompact = compactFieldKey(rawKey);
        const isKnownField =
          knownFieldSet.has(rawKeyLow) || knownCompactSet.has(rawKeyCompact);

        if (isKnownField) {
          const valPart = rest.slice(sep.idx + sep.sepLen);
          const { text: unqVal, quoted } = unquote(valPart);
          const cleanVal = unqVal.trim();
          if (!cleanVal) {
            // User is mid-typing `fp:` — ignore incomplete term rather than clearing all results
            continue;
          }
          terms.push({
            raw: rawToken,
            field: rawKey,
            value: cleanVal.toLowerCase(),
            negated,
            exact: sep.isDoubleEq,
            quoted
          });
          continue;
        }
      }

      // Leading `=` exact match (when not quoted)
      let exact = false;
      if (rest.startsWith("=") && !rest.startsWith('"')) {
        if (rest.length === 1) {
          continue;
        }
        exact = true;
        rest = rest.slice(1);
      }

      const { text: unqText, quoted } = unquote(rest);
      const cleanVal = unqText.trim();
      if (!cleanVal) continue;

      terms.push({
        raw: rawToken,
        value: cleanVal.toLowerCase(),
        negated,
        exact,
        quoted
      });
    }

    if (terms.length > 0) {
      branches.push(terms);
    }
  }

  const termCount = branches.reduce((sum, b) => sum + b.length, 0);
  const isAdvanced =
    branches.length > 1 ||
    termCount > 1 ||
    branches.some((b) => b.some((t) => t.negated || Boolean(t.field) || t.exact));

  return { branches, termCount, isAdvanced };
}

function matchValue(candidate: string, needleLower: string, exact: boolean): boolean {
  const low = candidate.toLowerCase();
  return exact ? low.trim() === needleLower : low.includes(needleLower);
}

function lookupFieldValues(record: SearchableRecord, rawField: string): string[] {
  const low = rawField.trim().toLowerCase().replace(/\s+/g, " ");
  if (low in record.fields) {
    return record.fields[low];
  }
  const canonical = normalizeFieldKey(rawField);
  if (canonical in record.fields) {
    return record.fields[canonical];
  }
  const targetCompact = compactFieldKey(rawField);
  for (const [k, vals] of Object.entries(record.fields)) {
    if (compactFieldKey(k) === targetCompact) {
      return vals;
    }
  }
  return [];
}

function matchesTerm(record: SearchableRecord, term: FilterTerm): boolean {
  let matched = false;
  if (term.field) {
    const fieldVals = lookupFieldValues(record, term.field);
    for (let i = 0; i < fieldVals.length; i += 1) {
      if (matchValue(fieldVals[i], term.value, term.exact)) {
        matched = true;
        break;
      }
    }
  } else {
    for (let i = 0; i < record.values.length; i += 1) {
      if (matchValue(record.values[i], term.value, term.exact)) {
        matched = true;
        break;
      }
    }
  }
  return term.negated ? !matched : matched;
}

export function matchesMultiKeywordQuery(
  record: SearchableRecord,
  parsed: ParsedMultiKeywordQuery
): boolean {
  if (parsed.branches.length === 0) return true;
  return parsed.branches.some((branch) => branch.every((term) => matchesTerm(record, term)));
}

/** Removes a single term chip at `(branchIndex, termIndex)` and returns the updated query string. */
export function removeTermFromQuery(
  parsed: ParsedMultiKeywordQuery,
  branchIndex: number,
  termIndex: number
): string {
  const nextBranches: string[] = [];
  for (let bi = 0; bi < parsed.branches.length; bi += 1) {
    const branch = parsed.branches[bi];
    const remaining =
      bi === branchIndex ? branch.filter((_, ti) => ti !== termIndex) : branch;
    if (remaining.length > 0) {
      nextBranches.push(remaining.map((t) => t.raw).join(" "));
    }
  }
  return nextBranches.join(" | ");
}

/**
 * Returns whether the query can be cleanly flipped between flat AND (`a b c`)
 * and flat OR (`a | b | c`) via a single click.
 */
export function getFlatCombineMode(parsed: ParsedMultiKeywordQuery): "and" | "or" | null {
  if (
    parsed.branches.length === 1 &&
    parsed.branches[0].length >= 2 &&
    parsed.branches[0].every((t) => !t.negated)
  ) {
    return "and";
  }
  if (
    parsed.branches.length >= 2 &&
    parsed.branches.every((b) => b.length === 1 && !b[0].negated)
  ) {
    return "or";
  }
  return null;
}

/** Flips flat AND (`10k 0402`) <-> flat OR (`10k | 0402`). */
export function toggleFlatCombineMode(parsed: ParsedMultiKeywordQuery): string | null {
  const mode = getFlatCombineMode(parsed);
  if (mode === "and") {
    return parsed.branches[0].map((t) => t.raw).join(" | ");
  }
  if (mode === "or") {
    return parsed.branches.map((b) => b[0].raw).join(" ");
  }
  return null;
}
