import type { BomDataResult, BomItem, ReannotateItem } from "@/features/boomflow/types";

export type ReannotateMode = "by-page" | "sequential";
export type ReannotateSortOrder = "refdes" | "page-refdes" | "source";
export type PreviewGroupBy = "page" | "prefix";

export interface ReannotatePrefs {
  mode: ReannotateMode;
  startIndex: number;
  byPageDigits: number;
  sequentialDigits: number;
  sortOrder: ReannotateSortOrder;
  onlyUnannotated: boolean;
  onlyChanged: boolean;
  groupBy: PreviewGroupBy;
}

export const DEFAULT_REANNOTATE_PREFS: ReannotatePrefs = {
  mode: "by-page",
  startIndex: 1,
  byPageDigits: 2,
  sequentialDigits: 1,
  sortOrder: "refdes",
  onlyUnannotated: false,
  onlyChanged: false,
  groupBy: "page",
};

export interface PrefixSummary {
  prefix: string;
  count: number;
  unannotatedCount: number;
}

export interface ReannotatePreviewRow extends ReannotateItem {
  prefix: string;
  baseRefdes: string;
  unitSuffix: string;
  /** Visual target including multi-unit suffix (e.g. U101A); `newRefdes` stays the base (U101). */
  displayNewRefdes: string;
  groupKey: string;
  hasUnitSuffix: boolean;
  isUnannotated: boolean;
  eligible: boolean;
  changed: boolean;
  conflict: boolean;
  sourceOrder: number;
}

export interface ReannotateApplyItem {
  refdes: string;
  newRefdes: string;
  schematicPage: string;
  objectKey?: string;
}

export interface DuplicatePageNumberInfo {
  pageNumber: number;
  pages: string[];
}

export interface ReannotateComputation {
  rows: ReannotatePreviewRow[];
  applyItems: ReannotateApplyItem[];
  duplicatePageNumbers: DuplicatePageNumberInfo[];
  conflictRefdes: string[];
  skippedReservedCount: number;
}

interface IndexedBomEntry {
  item: BomItem;
  pageName: string;
  pageOrder: number;
  prefix: string;
  baseRefdes: string;
  unitSuffix: string;
  hasUnitSuffix: boolean;
  origNumber: number | null;
  isUnannotated: boolean;
  sourceOrder: number;
}

interface PhysicalPartGroup {
  key: string;
  prefix: string;
  baseRefdes: string;
  hasUnitSuffix: boolean;
  origNumber: number | null;
  isUnannotated: boolean;
  pageName: string;
  pageOrder: number;
  firstSourceOrder: number;
  entries: IndexedBomEntry[];
}

/** Extract the letter/underscore prefix, matching `::BoomFlowCapture::refdesPrefix`. */
export function extractRefdesPrefix(refdes: string): string {
  const match = refdes.trim().match(/^([A-Za-z_]+)/);
  return match ? match[1].toUpperCase() : "";
}

/** Extract the numeric part from an annotated refdes, or `null` for unannotated ones like `R?`. */
export function extractRefdesNumber(refdes: string): number | null {
  const match = refdes.trim().match(/^[A-Za-z_]+(\d+)/);
  return match ? Number(match[1]) : null;
}

/** Extract trailing single-letter unit suffix from numbered multi-unit refdes (e.g. `U3A` -> `A`). */
export function extractRefdesUnitSuffix(refdes: string): string {
  const match = refdes.trim().match(/^[A-Za-z_]+\d+([A-Za-z])$/);
  return match ? match[1].toUpperCase() : "";
}

/** Strip trailing unit suffix strictly matching `::BoomFlowCapture::stripRefdesUnitSuffix`. */
export function getRefdesBase(refdes: string): string {
  const trimmed = refdes.trim().toUpperCase();
  const match = trimmed.match(/^([A-Za-z_]+\d+)[A-Za-z]$/);
  return match ? match[1] : trimmed;
}

export function isUnannotatedRefdes(refdes: string): boolean {
  return extractRefdesNumber(refdes) === null;
}

const pageNameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

