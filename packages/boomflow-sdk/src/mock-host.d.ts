import type {
  BoomFlowClient,
  CreateBoomFlowClientOptions,
  DocumentLike,
  EdaBridgeSession,
  EdaContextSnapshot,
  EdaEvent,
  HotkeyEvent,
  InvokeCommandOptions,
  InvokeResult,
  MessageWindowLike,
  NetFetchResponse,
  OpenFileDialogOptions,
  OpenFileDialogResult,
  PickEvent,
  PlanResult,
  RequestApplyResult,
  SaveFileDialogOptions,
  SaveFileDialogResult,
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
  locale?: string;
  channelToken?: string;
  mountGeneration?: number;
  boardIr?: Record<string, unknown>;
  schematicIr?: Record<string, unknown>;
  edaContext?: EdaContextSnapshot;
  edaSessions?: EdaBridgeSession[];
  theme?: ThemeSnapshot;
  storageQuotaBytes?: number;
  initialStorage?: Record<string, unknown>;
  initialFiles?: Record<string, string>;
  initialClipboard?: string;
  planHandler?: (
    commandId: string,
    args: Record<string, unknown>,
    context: MockHostPlanContext
  ) => Promise<PlanResult> | PlanResult;
  applyHandler?: (
    planId: string,
    options: { operationId?: string }
  ) => Promise<RequestApplyResult> | RequestApplyResult;
  invokeHandler?: (
    commandId: string,
    args: Record<string, unknown>,
    context: MockHostPlanContext & { options: InvokeCommandOptions }
  ) => Promise<InvokeResult> | InvokeResult;
  openFileHandler?: (
    options: OpenFileDialogOptions
  ) => Promise<OpenFileDialogResult> | OpenFileDialogResult;
  saveFileHandler?: (
    options: SaveFileDialogOptions
  ) => Promise<SaveFileDialogResult> | SaveFileDialogResult;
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

export interface MockHostToastEntry {
  level: string;
  message: string;
  description?: string;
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
    locale?: string;
    edaContext?: EdaContextSnapshot;
  }): void;
  setTheme(nextTheme: ThemeSnapshot): void;
  setLocale(nextLocale: string): void;
  emitEdaEvent(event: EdaEvent): void;
  emitPickEvent(pick: PickEvent): void;
  emitHotkeyEvent(hotkey: Partial<HotkeyEvent> & { action: string; shortcut: string }): void;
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
  getToasts(): MockHostToastEntry[];
  getStorageSnapshot(): Record<string, unknown>;
  getStorageUsage(): StorageUsage;
  getStats(): MockHostStats;
  destroy(): void;
}

export declare function createMockDocument(): MockDocument;
export declare function createMockHost(options?: CreateMockHostOptions): MockHost;
export default createMockHost;
