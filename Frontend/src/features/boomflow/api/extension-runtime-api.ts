import { open, save } from "@tauri-apps/plugin-dialog";
import { bindApiMethod } from "@/features/boomflow/api/transport";

export type PluginRuntimeKind =
  | "none"
  | "quickjs"
  | "wasm"
  | "skill"
  | "tcl"
  | "process";

export type PluginTrustTier =
  | "official"
  | "verified"
  | "community"
  | "local"
  | "private";

export type PluginRiskLevel = "low" | "medium" | "high" | "critical_opaque";

export type PluginInstallStatus =
  | "installed"
  | "pending_consent"
  | "enabled"
  | "suspended"
  | "disabled"
  | "revoked";

export interface PluginStoragePathsDto {
  rootDir: string;
  pluginsDir: string;
  dataDir: string;
  dropboxDir: string;
  storageMode: string;
  isAsciiSafe: boolean;
  securityVerified: boolean;
  warnings: string[];
}

export interface SandboxEngineStatusDto {
  runtime: PluginRuntimeKind;
  engineName: string;
  priority: "primary" | "reserved" | string;
  enabled: boolean;
  notes: string;
}

export interface PluginDiagnosticDto {
  code: string;
  severity: "error" | "warning" | "info";
  file?: string;
  line?: number;
  message: string;
  fix?: string;
  docs?: string;
}

export interface PluginScanReportDto {
  diagnostics: PluginDiagnosticDto[];
  inferredPermissions: string[];
  riskLevel: PluginRiskLevel;
  isOpaque: boolean;
  isAsciiClean: boolean;
  ok: boolean;
}

export interface PluginLocalizedTextDto {
  zh?: string;
  en?: string;
}

export interface PluginCommandContributionDto {
  id: string;
  title: PluginLocalizedTextDto | string;
  description?: PluginLocalizedTextDto | string;
  host: "allegro" | "capture" | "standalone" | string;
  runtime: PluginRuntimeKind;
  execution: "managed" | "native" | string;
  entry?: string | null;
  function?: string | null;
  nativeCommand?: string | null;
  paramsSchema?: string | null;
  transaction?: string | null;
  backup?: string | null;
  timeoutMs?: number | null;
  mcp?: {
    expose?: boolean;
    requiresConfirm?: boolean;
    description?: string;
  } | null;
}

export interface PluginSurfaceLayoutDto {
  flexFill?: boolean;
  fullWidth?: boolean;
  dockedFooter?: boolean;
}

export interface PluginSurfaceContributionDto {
  id: string;
  type: "tool-page" | "slot" | "headless" | string;
  renderer: "declarative" | "webui" | "none" | string;
  title?: PluginLocalizedTextDto | string;
  icon?: string | null;
  category?: string | null;
  workflowGroup?: string | null;
  searchAliases?: string | null;
  host?: string | null;
  entry?: string | null;
  form?: string | null;
  command?: string | null;
  slot?: string | null;
  layout?: PluginSurfaceLayoutDto | null;
}

export interface PluginHookContributionDto {
  event: string;
  command: string;
  schemaVersion?: number;
  priority?: number;
  timeoutMs?: number;
  mandatory?: boolean;
}

export interface PluginManifestSummaryDto {
  id: string;
  version: string;
  publisher: string;
  displayName: PluginLocalizedTextDto | string;
  description: PluginLocalizedTextDto | string;
  license: string;
  repository?: string | null;
  requiresCapabilities?: string[];
  contributes?: {
    commands?: PluginCommandContributionDto[];
    surfaces?: PluginSurfaceContributionDto[];
    hooks?: PluginHookContributionDto[];
    assets?: Array<{ id: string; slot: string; path: string; label?: PluginLocalizedTextDto | string }>;
  };
}

