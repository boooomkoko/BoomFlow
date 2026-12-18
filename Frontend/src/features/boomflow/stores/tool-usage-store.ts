import { create } from "zustand";

const USED_TOOLS_STORAGE_KEY = "boomflow-used-tools-v1";
const PINNED_TOOLS_STORAGE_KEY = "boomflow-home-pinned-v1";
const MAX_PINNED_TOOLS = 5;

export const DEFAULT_PINNED_TOOL_IDS: readonly string[] = [];

function loadUsedToolIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(USED_TOOLS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((v): v is string => typeof v === "string" && v.length > 0)
    );
  } catch {
    return new Set();
  }
}

function persistUsedToolIds(ids: ReadonlySet<string>): void {
  if (typeof window === "undefined") return;
  try {
    if (ids.size === 0) {
      window.localStorage.removeItem(USED_TOOLS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        USED_TOOLS_STORAGE_KEY,
        JSON.stringify(Array.from(ids))
      );
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function loadPinnedToolIds(): string[] {
  if (typeof window === "undefined") return [...DEFAULT_PINNED_TOOL_IDS];
  try {
    const raw = window.localStorage.getItem(PINNED_TOOLS_STORAGE_KEY);
    if (raw === null) return [...DEFAULT_PINNED_TOOL_IDS];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_PINNED_TOOL_IDS];
    const unique: string[] = [];
    for (const v of parsed) {
      if (typeof v === "string" && v.length > 0 && !unique.includes(v)) {
        unique.push(v);
      }
      if (unique.length >= MAX_PINNED_TOOLS) break;
    }
    return unique;
  } catch {
    return [...DEFAULT_PINNED_TOOL_IDS];
  }
}

function persistPinnedToolIds(ids: readonly string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PINNED_TOOLS_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

interface ToolUsageState {
  usedToolIds: ReadonlySet<string>;
  pinnedToolIds: readonly string[];
  markToolUsed: (toolId: string) => void;
  togglePinnedTool: (toolId: string) => boolean;
}

export const useToolUsageStore = create<ToolUsageState>((set, get) => ({
  usedToolIds: loadUsedToolIds(),
  pinnedToolIds: loadPinnedToolIds(),

  markToolUsed: (toolId) => {
    const normalized = String(toolId || "").trim();
    if (!normalized) {
      return;
    }
    const current = get().usedToolIds;
    if (current.has(normalized)) {
      return;
    }
    const next = new Set(current);
    next.add(normalized);
    persistUsedToolIds(next);
    set({ usedToolIds: next });
  },

  togglePinnedTool: (toolId) => {
    const normalized = String(toolId || "").trim();
    if (!normalized) return false;
    const current = get().pinnedToolIds;
    const exists = current.includes(normalized);
    let next: string[];
    if (exists) {
      next = current.filter((id) => id !== normalized);
    } else {
      next = [normalized, ...current].slice(0, MAX_PINNED_TOOLS);
    }
    persistPinnedToolIds(next);
    set({ pinnedToolIds: next });
    return !exists;
  }
}));
