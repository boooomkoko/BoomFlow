import type {
  BoomFlowClient,
  CreateBoomFlowClientOptions,
  DocumentLike,
  MessageWindowLike,
  NetFetchResponse,
  PlanResult,
  StorageUsage,
  ThemeSnapshot,
} from "./index.js";

export interface MockHostPlanContext {
  pluginId: string;
  pluginVersion: string;
  boardIr: Record<string, unknown>;
  schematicIr: Record<string, unknown>;
}

export interface CreateMockHostOptions {
  pluginId?: string;
  pluginVersion?: string;
  surfaceId?: string;
  hostVersion?: string;
  channelToken?: string;
  mountGeneration?: number;
  boardIr?: Record<string, unknown>;
  schematicIr?: Record<string, unknown>;
  theme?: ThemeSnapshot;
  storageQuotaBytes?: number;
  initialStorage?: Record<string, unknown>;
  planHandler?: (
    commandId: string,
    args: Record<string, unknown>,
    context: MockHostPlanContext
  ) => Promise<PlanResult> | PlanResult;
  fetchHandler?: (
    url: string,
    params: Record<string, unknown>
  ) => Promise<NetFetchResponse> | NetFetchResponse;
}

export interface MockDocument extends DocumentLike {
  getClasses(): string[];
  getCssVar(name: string): string;
  getAllCssVars(): Record<string, string>;
  getAttribute(name: string): string | null;
}

export interface MockHostLogEntry {
  level: string;
  message: string;
  details?: unknown;
  timestampMs: number;
}

export interface MockHostStats {
  readyReceived: number;
  rpcHandled: number;
  hostRejectedCount: number;
}

export interface MockHost {
  readonly hostWindow: MessageWindowLike;
  readonly pluginWindow: MessageWindowLike;
  readonly channelToken: string;
  readonly mountGeneration: number;
  createClient(options?: Omit<CreateBoomFlowClientOptions, "selfWindow" | "targetWindow">): {
    client: BoomFlowClient;
    document: MockDocument;
  };
  sendInit(overrides?: {
    channelToken?: string;
    mountGeneration?: number;
    theme?: ThemeSnapshot;
  }): void;
  setTheme(nextTheme: ThemeSnapshot): void;
  setBoardIr(nextBoardIr: Record<string, unknown>): void;
  setSchematicIr(nextSchematicIr: Record<string, unknown>): void;
  remount(options?: { channelToken?: string; theme?: ThemeSnapshot }): {
    channelToken: string;
    mountGeneration: number;
  };
  injectSpoofedMessage(
    payload: Record<string, unknown>,
    options?: { source?: unknown; origin?: string }
  ): void;
  sendRawFromPlugin(payload: Record<string, unknown>): void;
  getLogs(): MockHostLogEntry[];
  getStorageSnapshot(): Record<string, unknown>;
  getStorageUsage(): StorageUsage;
  getStats(): MockHostStats;
  destroy(): void;
}

export declare function createMockDocument(): MockDocument;
export declare function createMockHost(options?: CreateMockHostOptions): MockHost;
export default createMockHost;
