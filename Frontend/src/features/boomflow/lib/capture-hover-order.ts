export const CAPTURE_HOVER_SHOW_ALL_STORAGE_KEY = "boomflow:capture-hover-card:show-all:v1";
export const CAPTURE_HOVER_ALL_ORDER_STORAGE_KEY = "boomflow:capture-hover-card:all-order:v1";
export const CAPTURE_HOVER_FIELDS_SYNC_STORAGE_KEY = "boomflow:capture-hover-card:fields:v1";
export const CAPTURE_HOVER_FIXED_PANEL_STORAGE_KEY = "boomflow:capture-hover-card:fixed-panel:v1";

export function readStoredHoverShowAll(): boolean | null {
  try {
    const raw = window.localStorage.getItem(CAPTURE_HOVER_SHOW_ALL_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function writeStoredHoverShowAll(value: boolean): void {
  try {
    window.localStorage.setItem(CAPTURE_HOVER_SHOW_ALL_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // Ignore storage errors
  }
}

export function readStoredHoverAllOrder(): string[] {
  try {
    const raw = window.localStorage.getItem(CAPTURE_HOVER_ALL_ORDER_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const lk = trimmed.toLowerCase();
      if (seen.has(lk)) continue;
      seen.add(lk);
      out.push(trimmed);
    }
    return out;
  } catch {
    return [];
  }
}

export function writeStoredHoverAllOrder(order: string[]): void {
  try {
    window.localStorage.setItem(
      CAPTURE_HOVER_ALL_ORDER_STORAGE_KEY,
      JSON.stringify(order.slice(0, 200))
    );
  } catch {
    // Ignore storage errors
  }
}

export function clearStoredHoverAllOrder(): void {
  try {
    window.localStorage.removeItem(CAPTURE_HOVER_ALL_ORDER_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function writeStoredHoverFieldsSync(fields: string[]): void {
  try {
    window.localStorage.setItem(CAPTURE_HOVER_FIELDS_SYNC_STORAGE_KEY, JSON.stringify(fields));
  } catch {
    // Ignore storage errors
  }
}

export function writeStoredHoverFixedPanel(value: boolean): void {
  try {
    window.localStorage.setItem(CAPTURE_HOVER_FIXED_PANEL_STORAGE_KEY, value ? "true" : "false");
  } catch {
    // Ignore storage errors
  }
}

/**
 * Merges a newly reordered subset of visible keys back into the persisted global order.
 *
 * Guarantees:
 * 1. The relative order of all visible keys in the merged result matches `reorderedVisible` exactly.
 * 2. Unseen keys (present on other components) stay in their relative positions without being displaced.
 * 3. Newly seen keys placed before an existing visible key stay anchored immediately before it.
 */
export function mergeVisibleOrderIntoGlobal(
  prevGlobal: string[],
  reorderedVisible: string[]
): string[] {
  const cleanPrev: string[] = [];
  const prevLowerSet = new Set<string>();
  for (const item of prevGlobal) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lk = trimmed.toLowerCase();
    if (prevLowerSet.has(lk)) continue;
    prevLowerSet.add(lk);
    cleanPrev.push(trimmed);
  }

  const cleanVisible: string[] = [];
  const visibleLowerSet = new Set<string>();
  for (const item of reorderedVisible) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lk = trimmed.toLowerCase();
    if (visibleLowerSet.has(lk)) continue;
    visibleLowerSet.add(lk);
    cleanVisible.push(trimmed);
  }

  if (cleanPrev.length === 0) {
    return cleanVisible;
  }
  if (cleanVisible.length === 0) {
    return cleanPrev;
  }

  const existingVisibleInNewOrder: string[] = [];
  const beforeExisting = new Map<string, string[]>();
  let pendingNew: string[] = [];

  for (const key of cleanVisible) {
    const lk = key.toLowerCase();
    if (prevLowerSet.has(lk)) {
      if (pendingNew.length > 0) {
        beforeExisting.set(lk, pendingNew);
        pendingNew = [];
      }
      existingVisibleInNewOrder.push(key);
    } else {
      pendingNew.push(key);
    }
  }
  const trailingNew = pendingNew;

  const result: string[] = [];
  let existingCursor = 0;

  for (const prevKey of cleanPrev) {
    const plk = prevKey.toLowerCase();
    if (visibleLowerSet.has(plk)) {
      const nextExisting = existingVisibleInNewOrder[existingCursor++];
      if (nextExisting !== undefined) {
        const anchored = beforeExisting.get(nextExisting.toLowerCase());
        if (anchored) {
          result.push(...anchored);
        }
        result.push(nextExisting);
      }
    } else {
      result.push(prevKey);
    }
  }

  while (existingCursor < existingVisibleInNewOrder.length) {
    const nextExisting = existingVisibleInNewOrder[existingCursor++];
    const anchored = beforeExisting.get(nextExisting.toLowerCase());
    if (anchored) {
      result.push(...anchored);
    }
    result.push(nextExisting);
  }

  if (trailingNew.length > 0) {
    result.push(...trailingNew);
  }

  return result;
}
