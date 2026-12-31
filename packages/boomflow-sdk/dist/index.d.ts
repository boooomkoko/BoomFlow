export interface ThemeSnapshot {
  mode: "dark" | "light";
  styleClass: string;
  vars: Record<string, string>;
}

export interface EdaContextSnapshot {
  allegroReady: boolean;
  captureReady: boolean;
  allegroDesign: string;
  captureDesign: string;
}

export interface EdaEvent {
  host: "allegro" | "capture" | "host" | string;
  event: string;
  ts: number;
  instanceId?: string;
  payload: Record<string, unknown>;
}

export interface PickEvent {
  pluginId: string;
  pickId: string;
  sessionId: string;
  mode: string;
  documentEpoch: number;
  status: "picked" | "cancelled" | string;
  event: string;
  data: unknown;
}

export interface HandshakeInfo {
  pluginId: string | null;
  pluginVersion: string | null;
  surfaceId: string | null;
  mountGeneration: number;
  theme: ThemeSnapshot | null;
  locale: string | null;
  edaContext: EdaContextSnapshot | null;
}

export interface HostInfo {
  pluginId: string;
  pluginVersion: string;
  surfaceId?: string;
  hostVersion: string;
  locale?: string;
  platform?: string;
  capabilities?: string[];
  [key: string]: unknown;
}

export interface StorageUsage {
  usedBytes: number;
  quotaBytes: number;
  keyCount: number;
  remainingBytes: number;
}

export interface StorageSetResult {
  ok: boolean;
  key: string;
  usedBytes: number;
  quotaBytes: number;
}

export interface StorageDeleteResult {
  deleted: boolean;
  usedBytes: number;
  quotaBytes: number;
}

export interface NetFetchOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string | null;
  timeoutMs?: number;
}

export interface NetFetchResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: string;
}

export interface PlanResult {
  planId?: string;
  commandId: string;
  snapshotId?: string;
  hasWrites?: boolean;
  mutationDigest?: string;
  operations: Array<Record<string, unknown>>;
  report?: Record<string, unknown>;
  logs?: string[];
  warnings?: string[];
  [key: string]: unknown;
}

export interface ApplyPlanOptions {
  operationId?: string;
  timeoutMs?: number;
}

export interface RequestApplyResult {
  approved: boolean;
  status: string;
  result: Record<string, unknown> | null;
}

export interface InvokeCommandOptions {
  operationId?: string;
  expectedDesign?: string;
  documentEpoch?: number;
  targetPipeName?: string;
  timeoutMs?: number;
}

export interface InvokeResult<T = unknown> {
  operationId: string;
  requestId: string;
  status:
    | "queued"
    | "dropped"
    | "running"
    | "committing"
    | "committed"
    | "rolled_back"
    | "failed"
    | "partial"
    | "unknown"
    | string;
  response: T;
  sessionBlocked: boolean;
  [key: string]: unknown;
}

export interface CancelCommandResult {
  cancelled: boolean;
  cancelledCount: number;
  requestIds: string[];
}

export interface HighlightOptions {
  host?: "allegro" | "capture";
  color?: string;
  zoom?: boolean;
  targetPipeName?: string;
}

export interface DialogFilter {
  name: string;
  extensions: string[];
}

export interface OpenFileDialogOptions {
  title?: string;
  multiple?: boolean;
  filters?: DialogFilter[];
  readContent?: boolean;
  encoding?: "utf8" | "base64";
  timeoutMs?: number;
}

export interface PickedDialogFile {
  name: string;
  path: string;
  sizeBytes: number;
  encoding?: "utf8" | "base64" | string;
  content?: string;
}

export interface OpenFileDialogResult {
  canceled: boolean;
  files: PickedDialogFile[];
}

export interface SaveFileDialogOptions {
  title?: string;
  defaultName?: string;
  filters?: DialogFilter[];
  content: string;
  encoding?: "utf8" | "base64";
  timeoutMs?: number;
}

export interface SaveFileDialogResult {
  canceled: boolean;
  path: string | null;
  bytesWritten: number;
}