export interface InstalledPluginRecordDto {
  sourceId: string;
  publisherId: string;
  pluginId: string;
  version: string;
  packageDigest: string;
  manifest: PluginManifestSummaryDto;
  trustTier: PluginTrustTier;
  riskLevel: PluginRiskLevel;
  isOpaque: boolean;
  status: PluginInstallStatus;
  mcpEnabled: boolean;
  consentGrantedAtMs?: number | null;
  installDir: string;
  installedAtMs: number;
  revocationReason?: string | null;
  devSourceDir?: string | null;
}

export interface LocalPluginInspectionDto {
  manifest: PluginManifestSummaryDto;
  packageSha256: string;
  entryCount: number;
  totalBytes: number;
  scan: PluginScanReportDto;
  requiresConsent: boolean;
}

export interface BridgeDiscoveryRecordDto {
  protocolVersion: number;
  authMode: string;
  pipeName: string;
  tcpPort: number;
  bridge: string;
  instanceId: string;
  pid: number;
  designName: string;
  capabilities: string[];
}

export interface RecoveryJournalEntryDto {
  operationId: string;
  requestId: string;
  pluginId: string;
  pluginVersion: string;
  commandId: string;
  host: string;
  sessionId: string;
  status: string;
  updatedAtMs: number;
  detail: string;
}

export interface CrashAttributionRecordDto {
  pluginId: string;
  pluginVersion: string;
  commandId: string;
  host: string;
  tier: "suspected" | "repeatable" | "confirmed";
  occurrenceCount: number;
  lastSeenMs: number;
  reason: string;
}

export interface CatalogSourceDto {
  id: string;
  name: string;
  indexUrl: string;
  fallbackUrl?: string | null;
  publicKey?: string | null;
  enabled: boolean;
  isBuiltin: boolean;
  sourceType: "official" | "local_dir" | "custom_https" | string;
}

export interface MarketplaceItemDto {
  id: string;
  publisher: string;
  publisherId: string;
  version: string;
  displayName: PluginLocalizedTextDto | string;
  description: PluginLocalizedTextDto | string;
  category: string;
  slot?: string | null;
  hosts: string[];
  runtimes: string[];
  trustTier: PluginTrustTier;
  riskLevel: PluginRiskLevel;
  isOpaque: boolean;
  license: string;
  repository?: string | null;
  requiresCapabilities: string[];
  permissions: string[];
  downloadUrl: string;
  fallbackUrls: string[];
  downloadSha256: string;
  sizeBytes: number;
  qualityScore: number;
  tags: string[];
  replaces?: string[];
  sourceId: string;
  sourceName: string;
  installed: boolean;
  installedVersion?: string | null;
  installedStatus?: PluginInstallStatus | null;
  mcpEnabled: boolean;
  updateAvailable: boolean;
  compatible: boolean;
  missingCapabilities: string[];
}

export interface MarketplaceListResponseDto {
  items: MarketplaceItemDto[];
  sources: CatalogSourceDto[];
  safeMode: boolean;
  lastSyncedAtMs?: number | null;
  warnings: string[];
}

export interface RegisteredAssetDto {
  sourceId: string;
  pluginId: string;
  pluginVersion: string;
  assetId: string;
  slot: string;
  label: string;
  sha256: string;
  valid: boolean;
  validationErrors: string[];
  data: unknown;
}

export interface AssetUninstallRefCheckDto {
  pluginId: string;
  activeSlots: string[];
}

export type FormControlType =
  | "text"
  | "number"
  | "number-unit"
  | "select"
  | "toggle"
  | "radio-card"
  | "file"
  | "table"
  | "layer-picker"
  | "net-picker"
  | "refdes-picker"
  | "subclass-picker"
  | "pick-in-canvas"
  | "capture-page-picker";

export type FormPredicateDto =
  | { op: "eq" | "neq" | "in" | "gt" | "gte" | "lt" | "lte"; field: string; value: unknown }
  | { op: "and" | "or"; conditions: FormPredicateDto[] }
  | { op: "not"; condition: FormPredicateDto };

