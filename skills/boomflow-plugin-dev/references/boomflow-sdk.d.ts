export interface ThemeSnapshot {
  mode: "dark" | "light";
  styleClass: string;
  vars: Record<string, string>;
}

export interface HandshakeInfo {
  pluginId: string | null;
  pluginVersion: string | null;
  surfaceId: string | null;
  mountGeneration: number;
  theme: ThemeSnapshot | null;
}

export interface HostInfo {
  pluginId: string;
  pluginVersion: string;
  surfaceId?: string;
  hostVersion: string;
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
  operations: Array<Record<string, unknown>>;
  report?: Record<string, unknown>;
  logs?: string[];
  warnings?: string[];
  [key: string]: unknown;
}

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
  };

  theme: {
    get(): ThemeSnapshot | null;
    onChange(listener: (theme: ThemeSnapshot) => void): () => void;
  };

  storage: {
    get<T = unknown>(key: string): Promise<T | null>;
    set(key: string, value: unknown): Promise<StorageSetResult>;
    delete(key: string): Promise<StorageDeleteResult>;
    list(): Promise<string[]>;
    usage(): Promise<StorageUsage>;
  };

  ir: {
    getBoard<T = Record<string, unknown>>(projections?: string[]): Promise<T>;
    getSchematic<T = Record<string, unknown>>(projections?: string[]): Promise<T>;
  };

  command: {
    plan<T = PlanResult>(commandId: string, args?: Record<string, unknown>): Promise<T>;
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