export function comparePageNames(a: string, b: string, root = ""): number {
  const keyA = root ? getShortPageName(a, root) : a;
  const keyB = root ? getShortPageName(b, root) : b;
  return pageNameCollator.compare(keyA, keyB) || a.localeCompare(b);
}

export function getPageOrder(items: BomItem[]): string[] {
  const pageOrder: string[] = [];
  const pageSet = new Set<string>();
  for (const item of items) {
    const page = item.schematicPage || "Unknown";
    if (!pageSet.has(page)) {
      pageSet.add(page);
      pageOrder.push(page);
    }
  }
  return pageOrder;
}

export function isRootSchematicName(pageName: string, allPages: string[]): boolean {
  return allPages.some((p) => p !== pageName && p.startsWith(pageName + "/"));
}

export function getActualPages(items: BomItem[]): string[] {
  const allPages = getPageOrder(items);
  const actualPages = allPages.filter((p) => !isRootSchematicName(p, allPages));
  const root = getSchematicRoot(actualPages);
  return [...actualPages].sort((a, b) => comparePageNames(a, b, root));
}

export function extractPageNumberFromName(pageName: string, root = ""): number | null {
  const segment = getShortPageName(pageName, root);
  const lastSlash = segment.lastIndexOf("/");
  const leaf = lastSlash >= 0 ? segment.slice(lastSlash + 1) : segment;
  const leafMatch = leaf.match(/(\d+)/);
  if (leafMatch) return Number(leafMatch[1]);
  const fullMatch = segment.match(/(\d+)/);
  return fullMatch ? Number(fullMatch[1]) : null;
}

/** Derive default page numbers from page titles without letting fallback or reused-channel indices collide. */
export function buildDefaultPageNumberMap(pages: string[]): Record<string, number> {
  const root = getSchematicRoot(pages);
  const extractedMap = new Map<string, number>();
  const usedNumbers = new Set<number>();

  // Detect reused hierarchical leaf pages (same leaf name appearing in multiple hierarchy paths,
  // e.g. CH1/02_AMP and CH2/02_AMP) so channels get distinct default page numbers without conflict.
  const leafCount = new Map<string, number>();
  for (const page of pages) {
    const short = getShortPageName(page, root);
    const lastSlash = short.lastIndexOf("/");
    if (lastSlash >= 0) {
      const leafKey = short.slice(lastSlash + 1).toLowerCase();
      leafCount.set(leafKey, (leafCount.get(leafKey) ?? 0) + 1);
    }
  }

  for (const page of pages) {
    const extracted = extractPageNumberFromName(page, root);
    if (extracted !== null) {
      const short = getShortPageName(page, root);
      const lastSlash = short.lastIndexOf("/");
      const isReusedHierPage =
        lastSlash >= 0 && (leafCount.get(short.slice(lastSlash + 1).toLowerCase()) ?? 0) > 1;
      if (isReusedHierPage && usedNumbers.has(extracted)) {
        continue;
      }
      extractedMap.set(page, extracted);
      usedNumbers.add(extracted);
    }
  }

  const result: Record<string, number> = {};
  let fallbackSeq = 1;
  for (const page of pages) {
    const extracted = extractedMap.get(page);
    if (extracted !== undefined) {
      result[page] = extracted;
    } else {
      while (usedNumbers.has(fallbackSeq)) {
        fallbackSeq += 1;
      }
      result[page] = fallbackSeq;
      usedNumbers.add(fallbackSeq);
      fallbackSeq += 1;
    }
  }

  return result;
}

export function buildSequentialPageNumberMap(pages: string[]): Record<string, number> {
  const result: Record<string, number> = {};
  pages.forEach((page, index) => {
    result[page] = index + 1;
  });
  return result;
}

export function isSequentialPageNumberMap(
  pages: string[],
  pageNumberMap: Record<string, number>
): boolean {
  return pages.length > 0 && pages.every((page, index) => pageNumberMap[page] === index + 1);
}