export interface FormSelectOptionDto {
  value: string;
  label: PluginLocalizedTextDto | string;
  description?: PluginLocalizedTextDto | string;
}

export interface FormFieldSpecDto {
  key: string;
  type: FormControlType;
  label: PluginLocalizedTextDto | string;
  description?: PluginLocalizedTextDto | string;
  placeholder?: PluginLocalizedTextDto | string;
  defaultValue?: unknown;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  units?: string[];
  options?: FormSelectOptionDto[];
  pickMode?: "point" | "symbol" | "net" | "refdes" | string;
  visibleWhen?: FormPredicateDto | null;
  disabledWhen?: FormPredicateDto | null;
}

export interface ResultViewSpecDto {
  id: string;
  type: "result-table" | "plan-diff-card" | "log" | "key-value" | string;
  title: PluginLocalizedTextDto | string;
  columns?: Array<{ key: string; label: PluginLocalizedTextDto | string }>;
}

export interface DeclarativeFormSpecDto {
  schemaVersion: number;
  title: PluginLocalizedTextDto | string;
  description?: PluginLocalizedTextDto | string | null;
  commandId: string;
  submitLabel?: PluginLocalizedTextDto | string | null;
  fields: FormFieldSpecDto[];
  resultViews: ResultViewSpecDto[];
}

export interface MutationOpDto {
  op: string;
  objectKey?: string;
  objectKeys?: string[];
  [key: string]: unknown;
}

export interface PluginPlanPreviewRowDto {
  op: string;
  target: string;
  summary: string;
  before?: unknown;
  after?: unknown;
  isWrite: boolean;
}

export interface PluginPlanDto {
  planId: string;
  sessionId: string;
  designIdentity: string;
  documentEpoch: number;
  designRevision: number;
  revisionSource: string;
  snapshotId: string;
  pluginId: string;
  pluginVersion: string;
  pluginDigest: string;
  commandId: string;
  host: string;
  principal: string;
  readSetDigest: string;
  mutationDigest: string;
  expiresAtMs: number;
  recoveryLevel: string;
  hasWrites: boolean;
  operations: MutationOpDto[];
  previewRows: PluginPlanPreviewRowDto[];
  report?: unknown;
  logs: string[];
  warnings: string[];
}

export interface PluginOperationReceiptDto {
  index: number;
  op: string;
  target: string;
  status: string;
  message?: string | null;
}

export interface PluginApplyResultDto {
  operationId: string;
  planId: string;
  status: string;
  appliedCount: number;
  failedCount: number;
  backupPath?: string | null;
  sessionBlocked: boolean;
  receipts: PluginOperationReceiptDto[];
  detail: string;
}

export interface PickStartResultDto {
  pickId: string;
  status: string;
  sessionId: string;
  documentEpoch: number;
  mode: string;
}

export interface RegisteredHookDto {
  pluginId: string;
  pluginVersion: string;
  event: string;
  command: string;
  priority: number;
  timeoutMs: number;
  mandatory: boolean;
  tripped: boolean;
  consecutiveFailures: number;
}

export interface HookExecutionItemDto {
  pluginId: string;
  command: string;
  status: string;
  elapsedMs: number;
  output?: unknown;
  error?: string | null;
}

export interface HookEnrichItemDto {
  sourcePluginId: string;
  label: string;
  value: string;
  badge?: string | null;
  link?: string | null;
}

export interface HookExecutionReportDto {
  event: string;
  blocked: boolean;
  blockReason?: string | null;
  findings: unknown[];
  enrichItems: HookEnrichItemDto[];
  executions: HookExecutionItemDto[];
  warnings: string[];
}

export interface McpToolInfoDto {
  name: string;
  pluginId: string;
  commandId: string;
  description: string;
  requiresConfirm: boolean;
  isBuiltinHelper: boolean;
  execution: string;
}