export type ScopedFsScope = "$designDir" | "$pluginData" | "$tempDir";

export interface ScopedFsOptions {
  scope?: ScopedFsScope;
  encoding?: "utf8" | "base64";
  designDir?: string;
}

export interface ScopedFsReadResult {
  scopedPath: string;
  content: string;
  encoding: "utf8" | "base64" | string;
  sizeBytes: number;
}

export interface ScopedFsWriteResult {
  scopedPath: string;
  resolvedPath: string;
  bytesWritten: number;
}

export interface ScopedFsEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAtMs?: number;
}

export interface ScopedFsStat {
  exists: boolean;
  isFile: boolean;
  isDir: boolean;
  sizeBytes: number;
  modifiedAtMs?: number;
  scopedPath: string;
}

export interface EdaBridgeSession {
  host: "allegro" | "capture" | string;
  bridge: string;
  instanceId: string;
  pipeName: string;
  pid: number;
  designName: string;
  protocolVersion: number;
  capabilities: string[];
}

export interface EdaSessionsResponse {
  allegroReady: boolean;
  captureReady: boolean;
  sessions: EdaBridgeSession[];
}

export type PickMode = "point" | "symbol" | "net" | "refdes";

export interface PickStartOptions {
  prompt?: string;
  targetPipeName?: string;
}

export interface PickStartResult {
  pickId: string;
  status: string;
  sessionId: string;
  documentEpoch: number;
  mode: string;
}

export type HotkeyScope = "capture" | "allegro" | "cadence" | "boomflow";

export interface HotkeyBindingInput {
  action: string;
  shortcut: string;
  label?: string;
}

export interface HotkeySyncOptions {
  enabled: boolean;
  scope?: HotkeyScope;
  includeBoomflow?: boolean;
  bindings: HotkeyBindingInput[];
}

export interface HotkeyBinding {
  action: string;
  shortcut: string;
  label?: string;
}

export interface HotkeyConflict {
  action: string;
  shortcut: string;
  owner: string;
}

export interface HotkeyStatus {
  active: boolean;
  supported: boolean;
  paused: boolean;
  scope: HotkeyScope;
  includeBoomflow: boolean;
  boundCount: number;
  bindings: HotkeyBinding[];
  conflicts: HotkeyConflict[];
  warning?: string | null;
}

export interface HotkeyEvent {
  action: string;
  shortcut: string;
  source: "capture" | "allegro" | "boomflow" | string;
  ts: number;
}

export type ToastLevel = "info" | "success" | "warning" | "error";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface MessageWindowLike {
  postMessage(message: unknown, targetOrigin?: string): void;
  addEventListener?(type: "message", listener: (event: MessageEventLike) => void): void;
  removeEventListener?(type: "message", listener: (event: MessageEventLike) => void): void;
  parent?: MessageWindowLike | null;
}

export interface MessageEventLike {
  data: unknown;
  source?: unknown;
  origin?: string;
}

export interface DocumentLike {
  documentElement: {
    classList?: {
      add(...tokens: string[]): void;
      remove(...tokens: string[]): void;
      contains?(token: string): boolean;
      [Symbol.iterator]?(): IterableIterator<string>;
    };
    style?: {
      setProperty(name: string, value: string): void;
      getPropertyValue?(name: string): string;
    };
    setAttribute?(name: string, value: string): void;
  } | null;
}

export interface CreateBoomFlowClientOptions {
  selfWindow?: MessageWindowLike | null;
  targetWindow?: MessageWindowLike | null;
  document?: DocumentLike | null;
  targetOrigin?: string;
  rpcTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  autoSyncTheme?: boolean;
  autoRequestInit?: boolean;
  onSecurityReject?: (info: { reason: string; data: unknown }) => void;
}

export declare class BoomFlowRpcError extends Error {
  readonly code: string;
  readonly detail?: string;
  constructor(code: string, message: string, detail?: string);
}