export function getSchematicRoot(pages: string[]): string {
  if (!pages.length) return "";
  const first = pages[0];
  const slashIdx = first.indexOf("/");
  if (slashIdx < 0) return "";
  const prefix = first.slice(0, slashIdx);
  if (pages.every((p) => p.startsWith(prefix + "/"))) return prefix;
  return "";
}

export function getShortPageName(pageName: string, root: string): string {
  if (root && pageName.startsWith(root + "/")) {
    const shortName = pageName.slice(root.length + 1);
    return shortName.endsWith("/" + root) ? shortName.slice(0, -(root.length + 1)) : shortName;
  }
  const slashIdx = pageName.indexOf("/");
  if (slashIdx >= 0) return pageName.slice(slashIdx + 1);
  return pageName;
}

export function getPrefixSummaries(items: BomItem[], mode: ReannotateMode): PrefixSummary[] {
  const allPages = getPageOrder(items);
  const groupKeysByPrefix = new Map<string, Set<string>>();
  const unannotatedKeysByPrefix = new Map<string, Set<string>>();

  items.forEach((item, sourceOrder) => {
    const pageName = item.schematicPage || "Unknown";
    if (isRootSchematicName(pageName, allPages)) return;
    const prefix = extractRefdesPrefix(item.refdes);
    if (!prefix) return;

    const baseRefdes = getRefdesBase(item.refdes);
    const hasUnitSuffix = extractRefdesUnitSuffix(item.refdes) !== "";
    const groupKey = makePhysicalGroupKey(
      pageName,
      baseRefdes,
      hasUnitSuffix,
      item.objectKey,
      sourceOrder,
      mode,
      item.hierPath
    );

    let keys = groupKeysByPrefix.get(prefix);
    if (!keys) {
      keys = new Set<string>();
      groupKeysByPrefix.set(prefix, keys);
    }
    keys.add(groupKey);

    if (isUnannotatedRefdes(item.refdes)) {
      let unannotated = unannotatedKeysByPrefix.get(prefix);
      if (!unannotated) {
        unannotated = new Set<string>();
        unannotatedKeysByPrefix.set(prefix, unannotated);
      }
      unannotated.add(groupKey);
    }
  });

  return Array.from(groupKeysByPrefix.entries())
    .map(([prefix, keys]) => ({
      prefix,
      count: keys.size,
      unannotatedCount: unannotatedKeysByPrefix.get(prefix)?.size ?? 0,
    }))
    .sort((a, b) => a.prefix.localeCompare(b.prefix));
}

export function formatRuleExample(prefs: ReannotatePrefs, samplePageNumber = 1): string {
  const start = Math.max(0, Math.floor(prefs.startIndex));
  if (prefs.mode === "by-page") {
    const digits = Math.max(1, prefs.byPageDigits, String(start + 2).length);
    const values = [start, start + 1, start + 2].map(
      (n) => `R${samplePageNumber}${String(n).padStart(digits, "0")}`
    );
    return values.join(", ");
  }

  const digits = Math.max(1, prefs.sequentialDigits);
  const values = [start, start + 1, start + 2].map(
    (n) => `R${String(n).padStart(digits, "0")}`
  );
  return values.join(", ");
}

function makePhysicalGroupKey(
  pageName: string,
  baseRefdes: string,
  hasUnitSuffix: boolean,
  objectKey: string | undefined,
  sourceOrder: number,
  mode: ReannotateMode,
  hierPath?: string
): string {
  if (hasUnitSuffix) {
    const channelScope = hierPath?.trim() ?? "";
    return mode === "sequential"
      ? `unit:${channelScope}\u0000${baseRefdes}`
      : `unit:${pageName}\u0000${baseRefdes}`;
  }
  const normalizedObjKey = objectKey?.trim();
  if (normalizedObjKey) {
    return `obj:${normalizedObjKey}`;
  }
  return `inst:${pageName}\u0000${baseRefdes}\u0000${sourceOrder}`;
}