export interface McpGatewayStatusDto {
  running: boolean;
  pipeName: string;
  pipeListening: boolean;
  httpEnabled: boolean;
  httpBindAddr?: string | null;
  httpPort?: number | null;
  tokenPreview?: string | null;
  proxyExecutableHint: string;
  exposedToolCount: number;
  exportApprovedFields: string[];
  safeMode: boolean;
  lastError?: string | null;
}

export interface VirtualFormDraftDto {
  host: string;
  designName: string;
  capturedAtMs: number;
  draft: unknown;
}

export interface WebUiMountDto {
  sessionNonce: string;
  channelToken: string;
  mountGeneration: number;
  entryUrl: string;
  pluginId: string;
  pluginVersion: string;
  surfaceId: string;
  entryPath: string;
  cspHeader: string;
}

export interface PluginLogEntryDto {
  timestampMs: number;
  level: string;
  pluginId: string;
  source: string;
  message: string;
}

export interface PluginRuntimeOverviewDto {
  safeMode: boolean;
  safeModeReason?: string | null;
  storage?: PluginStoragePathsDto | null;
  storageError?: string | null;
  hostCapabilities: string[];
  sandboxEngines: SandboxEngineStatusDto[];
  plugins: InstalledPluginRecordDto[];
  v2BridgeSessions: BridgeDiscoveryRecordDto[];
  unresolvedOperations: RecoveryJournalEntryDto[];
  crashRecords: CrashAttributionRecordDto[];
  revocationCount: number;
  highestRevocationSerial: number;
}

async function pickBfpkgFileTauri(): Promise<string | null> {
  const selected = await open({
    multiple: false,
    filters: [{ name: "BoomFlow Plugin Package (.bfpkg)", extensions: ["bfpkg", "zip"] }]
  });
  return typeof selected === "string" ? selected : null;
}

async function pickPluginDevDirTauri(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false
  });
  return typeof selected === "string" ? selected : null;
}

export interface WebUiDialogFilterDto {
  name: string;
  extensions: string[];
}

async function pickWebuiOpenFilesTauri(rawOpts?: unknown): Promise<string[] | null> {
  const opts =
    rawOpts && typeof rawOpts === "object"
      ? (rawOpts as { title?: string; multiple?: boolean; filters?: WebUiDialogFilterDto[] })
      : undefined;
  const selected: unknown = await open({
    title: opts?.title,
    multiple: Boolean(opts?.multiple),
    filters: opts?.filters
  });
  if (typeof selected === "string") return [selected];
  if (Array.isArray(selected)) return selected.filter((s): s is string => typeof s === "string");
  return null;
}

async function pickWebuiSaveFileTauri(rawOpts?: unknown): Promise<string | null> {
  const opts =
    rawOpts && typeof rawOpts === "object"
      ? (rawOpts as { title?: string; defaultName?: string; filters?: WebUiDialogFilterDto[] })
      : undefined;
  const selected = await save({
    title: opts?.title,
    defaultPath: opts?.defaultName,
    filters: opts?.filters
  });
  return typeof selected === "string" ? selected : null;
}

