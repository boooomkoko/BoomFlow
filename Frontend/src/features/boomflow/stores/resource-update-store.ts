import { create } from "zustand";

import { boomflowApi } from "@/features/boomflow/api/boomflow-api";
import { useAppStore } from "@/features/boomflow/store";
import type { ResourceUpdateStatus, ResolvedError } from "@/features/boomflow/types";
import { resolveError } from "@/features/boomflow/utils";

interface ResourceUpdateState {
  resourceUpdateStatus: ResourceUpdateStatus | null;
  resourceUpdateBusy: boolean;
  antivirusErrorSeq: number;
  setResourceUpdateStatus: (status: ResourceUpdateStatus | null) => void;
  loadResourceUpdateStatus: () => Promise<void>;
  checkForResourceUpdates: () => Promise<void>;
  downloadResourceUpdate: () => Promise<void>;
  applyResourceUpdate: () => Promise<void>;
}

export function isAntivirusBlockedUpdateError(
  status: ResourceUpdateStatus | null | undefined
): boolean {
  if (!status || status.phase !== "error") {
    return false;
  }
  if (status.reason === "antivirus-blocked") {
    return true;
  }
  const detail = String(status.lastError || "");
  if (!detail) {
    return false;
  }
  const lower = detail.toLowerCase();
  return (
    lower.includes("os error 225") ||
    lower.includes("os error 226") ||
    lower.includes("contains a virus") ||
    lower.includes("potentially unwanted software") ||
    detail.includes("包含病毒") ||
    detail.includes("潜在的垃圾软件")
  );
}

function applyStatusUpdate(
  prev: ResourceUpdateState,
  nextStatus: ResourceUpdateStatus | null
): Partial<ResourceUpdateState> {
  const wasBlocked = isAntivirusBlockedUpdateError(prev.resourceUpdateStatus);
  const nowBlocked = isAntivirusBlockedUpdateError(nextStatus);
  return {
    resourceUpdateStatus: nextStatus,
    antivirusErrorSeq:
      !wasBlocked && nowBlocked ? prev.antivirusErrorSeq + 1 : prev.antivirusErrorSeq,
  };
}

let latestStatusSeq = 0;

function logResourceUpdateError(error: ResolvedError): void {
  const { appendLog } = useAppStore.getState();
  appendLog(`[error][${error.code}] ${error.message}`);
  if (error.detail) appendLog(`[error-detail] ${error.detail}`);
}

async function runResourceUpdateAction(
  set: (
    partial:
      | Partial<ResourceUpdateState>
      | ((state: ResourceUpdateState) => Partial<ResourceUpdateState>)
  ) => void,
  fallbackCode: string,
  action: () => Promise<ResourceUpdateStatus>
): Promise<void> {
  const { bridgeAvailable } = useAppStore.getState();
  if (!bridgeAvailable) {
    return;
  }

  set({ resourceUpdateBusy: true });
  const seqBefore = latestStatusSeq;
  try {
    const status = await action();
    if (latestStatusSeq === seqBefore) {
      latestStatusSeq += 1;
      set((prev) => applyStatusUpdate(prev, status));
    }
  } catch (error) {
    logResourceUpdateError(resolveError(error, fallbackCode));
  } finally {
    set({ resourceUpdateBusy: false });
  }
}

export const useResourceUpdateStore = create<ResourceUpdateState>((set) => ({
  resourceUpdateStatus: null,
  resourceUpdateBusy: false,
  antivirusErrorSeq: 0,

  setResourceUpdateStatus: (status) => {
    latestStatusSeq += 1;
    set((prev) => applyStatusUpdate(prev, status));
  },

  loadResourceUpdateStatus: async () => {
    const { bridgeAvailable } = useAppStore.getState();
    if (!bridgeAvailable) {
      return;
    }
    const seqBefore = latestStatusSeq;
    try {
      const status = await boomflowApi.getResourceUpdateStatus();
      if (latestStatusSeq === seqBefore) {
        latestStatusSeq += 1;
        set((prev) => applyStatusUpdate(prev, status));
      }
    } catch (error) {
      logResourceUpdateError(resolveError(error, "RESOURCE_UPDATE_STATUS_ERROR"));
    }
  },

  checkForResourceUpdates: async () => {
    await runResourceUpdateAction(
      set,
      "RESOURCE_UPDATE_CHECK_ERROR",
      () => boomflowApi.checkForResourceUpdates()
    );
  },

  downloadResourceUpdate: async () => {
    await runResourceUpdateAction(
      set,
      "RESOURCE_UPDATE_DOWNLOAD_ERROR",
      () => boomflowApi.downloadResourceUpdate()
    );
  },

  applyResourceUpdate: async () => {
    await runResourceUpdateAction(
      set,
      "RESOURCE_UPDATE_APPLY_ERROR",
      () => boomflowApi.applyResourceUpdate()
    );
  }
}));