function compareGroups(
  a: PhysicalPartGroup,
  b: PhysicalPartGroup,
  sortOrder: ReannotateSortOrder
): number {
  if (sortOrder === "source") {
    return a.pageOrder - b.pageOrder || a.firstSourceOrder - b.firstSourceOrder;
  }

  const numA = a.origNumber ?? Number.MAX_SAFE_INTEGER;
  const numB = b.origNumber ?? Number.MAX_SAFE_INTEGER;

  if (sortOrder === "page-refdes") {
    return (
      a.pageOrder - b.pageOrder ||
      numA - numB ||
      a.baseRefdes.localeCompare(b.baseRefdes) ||
      a.firstSourceOrder - b.firstSourceOrder
    );
  }

  // "refdes": global ascending by original numeric refdes, ignoring page boundaries
  return (
    numA - numB ||
    a.pageOrder - b.pageOrder ||
    a.baseRefdes.localeCompare(b.baseRefdes) ||
    a.firstSourceOrder - b.firstSourceOrder
  );
}

function parseByPageSequence(origNumber: number, pageNumber: number, minDigits: number): number | null {
  const numText = String(origNumber);
  const pageText = String(pageNumber);
  if (!numText.startsWith(pageText)) return null;
  const suffix = numText.slice(pageText.length);
  if (suffix.length < minDigits || !/^\d+$/.test(suffix)) return null;
  return Number(suffix);
}