export const extensionRuntimeApi = {
  pickBfpkgFile: bindApiMethod<[], string | null>("pickBfpkgFile", {
    tauriFallback: pickBfpkgFileTauri,
    useFallback: true,
    fallbackValue: null
  }),
  pickPluginDevDir: bindApiMethod<[], string | null>("pickPluginDevDir", {
    tauriFallback: pickPluginDevDirTauri,
    useFallback: true,
    fallbackValue: null
  }),
  pickWebuiOpenFiles: bindApiMethod<
    [{ title?: string; multiple?: boolean; filters?: WebUiDialogFilterDto[] }?],
    string[] | null
  >("pickWebuiOpenFiles", {
    tauriFallback: pickWebuiOpenFilesTauri,
    useFallback: true,
    fallbackValue: null
  }),
  pickWebuiSaveFile: bindApiMethod<
    [{ title?: string; defaultName?: string; filters?: WebUiDialogFilterDto[] }?],
    string | null
  >("pickWebuiSaveFile", {
    tauriFallback: pickWebuiSaveFileTauri,
    useFallback: true,
    fallbackValue: null
  }),
  pluginGetRuntimeOverview: bindApiMethod<[], PluginRuntimeOverviewDto>(
    "pluginGetRuntimeOverview",
    { command: "plugin_get_runtime_overview" }
  ),
  pluginSetSafeMode: bindApiMethod<
    [{ enabled: boolean; reason?: string }],
    PluginRuntimeOverviewDto
  >("pluginSetSafeMode", {
    command: "plugin_set_safe_mode",
    argKey: "payload"
  }),
  pluginRestartInSafeMode: bindApiMethod<[], void>("pluginRestartInSafeMode", {
    command: "plugin_restart_in_safe_mode"
  }),
  pluginInspectLocalBfpkg: bindApiMethod<[{ path: string }], LocalPluginInspectionDto>(
    "pluginInspectLocalBfpkg",
    { command: "plugin_inspect_local_bfpkg", argKey: "payload" }
  ),
  pluginInstallLocalBfpkg: bindApiMethod<[{ path: string }], InstalledPluginRecordDto>(
    "pluginInstallLocalBfpkg",
    { command: "plugin_install_local_bfpkg", argKey: "payload" }
  ),
  pluginEnable: bindApiMethod<
    [{ pluginId: string; consentConfirmed: boolean }],
    InstalledPluginRecordDto
  >("pluginEnable", {
    command: "plugin_enable",
    argKey: "payload"
  }),
  pluginDisable: bindApiMethod<
    [{ pluginId: string }],
    { plugin: InstalledPluginRecordDto; needsEdaRestart: boolean }
  >("pluginDisable", {
    command: "plugin_disable",
    argKey: "payload"
  }),
  pluginSetMcpExposure: bindApiMethod<
    [{ pluginId: string; enabled: boolean }],
    InstalledPluginRecordDto
  >("pluginSetMcpExposure", {
    command: "plugin_set_mcp_exposure",
    argKey: "payload"
  }),
  pluginUninstall: bindApiMethod<[{ pluginId: string; deleteData: boolean }], boolean>(
    "pluginUninstall",
    { command: "plugin_uninstall", argKey: "payload" }
  ),
  pluginReconcileOperation: bindApiMethod<
    [
      {
        operationId: string;
        targetStatus: "committed" | "rolled_back" | "failed" | "partial";
        reason?: string;
        pipeName?: string;
        dropQueued?: boolean;
      }
    ],
    unknown
  >("pluginReconcileOperation", {
    command: "plugin_reconcile_operation",
    argKey: "payload"
  }),
  pluginMarketplaceList: bindApiMethod<
    [{ query?: string; category?: string; sourceId?: string }?],
    MarketplaceListResponseDto
  >("pluginMarketplaceList", {
    command: "plugin_marketplace_list",
    argKey: "payload"
  }),
  pluginMarketplaceRefresh: bindApiMethod<
    [{ sourceId?: string }?],
    MarketplaceListResponseDto
  >("pluginMarketplaceRefresh", {
    command: "plugin_marketplace_refresh",
    argKey: "payload"
  }),
  pluginMarketplaceInstall: bindApiMethod<
    [
      {
        sourceId: string;
        pluginId: string;
        version: string;
        consentConfirmed: boolean;
      }
    ],
    InstalledPluginRecordDto
  >("pluginMarketplaceInstall", {
    command: "plugin_marketplace_install",
    argKey: "payload"
  }),
  pluginMarketplaceAddSource: bindApiMethod<
    [{ name: string; indexUrl: string; fallbackUrl?: string; publicKey?: string }],
    CatalogSourceDto
  >("pluginMarketplaceAddSource", {
    command: "plugin_marketplace_add_source",
    argKey: "payload"
  }),
  pluginMarketplaceRemoveSource: bindApiMethod<[{ sourceId: string }], boolean>(
    "pluginMarketplaceRemoveSource",
    {
      command: "plugin_marketplace_remove_source",
      argKey: "payload"
    }
  ),
  pluginMarketplaceSetSourceEnabled: bindApiMethod<
    [{ sourceId: string; enabled: boolean }],
    CatalogSourceDto
  >("pluginMarketplaceSetSourceEnabled", {
    command: "plugin_marketplace_set_source_enabled",
    argKey: "payload"
  }),
  pluginAssetsList: bindApiMethod<[{ slot?: string }?], RegisteredAssetDto[]>(
    "pluginAssetsList",
    {
      command: "plugin_assets_list",
      argKey: "payload"
    }
  ),
  pluginAssetsCheckUninstallRefs: bindApiMethod<
    [{ pluginId: string }],
    AssetUninstallRefCheckDto
  >("pluginAssetsCheckUninstallRefs", {
    command: "plugin_assets_check_uninstall_refs",
    argKey: "payload"
  }),
  pluginInvokeCommand: bindApiMethod<
    [
      {
        pluginId: string;
        commandId: string;
        args?: unknown;
        operationId?: string;
        expectedDesign?: string;
        documentEpoch?: number;
        targetPipeName?: string;
      }
    ],
    {
      operationId: string;
      requestId: string;
      status: string;
      response: unknown;
      sessionBlocked: boolean;
    }
  >("pluginInvokeCommand", {
    command: "plugin_invoke_command",
    argKey: "payload"
  }),
  pluginReadFormSpec: bindApiMethod<
    [{ pluginId: string; formPath?: string; commandId?: string }],
    DeclarativeFormSpecDto | null
  >("pluginReadFormSpec", {
    command: "plugin_read_form_spec",
    argKey: "payload"
  }),
  pluginPlanCommand: bindApiMethod<
    [
      {
        pluginId: string;
        commandId: string;
        args?: unknown;
        irOverride?: unknown;
        targetPipeName?: string;
      }
    ],
    PluginPlanDto
  >("pluginPlanCommand", {
    command: "plugin_plan_command",
    argKey: "payload"
  }),
  pluginApplyPlan: bindApiMethod<
    [{ planId: string; confirmPlanDigest: string; operationId?: string }],
    PluginApplyResultDto
  >("pluginApplyPlan", {
    command: "plugin_apply_plan",
    argKey: "payload"
  }),
  pluginDiscardPlan: bindApiMethod<[{ planId: string }], boolean>("pluginDiscardPlan", {
    command: "plugin_discard_plan",
    argKey: "payload"
  }),
  pluginStartPick: bindApiMethod<
    [{ pluginId: string; mode: string; prompt?: string; targetPipeName?: string }],
    PickStartResultDto
  >("pluginStartPick", {
    command: "plugin_start_pick",
    argKey: "payload"
  }),
  pluginCancelPick: bindApiMethod<[{ pickId: string }], boolean>("pluginCancelPick", {
    command: "plugin_cancel_pick",
    argKey: "payload"
  }),
  pluginListHooks: bindApiMethod<[{ event?: string }?], RegisteredHookDto[]>(
    "pluginListHooks",
    {
      command: "plugin_list_hooks",
      argKey: "payload"
    }
  ),
  pluginTriggerHooks: bindApiMethod<
    [{ event: string; payload?: unknown; irOverride?: unknown; operationId?: string }],
    HookExecutionReportDto
  >("pluginTriggerHooks", {
    command: "plugin_trigger_hooks",
    argKey: "payload"
  }),
  pluginMcpStatus: bindApiMethod<[], McpGatewayStatusDto>("pluginMcpStatus", {
    command: "plugin_mcp_status"
  }),
  pluginMcpConfigure: bindApiMethod<
    [
      {
        httpEnabled?: boolean;
        httpPort?: number;
        exportApprovedFields?: string[];
      }
    ],
    McpGatewayStatusDto
  >("pluginMcpConfigure", {
    command: "plugin_mcp_configure",
    argKey: "payload"
  }),
  pluginMcpRotateToken: bindApiMethod<[], { token: string; status: McpGatewayStatusDto }>(
    "pluginMcpRotateToken",
    {
      command: "plugin_mcp_rotate_token"
    }
  ),
  pluginMcpListTools: bindApiMethod<[], McpToolInfoDto[]>("pluginMcpListTools", {
    command: "plugin_mcp_list_tools"
  }),
  pluginExportDraft: bindApiMethod<
    [{ host: string; pluginId?: string; targetPipeName?: string }],
    VirtualFormDraftDto
  >("pluginExportDraft", {
    command: "plugin_export_draft",
    argKey: "payload"
  }),
  pluginWebuiMount: bindApiMethod<
    [{ pluginId: string; surfaceId?: string }],
    WebUiMountDto
  >("pluginWebuiMount", {
    command: "plugin_webui_mount",
    argKey: "payload"
  }),
  pluginWebuiUnmount: bindApiMethod<[{ sessionNonce: string }], boolean>(
    "pluginWebuiUnmount",
    {
      command: "plugin_webui_unmount",
      argKey: "payload"
    }
  ),
  pluginWebuiRpc: bindApiMethod<
    [
      {
        sessionNonce: string;
        channelToken: string;
        mountGeneration: number;
        method: string;
        params?: unknown;
      }
    ],
    unknown
  >("pluginWebuiRpc", {
    command: "plugin_webui_rpc",
    argKey: "payload"
  }),
  pluginGetLogs: bindApiMethod<[{ pluginId?: string }?], PluginLogEntryDto[]>(
    "pluginGetLogs",
    {
      command: "plugin_get_logs",
      argKey: "payload"
    }
  ),
  pluginHighlightItems: bindApiMethod<
    [
      {
        pluginId: string;
        host: string;
        objectKeys: string[];
        color?: string;
        zoom?: boolean;
        targetPipeName?: string;
      }
    ],
    PluginApplyResultDto
  >("pluginHighlightItems", {
    command: "plugin_highlight_items",
    argKey: "payload"
  }),
  pluginCancelCommand: bindApiMethod<
    [{ pluginId: string; operationId?: string; requestId?: string }],
    { cancelled: boolean; cancelledCount: number; requestIds: string[] }
  >("pluginCancelCommand", {
    command: "plugin_cancel_command",
    argKey: "payload"
  }),
  pluginWebuiReadPickedFiles: bindApiMethod<
    [
      {
        sessionNonce: string;
        channelToken: string;
        mountGeneration: number;
        paths: string[];
        readContent?: boolean;
        encoding?: string;
      }
    ],
    {
      canceled: boolean;
      files: Array<{
        name: string;
        path: string;
        sizeBytes: number;
        encoding?: string;
        content?: string;
      }>;
    }
  >("pluginWebuiReadPickedFiles", {
    command: "plugin_webui_read_picked_files",
    argKey: "payload"
  }),
  pluginWebuiSaveDialogFile: bindApiMethod<
    [
      {
        sessionNonce: string;
        channelToken: string;
        mountGeneration: number;
        path: string;
        content: string;
        encoding?: string;
      }
    ],
    { canceled: boolean; path: string | null; bytesWritten: number }
  >("pluginWebuiSaveDialogFile", {
    command: "plugin_webui_save_dialog_file",
    argKey: "payload"
  }),
  pluginInstallDevDir: bindApiMethod<[{ path: string }], InstalledPluginRecordDto>(
    "pluginInstallDevDir",
    {
      command: "plugin_install_dev_dir",
      argKey: "payload"
    }
  ),
  pluginReloadDevDir: bindApiMethod<
    [{ pluginId: string }],
    { plugin: InstalledPluginRecordDto; requiresConsent: boolean }
  >("pluginReloadDevDir", {
    command: "plugin_reload_dev_dir",
    argKey: "payload"
  })
};