export interface BoomFlowClient {
  ready(timeoutMs?: number): Promise<HandshakeInfo>;
  rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  isReady(): boolean;
  getSessionInfo(): HandshakeInfo | null;
  getRejectedCount(): number;
  destroy(): void;

  host: {
    info(): Promise<HostInfo>;
    openExternal(url: string): Promise<{ opened: boolean; url: string }>;
    revealInExplorer(path: string, designDir?: string): Promise<{ revealed: boolean; path: string }>;
  };

  theme: {
    get(): ThemeSnapshot | null;
    onChange(listener: (theme: ThemeSnapshot) => void): () => void;
  };

  locale: {
    get(): string | null;
    onChange(listener: (locale: string) => void): () => void;
  };

  ui: {
    toast(level: ToastLevel, message: string, description?: string): Promise<{ shown: boolean }>;
  };

  clipboard: {
    readText(): Promise<string>;
    writeText(text: string): Promise<{ ok: boolean; bytesWritten: number }>;
  };

  storage: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<StorageSetResult>;
    delete(key: string): Promise<StorageDeleteResult>;
    list(): Promise<string[]>;
    usage(): Promise<StorageUsage>;
  };

  dialog: {
    openFile(options?: OpenFileDialogOptions): Promise<OpenFileDialogResult>;
    saveFile(options: SaveFileDialogOptions): Promise<SaveFileDialogResult>;
  };

  fs: {
    readText(path: string, options?: ScopedFsOptions): Promise<ScopedFsReadResult>;
    writeText(path: string, content: string, options?: ScopedFsOptions): Promise<ScopedFsWriteResult>;
    listDir(path?: string, options?: Omit<ScopedFsOptions, "encoding">): Promise<ScopedFsEntry[]>;
    stat(path: string, options?: Omit<ScopedFsOptions, "encoding">): Promise<ScopedFsStat>;
  };

  eda: {
    getSessions(host?: "allegro" | "capture"): Promise<EdaSessionsResponse>;
    getContext(): EdaContextSnapshot | null;
    onEvent(listener: (event: EdaEvent) => void): () => void;
  };

  view: {
    highlight(objectKeys: string[], options?: HighlightOptions): Promise<Record<string, unknown>>;
  };

  pick: {
    start(mode: PickMode, options?: PickStartOptions): Promise<PickStartResult>;
    cancel(pickId: string): Promise<{ cancelled: boolean; pickId: string }>;
    onEvent(listener: (event: PickEvent) => void): () => void;
  };

  hotkey: {
    sync(options: HotkeySyncOptions): Promise<HotkeyStatus>;
    clear(): Promise<HotkeyStatus>;
    setPaused(paused: boolean): Promise<HotkeyStatus>;
    status(): Promise<HotkeyStatus>;
    onTrigger(listener: (event: HotkeyEvent) => void): () => void;
  };

  ir: {
    getBoard<T = Record<string, unknown>>(projections?: string[]): Promise<T>;
    getSchematic<T = Record<string, unknown>>(projections?: string[]): Promise<T>;
  };

  command: {
    plan<T = PlanResult>(commandId: string, args?: Record<string, unknown>): Promise<T>;
    requestApply(planId: string, options?: ApplyPlanOptions): Promise<RequestApplyResult>;
    invoke<T = unknown>(
      commandId: string,
      args?: Record<string, unknown>,
      options?: InvokeCommandOptions
    ): Promise<InvokeResult<T>>;
    cancel(operationOrRequestId?: string): Promise<CancelCommandResult>;
  };

  net: {
    fetch(url: string, options?: NetFetchOptions): Promise<NetFetchResponse>;
  };

  log(level: LogLevel, message: string, details?: unknown): Promise<unknown>;
}

export declare function applyThemeToDocument(
  theme: Partial<ThemeSnapshot> | Record<string, unknown>,
  doc?: DocumentLike | null
): void;

export declare function createBoomFlowClient(
  options?: CreateBoomFlowClientOptions
): BoomFlowClient;

export declare const bf: BoomFlowClient;
export default bf;