export function buildReannotateComputation(
  bomData: BomDataResult,
  pageNumberMap: Record<string, number>,
  selectedPages: Set<string>,
  selectedPrefixes: Set<string>,
  prefs: ReannotatePrefs
): ReannotateComputation {
  const rawItems = bomData.items;
  if (!rawItems.length) {
    return {
      rows: [],
      applyItems: [],
      duplicatePageNumbers: [],
      conflictRefdes: [],
      skippedReservedCount: 0,
    };
  }

  const allPages = getPageOrder(rawItems);
  const actualPages = getActualPages(rawItems);
  const pageOrderMap = new Map<string, number>();
  const resolvedPageNumber = new Map<string, number>();

  actualPages.forEach((page, index) => {
    pageOrderMap.set(page, index);
    resolvedPageNumber.set(page, pageNumberMap[page] ?? index + 1);
  });

  const duplicatePageNumbers: DuplicatePageNumberInfo[] = [];
  if (prefs.mode === "by-page") {
    const pagesByNum = new Map<number, string[]>();
    for (const page of actualPages) {
      if (!selectedPages.has(page)) continue;
      const num = resolvedPageNumber.get(page)!;
      const list = pagesByNum.get(num) ?? [];
      list.push(page);
      pagesByNum.set(num, list);
    }
    for (const [pageNumber, pages] of pagesByNum) {
      if (pages.length > 1) {
        duplicatePageNumbers.push({ pageNumber, pages });
      }
    }
    duplicatePageNumbers.sort((a, b) => a.pageNumber - b.pageNumber);
  }

  const entries: IndexedBomEntry[] = [];
  rawItems.forEach((item, sourceOrder) => {
    const pageName = item.schematicPage || "Unknown";
    if (isRootSchematicName(pageName, allPages)) return;
    const prefix = extractRefdesPrefix(item.refdes);
    if (!prefix) return;

    const baseRefdes = getRefdesBase(item.refdes);
    const unitSuffix = extractRefdesUnitSuffix(item.refdes);
    const origNumber = extractRefdesNumber(item.refdes);
    entries.push({
      item,
      pageName,
      pageOrder: pageOrderMap.get(pageName) ?? 0,
      prefix,
      baseRefdes,
      unitSuffix,
      hasUnitSuffix: unitSuffix !== "",
      origNumber,
      isUnannotated: origNumber === null,
      sourceOrder,
    });
  });

  const startIndex = Math.max(0, Math.floor(prefs.startIndex));
  const reservedNumbersByPrefix = new Map<string, Set<number>>();
  const reservedBasesByPrefix = new Map<string, Set<string>>();
  const pageExistingNumbers = new Map<string, number[]>();

  const addReserved = (prefix: string, baseRefdes: string, origNumber: number | null) => {
    let bases = reservedBasesByPrefix.get(prefix);
    if (!bases) {
      bases = new Set<string>();
      reservedBasesByPrefix.set(prefix, bases);
    }
    bases.add(baseRefdes);
    if (origNumber !== null) {
      let nums = reservedNumbersByPrefix.get(prefix);
      if (!nums) {
        nums = new Set<number>();
        reservedNumbersByPrefix.set(prefix, nums);
      }
      nums.add(origNumber);
    }
  };

  const eligibleBuckets = new Map<string, Map<string, PhysicalPartGroup>>();
  const ineligibleEntries: IndexedBomEntry[] = [];

  for (const entry of entries) {
    if (entry.origNumber !== null) {
      const pagePrefixKey = `${entry.pageName}\u0000${entry.prefix}`;
      const list = pageExistingNumbers.get(pagePrefixKey) ?? [];
      list.push(entry.origNumber);
      pageExistingNumbers.set(pagePrefixKey, list);
    }

    const isEligible =
      selectedPages.has(entry.pageName) &&
      selectedPrefixes.has(entry.prefix) &&
      (!prefs.onlyUnannotated || entry.isUnannotated);

    if (!isEligible) {
      ineligibleEntries.push(entry);
      if (!entry.isUnannotated) {
        addReserved(entry.prefix, entry.baseRefdes, entry.origNumber);
      }
      continue;
    }

    const bucketKey =
      prefs.mode === "by-page" ? `${entry.pageName}\u0000${entry.prefix}` : entry.prefix;
    let groupMap = eligibleBuckets.get(bucketKey);
    if (!groupMap) {
      groupMap = new Map<string, PhysicalPartGroup>();
      eligibleBuckets.set(bucketKey, groupMap);
    }

    const groupKey = makePhysicalGroupKey(
      entry.pageName,
      entry.baseRefdes,
      entry.hasUnitSuffix,
      entry.item.objectKey,
      entry.sourceOrder,
      prefs.mode,
      entry.item.hierPath
    );
    let group = groupMap.get(groupKey);
    if (!group) {
      group = {
        key: groupKey,
        prefix: entry.prefix,
        baseRefdes: entry.baseRefdes,
        hasUnitSuffix: entry.hasUnitSuffix,
        origNumber: entry.origNumber,
        isUnannotated: entry.isUnannotated,
        pageName: entry.pageName,
        pageOrder: entry.pageOrder,
        firstSourceOrder: entry.sourceOrder,
        entries: [],
      };
      groupMap.set(groupKey, group);
    } else {
      if (entry.pageOrder < group.pageOrder) {
        group.pageOrder = entry.pageOrder;
        group.pageName = entry.pageName;
      }
      if (entry.sourceOrder < group.firstSourceOrder) {
        group.firstSourceOrder = entry.sourceOrder;
      }
    }
    group.entries.push(entry);
  }

  const assignedTargetByGroup = new Map<PhysicalPartGroup, string>();
  const targetUsageCount = new Map<string, number>();
  let skippedReservedCount = 0;

  if (prefs.mode === "by-page") {
    const usedBasesByPrefix = new Map<string, Set<string>>();
    const usedNumsByPrefix = new Map<string, Set<number>>();

    for (const groupMap of eligibleBuckets.values()) {
      const groups = Array.from(groupMap.values()).sort((a, b) =>
        compareGroups(a, b, prefs.sortOrder)
      );
      if (!groups.length) continue;

      const { pageName, prefix } = groups[0];
      const pageNumber = resolvedPageNumber.get(pageName) ?? 1;
      const minDigits = Math.max(1, prefs.byPageDigits);
      const reservedBases = reservedBasesByPrefix.get(prefix);
      const reservedNums = reservedNumbersByPrefix.get(prefix);
      let usedBases = usedBasesByPrefix.get(prefix);
      if (!usedBases) {
        usedBases = new Set<string>();
        usedBasesByPrefix.set(prefix, usedBases);
      }
      let usedNums = usedNumsByPrefix.get(prefix);
      if (!usedNums) {
        usedNums = new Set<number>();
        usedNumsByPrefix.set(prefix, usedNums);
      }

      if (prefs.onlyUnannotated) {
        const existingNums = pageExistingNumbers.get(`${pageName}\u0000${prefix}`) ?? [];
        let nextSeq = startIndex;
        for (const num of existingNums) {
          const parsed = parseByPageSequence(num, pageNumber, minDigits);
          if (parsed !== null && parsed >= nextSeq) {
            nextSeq = parsed + 1;
          }
        }
        const seqDigits = Math.max(minDigits, String(nextSeq + groups.length - 1).length);

        for (const group of groups) {
          let numStr = `${pageNumber}${String(nextSeq).padStart(seqDigits, "0")}`;
          let candidate = `${prefix}${numStr}`;
          let candNum = Number(numStr);
          while (
            reservedBases?.has(candidate) ||
            reservedNums?.has(candNum) ||
            usedBases.has(candidate) ||
            usedNums.has(candNum)
          ) {
            nextSeq += 1;
            skippedReservedCount += 1;
            numStr = `${pageNumber}${String(nextSeq).padStart(seqDigits, "0")}`;
            candidate = `${prefix}${numStr}`;
            candNum = Number(numStr);
          }
          assignedTargetByGroup.set(group, candidate);
          usedBases.add(candidate);
          usedNums.add(candNum);
          targetUsageCount.set(candidate, (targetUsageCount.get(candidate) ?? 0) + 1);
          nextSeq += 1;
        }
      } else {
        const maxSeq = startIndex + Math.max(0, groups.length - 1);
        const seqDigits = Math.max(minDigits, String(maxSeq).length);

        for (let i = 0; i < groups.length; i++) {
          const group = groups[i];
          const seq = String(startIndex + i).padStart(seqDigits, "0");
          const candidate = `${prefix}${pageNumber}${seq}`;
          assignedTargetByGroup.set(group, candidate);
          targetUsageCount.set(candidate, (targetUsageCount.get(candidate) ?? 0) + 1);
        }
      }
    }
  } else {
    const minDigits = Math.max(1, prefs.sequentialDigits);

    for (const [prefix, groupMap] of eligibleBuckets) {
      const groups = Array.from(groupMap.values()).sort((a, b) =>
        compareGroups(a, b, prefs.sortOrder)
      );
      if (!groups.length) continue;

      const reservedNums = reservedNumbersByPrefix.get(prefix);
      const usedNums = new Set<number>();

      let nextSeq = startIndex;
      if (prefs.onlyUnannotated && reservedNums && reservedNums.size > 0) {
        let maxExisting = -1;
        for (const num of reservedNums) {
          if (num > maxExisting) maxExisting = num;
        }
        if (maxExisting >= nextSeq) {
          nextSeq = maxExisting + 1;
        }
      }

      for (const group of groups) {
        while (reservedNums?.has(nextSeq) || usedNums.has(nextSeq)) {
          if (reservedNums?.has(nextSeq)) {
            skippedReservedCount += 1;
          }
          nextSeq += 1;
        }
        const candidate = `${prefix}${String(nextSeq).padStart(minDigits, "0")}`;
        assignedTargetByGroup.set(group, candidate);
        usedNums.add(nextSeq);
        targetUsageCount.set(candidate, (targetUsageCount.get(candidate) ?? 0) + 1);
        nextSeq += 1;
      }
    }
  }

  const conflictSet = new Set<string>();
  const rows: ReannotatePreviewRow[] = [];

  for (const [group, newBase] of assignedTargetByGroup) {
    const reservedNums = reservedNumbersByPrefix.get(group.prefix);
    const reservedBases = reservedBasesByPrefix.get(group.prefix);
    const newNum = extractRefdesNumber(newBase);
    const sameCrossPageUnit = group.hasUnitSuffix && newBase === group.baseRefdes;
    const hitsReserved =
      !sameCrossPageUnit &&
      ((reservedBases?.has(newBase) ?? false) ||
        (newNum !== null && (reservedNums?.has(newNum) ?? false)));
    const hitsDuplicateTarget = (targetUsageCount.get(newBase) ?? 0) > 1;
    const conflict = hitsReserved || hitsDuplicateTarget;
    if (conflict) {
      conflictSet.add(newBase);
    }

    for (const entry of group.entries) {
      const changed = entry.baseRefdes !== newBase;
      const displayNewRefdes = entry.unitSuffix ? `${newBase}${entry.unitSuffix}` : newBase;
      rows.push({
        refdes: entry.item.refdes,
        newRefdes: newBase,
        displayNewRefdes,
        value: entry.item.value || "",
        schematicPage: entry.pageName,
        pageIndex: resolvedPageNumber.get(entry.pageName) ?? entry.pageOrder + 1,
        objectKey: entry.item.objectKey,
        prefix: entry.prefix,
        baseRefdes: entry.baseRefdes,
        unitSuffix: entry.unitSuffix,
        groupKey: group.key,
        hasUnitSuffix: entry.hasUnitSuffix,
        isUnannotated: entry.isUnannotated,
        eligible: true,
        changed,
        conflict,
        sourceOrder: entry.sourceOrder,
      });
    }
  }

  for (const entry of ineligibleEntries) {
    const groupKey = makePhysicalGroupKey(
      entry.pageName,
      entry.baseRefdes,
      entry.hasUnitSuffix,
      entry.item.objectKey,
      entry.sourceOrder,
      prefs.mode,
      entry.item.hierPath
    );
    rows.push({
      refdes: entry.item.refdes,
      newRefdes: entry.baseRefdes,
      displayNewRefdes: entry.item.refdes.trim(),
      value: entry.item.value || "",
      schematicPage: entry.pageName,
      pageIndex: resolvedPageNumber.get(entry.pageName) ?? entry.pageOrder + 1,
      objectKey: entry.item.objectKey,
      prefix: entry.prefix,
      baseRefdes: entry.baseRefdes,
      unitSuffix: entry.unitSuffix,
      groupKey,
      hasUnitSuffix: entry.hasUnitSuffix,
      isUnannotated: entry.isUnannotated,
      eligible: false,
      changed: false,
      conflict: false,
      sourceOrder: entry.sourceOrder,
    });
  }

  rows.sort((a, b) => {
    const prefixCmp = a.prefix.localeCompare(b.prefix);
    if (prefixCmp !== 0) return prefixCmp;
    const newNumA = extractRefdesNumber(a.newRefdes) ?? Number.MAX_SAFE_INTEGER;
    const newNumB = extractRefdesNumber(b.newRefdes) ?? Number.MAX_SAFE_INTEGER;
    return (
      newNumA - newNumB ||
      a.unitSuffix.localeCompare(b.unitSuffix) ||
      a.sourceOrder - b.sourceOrder
    );
  });

  const applyItems = buildApplyItems(rows);
  const conflictRefdes = Array.from(conflictSet).sort((a, b) => {
    const pCmp = extractRefdesPrefix(a).localeCompare(extractRefdesPrefix(b));
    if (pCmp !== 0) return pCmp;
    return (extractRefdesNumber(a) ?? 0) - (extractRefdesNumber(b) ?? 0);
  });

  return {
    rows,
    applyItems,
    duplicatePageNumbers,
    conflictRefdes,
    skippedReservedCount,
  };
}

export function buildApplyItems(rows: ReannotatePreviewRow[]): ReannotateApplyItem[] {
  const items = new Map<string, ReannotateApplyItem>();
  for (const row of rows) {
    if (!row.eligible || !row.changed) continue;
    const normalizedObjKey = row.objectKey?.trim();
    // Always preserve per-object keys when available (including multi-unit IC sections U1A/U1B
    // and multi-channel occurrences occ:1001/occ:2001) so every Capture DBO object gets updated.
    const dedupKey = normalizedObjKey
      ? `obj:${normalizedObjKey}`
      : `unit:${row.schematicPage}\u0000${row.baseRefdes}`;

    if (!items.has(dedupKey)) {
      items.set(dedupKey, {
        refdes: row.baseRefdes,
        newRefdes: row.newRefdes,
        schematicPage: row.schematicPage,
        objectKey: row.objectKey,
      });
    }
  }
  return Array.from(items.values());
}
