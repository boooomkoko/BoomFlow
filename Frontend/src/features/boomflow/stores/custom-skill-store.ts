import { create } from "zustand";
import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import type {
  CustomSkillEntry,
  SkillHostLaunchMode,
  SkillHostResponse,
  VirtualFormInstance,
  VirtualFormSchema
} from "@/features/boomflow/types";

export type SkillFormLayoutMode = "classic" | "flow";

export interface SkillSessionLogEntry {
  id: string;
  time: string;
  level: "info" | "warn" | "error" | "ok";
  message: string;
}

interface CustomSkillStoreState {
  skills: CustomSkillEntry[];
  loaded: boolean;
  loadingList: boolean;
  selectedSkillId: string | null;
  runningSkillId: string | null;
  activeForms: VirtualFormInstance[];
  activeFormId: string | null;
  previewSchema: VirtualFormSchema | null;
  layoutMode: SkillFormLayoutMode;
  lastLaunchMode: SkillHostLaunchMode | null;
  lastLaunchedCommand: string | null;
  lastElapsedMs: number | null;
  lastError: string | null;
  sessionLogs: SkillSessionLogEntry[];

  refreshSkills: () => Promise<CustomSkillEntry[]>;
  setSkills: (skills: CustomSkillEntry[]) => void;
  selectSkill: (skillId: string | null) => void;
  applyHostResponse: (resp: SkillHostResponse, skillId?: string | null) => void;
  setActiveFormId: (formId: string | null) => void;
  setPreviewSchema: (schema: VirtualFormSchema | null, skillId?: string | null) => void;
  setLayoutMode: (mode: SkillFormLayoutMode) => void;
  setLastError: (error: string | null, skillId?: string | null) => void;
  clearSession: () => void;
  appendLog: (level: SkillSessionLogEntry["level"], message: string) => void;
  clearLogs: () => void;
}

function nowTimeStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const useCustomSkillStore = create<CustomSkillStoreState>((set, get) => ({
  skills: [],
  loaded: false,
  loadingList: false,
  selectedSkillId: null,
  runningSkillId: null,
  activeForms: [],
  activeFormId: null,
  previewSchema: null,
  layoutMode: "classic",
  lastLaunchMode: null,
  lastLaunchedCommand: null,
  lastElapsedMs: null,
  lastError: null,
  sessionLogs: [],

  refreshSkills: async () => {
    set({ loadingList: true });
    try {
      const list = await boomflowApi.customSkillList();
      const prevSelected = get().selectedSkillId;
      const nextSelected =
        prevSelected && list.some((item) => item.id === prevSelected)
          ? prevSelected
          : list[0]?.id ?? null;
      set({
        skills: list,
        loaded: true,
        loadingList: false,
        selectedSkillId: nextSelected
      });
      return list;
    } catch {
      set({ loaded: true, loadingList: false });
      return get().skills;
    }
  },

  setSkills: (skills) => {
    const prevSelected = get().selectedSkillId;
    const nextSelected =
      prevSelected && skills.some((item) => item.id === prevSelected)
        ? prevSelected
        : skills[0]?.id ?? null;
    set({ skills, loaded: true, selectedSkillId: nextSelected });
  },

  selectSkill: (skillId) => {
    set({ selectedSkillId: skillId });
  },

  applyHostResponse: (resp, skillId) => {
    const openForms = resp.forms.filter((f) => !f.closed && f.displayed);
    const nextActiveId =
      resp.activeFormId && openForms.some((f) => f.formId === resp.activeFormId)
        ? resp.activeFormId
        : openForms[openForms.length - 1]?.formId ?? null;

    const newLogs: SkillSessionLogEntry[] = [];
    for (const notice of resp.notices) {
      if (notice.message.trim()) {
        newLogs.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          time: nowTimeStr(),
          level: notice.level === "warn" ? "warn" : notice.level === "error" ? "error" : "info",
          message: notice.message
        });
      }
    }
    if (resp.error) {
      newLogs.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        time: nowTimeStr(),
        level: "error",
        message: resp.error
      });
    }

    set((state) => ({
      runningSkillId: skillId !== undefined ? skillId : state.runningSkillId,
      activeForms: openForms,
      activeFormId: nextActiveId,
      previewSchema: null,
      lastLaunchMode: resp.launchMode ?? state.lastLaunchMode,
      lastLaunchedCommand: resp.launchedCommand ?? state.lastLaunchedCommand,
      lastElapsedMs: resp.elapsedMs,
      lastError: resp.passwordStatus ? null : resp.error ?? null,
      sessionLogs: [...state.sessionLogs, ...newLogs].slice(-80)
    }));
  },

  setActiveFormId: (formId) => set({ activeFormId: formId }),
  setPreviewSchema: (schema, skillId) =>
    set((state) => ({
      previewSchema: schema,
      runningSkillId: skillId !== undefined ? skillId : state.runningSkillId
    })),
  setLayoutMode: (mode) => set({ layoutMode: mode }),
  setLastError: (error, skillId) =>
    set((state) => ({
      lastError: error,
      runningSkillId: skillId !== undefined ? skillId : state.runningSkillId
    })),
  clearSession: () =>
    set({
      runningSkillId: null,
      activeForms: [],
      activeFormId: null,
      previewSchema: null,
      lastLaunchMode: null,
      lastLaunchedCommand: null,
      lastElapsedMs: null,
      lastError: null
    }),
  appendLog: (level, message) =>
    set((state) => ({
      sessionLogs: [
        ...state.sessionLogs,
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          time: nowTimeStr(),
          level,
          message
        }
      ].slice(-80)
    })),
  clearLogs: () => set({ sessionLogs: [] })
}));
