import type { Dispatch, SetStateAction } from "react";
import type {
  QuickExportContext,
  QuickExportCopperLayer,
  QuickExportDiagnostic,
  QuickExportDrillSpan,
  QuickExportDrillStats,
  QuickExportDxfOptions,
  QuickExportExistingFilm,
  QuickExportFabDrawingOptions,
  QuickExportFabDrawingPayload,
  QuickExportFabDrawingResult,
  QuickExportFileItem,
  QuickExportFilmLayerOverride,
  QuickExportGerberFormatOptions,
  QuickExportHoleGroup,
  QuickExportLogResult,
  QuickExportNamingOptions,
  QuickExportOutlineDetection,
  QuickExportPathPayload,
  QuickExportPdfOptions,
  QuickExportPdfSheet,
  QuickExportPreflight,
  QuickExportProgressEvent,
  QuickExportRunPayload,
  QuickExportRunResult,
  QuickExportRunStats,
  QuickExportSaveIbomPayload,
  QuickExportStackupEntry,
  QuickExportStepStatus,
  QuickExportSteps,
  QuickExportSubclasses
} from "@/features/boomflow/generated";

export type AppView = "home" | "settings" | "tool";
export type ThemeMode = "light" | "dark";
export type SilkMode = "text" | "image" | "logo";
export type SilkPlaceMode = "pick" | "xy";
export type SilkOutputKind = "shape" | "line" | "knockout";
export type SilkStructureMode = "auto" | "lines" | "silhouette" | "artwork" | "tone";
export type SilkTextAlign = "left" | "center" | "right";
export type SilkUnit = "mm" | "mil";
export type FontStyleToggle = "bold" | "italic" | "underline";
export type FontStyleValue = string | FontStyleToggle[] | null | undefined;
export type LogType = "stderr" | "stdout" | "system";
export type StatusDotState = "online" | "offline" | "unknown";
export type AiProvider = "claude" | "openai" | "doubao" | "qwen" | "zhipu" | "custom";
export type CloseAction = "ask" | "tray" | "quit";
export type EdgeHideEdge = "left" | "right" | "top";
export type EdgeHideTrigger = "hover" | "click";
export type EdgeHidePhase = "idle" | "revealed" | "hidden";

export interface EdgeHideStateSnapshot {
  enabled: boolean;
  phase: EdgeHidePhase;
  edge?: EdgeHideEdge | null;
  trigger: EdgeHideTrigger;
  suspended: boolean;
}

export interface AppFormState {
  cadenceRoot: string;
  allegroExe: string;
  captureExe: string;
  aiProvider: AiProvider;
  aiBaseUrl: string;
  aiApiKey: string;
  aiModel: string;
  closeAction: CloseAction;
  pluginMarketplaceEnabled: boolean;
  edgeAutoHide: boolean;
  edgeAutoHideEdges: EdgeHideEdge[];
  edgeAutoHideTrigger: EdgeHideTrigger;
  edgeAutoHideDelayMs: number;
  edgeAutoHideOnlyCompact: boolean;
}

export interface SilkState {
  mode: SilkMode;
  unit: SilkUnit;
  // Text mode
  text: string;
  font: string;
  fontPoints: number | null;
  sizeMm: number;
  customWidthMm: string;
  customHeightMm: string;
  spacingMm: number;
  lineSpacingMm: string;
  align: SilkTextAlign;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  // Image / SVG / Logo mode
  imageWidthMm: number;
  imageHeightMm: number;
  keepRatio: boolean;
  structureMode: SilkStructureMode;
  detailStrength: number;
  autoThreshold: boolean;
  threshold: number;
  invert: boolean;
  denoise: boolean;
  crop: boolean;
  subpixel: boolean;
  epsPx: number;
  svgErrorMm: number;
  svgWhiteCutout: boolean;
  // Output & transform
  outputKind: SilkOutputKind;
  strokeWidthMm: number;
  hatchGapMm: number;
  mirrorH: boolean;
  mirrorV: boolean;
  angle: number;
  layerClass: string;
  layerSubclass: string;
  autoMirrorBottom: boolean;
  placeMode: SilkPlaceMode;
  xMm: number;
  yMm: number;
  show1206Ref: boolean;
}

export interface BridgeStatus {
  bridgeReady?: boolean;
  allegroRunning?: boolean;
  mode?: string;
  sessions?: AllegroBridgeSession[];
  selectedPort?: number | null;
}

export interface CaptureDesignSession {
  name: string;
  path: string;
  isActive: boolean;
}

export interface CaptureBridgeStatus {
  bridgeReady?: boolean;
  captureRunning?: boolean;
  mode?: string;
  busy?: boolean;
  designs?: CaptureDesignSession[];
  selectedDesign?: string | null;
}

export interface AllegroBridgeSession {
  port: number;
  instanceId: string;
  nodePid?: number;
  designName?: string;
}

export interface WindowState {
  alwaysOnTop: boolean;
}

export type ResourceUpdatePhase =
  | "disabled"
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "applying"
  | "error";

export interface ResourceUpdateStatus {
  enabled: boolean;
  phase: ResourceUpdatePhase;
  message: string;
  reason?: string;
  feedUrl?: string;
  currentVersion?: string;
  appVersion?: string;
  activeVersion?: string;
  availableVersion?: string;
  pendingVersion?: string;
  releaseNotes?: string | null;
  releaseUrl?: string | null;
  releaseDate?: string | null;
  currentReleaseNotes?: string | null;
  currentReleaseUrl?: string | null;
  currentReleaseDate?: string | null;
  manifestUrl?: string;
  downloadPercent?: number;
  transferredBytes?: number;
  totalBytes?: number;
  lastCheckedAt?: number | null;
  lastAppliedAt?: number | null;
  lastError?: string;
  autoCheckOnStart?: boolean;
  autoDownload?: boolean;
  autoApplyOnNextStart?: boolean;
  devMode?: boolean;
  portableMode?: boolean;
  usingPackagedResources?: boolean;
  canCheck?: boolean;
  canDownload?: boolean;
  canApply?: boolean;
}

export interface LogEntry {
  timestamp: number;
  type: LogType;
  message: string;
}

export interface ApiMeta {
  code: string;
  message: string;
  detail: string;
}

export type ApiError = Error & {
  meta?: ApiMeta;
};

export type ResolvedError = ApiMeta;

export type SettingsState = AppFormState;

export interface AutoDetectAllegroOptions {
  preferredPath?: string;
  timeoutMs?: number;
}

export interface AutoDetectAllegroResult {
  found: boolean;
  path?: string;
}

export interface SystemFontFamiliesResult {
  fonts: string[];
}

export interface DiagnoseCheck {
  key: string;
  ok: boolean;
  message: string;
}

export interface DiagnoseResult {
  ok: boolean;
  checks: DiagnoseCheck[];
  needsHookSync?: boolean;
  hookSyncReason?: string;
  boomflowMainPath?: string;
}

export interface ExportDiagnosticBundlePayload {
  outputPath: string;
  frontendLogs?: string[];
  frontendErrors?: string[];
}

export interface ExportDiagnosticBundleResult {
  path: string;
  sizeBytes: number;
  fileCount: number;
}

export interface RunInstallPayload {
  cadenceRoot?: string;
  allegroExe?: string;
  captureExe?: string;
}

export interface InstallResult {
  status?: string;
  ilinitPath?: string;
  captureAutoloadPath?: string;
  ilinitPaths?: string[];
  captureAutoloadPaths?: string[];
  cadenceVersions?: string[];
  warnings?: string[];
  allegroRunning?: boolean;
  captureRunning?: boolean;
  [key: string]: unknown;
}

export interface SaveTempSilkBmpResult {
  path: string;
}

export interface SilkFontDto {
  family: string;
  english: string;
  coverage: string;
}

export interface SilkLogoDto {
  id: string;
  name: string;
  heightMm: number;
  category: string;
  thumbnail: string;
}

export interface SilkAllegroLayer {
  layerClass: string;
  layerSubclass: string;
}

export interface SilkOutputOptions {
  kind: SilkOutputKind;
  strokeWidthMm: number;
  hatchGapMm: number;
  curveErrorMm?: number | null;
  layerSubclass: string;
  autoMirrorBottom: boolean;
}

export interface SilkTextRequest {
  text: string;
  family: string;
  sizeMm: number;
  fontPoints?: number | null;
  customWidthMm?: number | null;
  customHeightMm?: number | null;
  spacingMm: number;
  lineSpacingMm?: number | null;
  align: SilkTextAlign;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  mirrorH: boolean;
  mirrorV: boolean;
  angle: number;
  output: SilkOutputOptions;
}

export interface SilkImageOptions {
  widthMm: number;
  heightMm: number;
  keepRatio: boolean;
  structureMode: SilkStructureMode;
  detailStrength: number;
  autoThreshold: boolean;
  threshold: number;
  invert: boolean;
  denoise: boolean;
  crop: boolean;
  subpixel: boolean;
  epsPx: number;
  backgroundTolerance?: number;
  alphaThreshold?: number;
  alphaOnly?: boolean;
  svgErrorMm: number;
  svgWhiteCutout: boolean;
  mirrorH: boolean;
  mirrorV: boolean;
  angle: number;
}

export interface SilkLoadFileRequest {
  path: string;
  opts: SilkImageOptions;
  output: SilkOutputOptions;
}

export interface SilkLoadBytesRequest {
  dataBase64: string;
  name: string;
  opts: SilkImageOptions;
  output: SilkOutputOptions;
}

export interface SilkPasteRequest {
  opts: SilkImageOptions;
  output: SilkOutputOptions;
}

export interface SilkSelectLogoRequest {
  idOrName: string;
  opts: SilkImageOptions;
  output: SilkOutputOptions;
}

export interface SilkRebuildImageRequest {
  opts: SilkImageOptions;
  output: SilkOutputOptions;
}

export interface SilkRenderOutputRequest {
  sourceId: number;
  output: SilkOutputOptions;
}

export interface SilkPlaceVectorRequest {
  sourceId: number;
  layerClass: string;
  layerSubclass: string;
  output: SilkOutputOptions;
  placeMode: SilkPlaceMode;
  xMm: number;
  yMm: number;
}

export interface SilkPlaceVectorResult {
  status: "placed" | "cancelled" | string;
  jobId: string;
  entities: number;
  message: string;
}

export interface SilkCurveSegment {
  end: [number, number];
  center?: [number, number];
  clockwise: boolean;
}

export interface SilkCurvePath {
  start: [number, number];
  segments: SilkCurveSegment[];
  closed: boolean;
}

export interface SilkPreviewMeta {
  w: number;
  h: number;
  points: number;
  sizes: number[];
  closed: boolean[];
  lineWidth: number;
  curveRegions?: SilkCurvePath[][];
  curveLines?: SilkCurvePath[];
  nativeArcs?: number;
  notes?: string[];
  sourceId: number;
  convertMs?: number;
  bottomMirrored?: boolean;
  thumb?: string;
  name?: string;
  vector?: boolean;
  builtin?: boolean;
  imgW?: number;
  imgH?: number;
  aspect?: number;
  fitW?: number;
  fitH?: number;
  qualityWarnings?: string[];
}

export interface SilkParsedPreview {
  meta: SilkPreviewMeta;
  coords: Float32Array;
}

export interface AutoViaPayload {
  netName: string;
  viaType: string;
  spacingMils: number;
  gridMils: number;
  layers: string;
}

export type QuickGridsUnit = "mil" | "mm";

export interface QuickGridsPayload {
  gridValue: number;
  unit: QuickGridsUnit;
}

export type {
  QuickExportContext,
  QuickExportCopperLayer,
  QuickExportDiagnostic,
  QuickExportDrillSpan,
  QuickExportDrillStats,
  QuickExportDxfOptions,
  QuickExportExistingFilm,
  QuickExportFabDrawingOptions,
  QuickExportFabDrawingPayload,
  QuickExportFabDrawingResult,
  QuickExportFileItem,
  QuickExportFilmLayerOverride,
  QuickExportGerberFormatOptions,
  QuickExportHoleGroup,
  QuickExportLogResult,
  QuickExportNamingOptions,
  QuickExportOutlineDetection,
  QuickExportPathPayload,
  QuickExportPdfOptions,
  QuickExportPdfSheet,
  QuickExportPreflight,
  QuickExportProgressEvent,
  QuickExportRunPayload,
  QuickExportRunResult,
  QuickExportRunStats,
  QuickExportSaveIbomPayload,
  QuickExportStackupEntry,
  QuickExportStepStatus,
  QuickExportSteps,
  QuickExportSubclasses
};

export type QuickExportOutlineClass = QuickExportRunPayload["outlineClass"];
export type QuickExportFabPreset = QuickExportRunPayload["fabPreset"];
export type QuickExportGerberFormat = QuickExportRunPayload["gerberFormat"];
export type QuickExportFilmMode = QuickExportRunPayload["filmMode"];
export type QuickExportAssemblySource = QuickExportRunPayload["assemblySource"];
export type QuickExportPdfMode = QuickExportRunPayload["pdfMode"];
export type QuickExportSmtFormat = QuickExportRunPayload["smtFormat"];
export type QuickExportSmtUnit = QuickExportRunPayload["smtUnit"];
export type QuickExportStepStateKind = QuickExportStepStatus["status"];
export type QuickExportFileCategory = QuickExportFileItem["category"];
export type QuickExportIpcClass = QuickExportFabDrawingOptions["ipcClass"];
export type QuickExportSurfaceFinish = QuickExportFabDrawingOptions["surfaceFinish"];
export type QuickExportSoldermaskColor = QuickExportFabDrawingOptions["soldermaskColor"];
export type QuickExportSilkscreenColor = QuickExportFabDrawingOptions["silkscreenColor"];
export type QuickExportZeroSuppression = QuickExportGerberFormatOptions["zeroSuppression"];
export type QuickExportDrillZeroSuppression = QuickExportGerberFormatOptions["drillZeroSuppression"];
export type QuickExportCustomUnits = QuickExportGerberFormatOptions["customUnits"];
export type QuickExportDxfMode = QuickExportDxfOptions["mode"];
export type QuickExportDxfUnits = QuickExportDxfOptions["units"];
export type QuickExportDxfRevision = QuickExportDxfOptions["revision"];
export type QuickExportPdfOrientation = QuickExportPdfOptions["orientation"];
export type QuickExportPdfSheetSource = QuickExportPdfSheet["source"];

export interface QuickExportPayload {
  outlineClass: QuickExportOutlineClass;
  lineWidth: number;
  steps: QuickExportSteps;
}

export interface AddDynShapePayload {
  netName: string;
  layer: string;
  shapeType: string;
  voidSpacingMils: number;
  thermalReliefWidth: number;
  thermalReliefGap: number;
  fillType: string;
  priority: number;
  createKeepout?: boolean;
}

export interface BridgeCommandResult {
  ok?: boolean;
  via?: string;
  status?: string;
  result?: string;
  [key: string]: unknown;
}

export interface BomItem {
  refdes: string;
  value: string;
  footprint: string;
  partName: string;
  quantity: number;
  schematicPage: string;
  objectKey?: string;
  occId?: string;
  hierPath?: string;
  occurrenceCount?: number;
  properties: Record<string, string>;
}

export interface BomDataResult {
  designName: string;
  totalParts: number;
  items: BomItem[];
  message?: string;
  /** Total candidate parts in the design (across all pages of pagination). */
  total?: number;
  /** Offset this response started from. */
  offset?: number;
  /** Number of items returned in this response. */
  returnedCount?: number;
  /** Offset to request next when paginating. */
  nextOffset?: number;
  /** Whether more parts remain beyond this response. */
  hasMore?: boolean;
  /** Cursor page index for the next lightweight Capture BOM chunk. */
  nextPageIndex?: number;
  /** Cursor part index within the next page for lightweight Capture BOM chunks. */
  nextPartIndex?: number;
}

export type ColumnCategory = "fixed" | "property";

export interface ColumnMappingEntry {
  id: string;
  columnName: string;
  category: ColumnCategory;
  propertyKey: string;
}

export const BOM_FIXED_FIELDS: { key: keyof BomItem; label: string }[] = [
  { key: "refdes", label: "RefDes" },
  { key: "value", label: "Value" },
  { key: "footprint", label: "Footprint" },
  { key: "partName", label: "Part Name" },
  { key: "quantity", label: "Quantity" },
  { key: "schematicPage", label: "Page" },
];

export interface ReannotateItem {
  refdes: string;
  newRefdes: string;
  value: string;
  schematicPage: string;
  pageIndex: number;
  objectKey?: string;
}

export interface ReannotatePreview {
  designName: string;
  pages: { pageIndex: number; pageName: string }[];
  items: ReannotateItem[];
  totalChanged: number;
}

export interface ReannotatePayload {
  items: { refdes: string; newRefdes: string; schematicPage?: string; objectKey?: string }[];
}

export interface ReannotateResult extends BridgeCommandResult {
  successCount?: number;
  failedCount?: number;
  failures?: { refdes: string; error: string }[];
}

export type CaptureOffpageDirection = "input" | "output" | "bidirectional";
export type CaptureOffpageMode = "offpage" | "wire-net";

export interface CaptureOffpageCreatePayload {
  direction: CaptureOffpageDirection;
  mode?: CaptureOffpageMode;
  expandPartPins?: boolean;
  wireLengthDoc?: number;
}

export interface CaptureOffpageActionItem {
  netName: string;
  action: "placed" | "replaced" | "failed" | string;
  direction?: string;
  symbolName?: string;
  error?: string;
}

export interface CaptureOffpageResult {
  placedCount: number;
  createdCount?: number;
  replacedCount?: number;
  skippedCount?: number;
  failedCount: number;
  items?: CaptureOffpageActionItem[];
  failures: Array<{ netName: string; error: string }>;
  message?: string;
}

export interface CaptureOffpageSelectedItem {
  netName: string;
  kind: "offpage" | "wire" | "pin" | "port" | "part" | string;
  direction: string;
  hasExistingOffpage: boolean;
  pinCount: number;
}

export interface CaptureOffpageSelectionResult {
  activePageName: string;
  selectedCount: number;
  summary: {
    offpage: number;
    wire: number;
    pin: number;
    port: number;
    part: number;
  };
  items: CaptureOffpageSelectedItem[];
}

export interface CaptureOffpageRealignResult {
  alignedCount: number;
  skippedCount: number;
  scope?: string;
  message?: string;
}

export type CaptureOffpageAuditScope = "page" | "design";

export interface CaptureOffpageAuditMissingItem {
  netName: string;
  pageName: string;
  schematicName?: string;
  rawPageName?: string;
  sourceKind: string;
  matchingPageCount: number;
  referencePages: string[];
}

export interface CaptureOffpageAuditOrphanItem {
  netName: string;
  pageName?: string;
  schematicName?: string;
  rawPageName?: string;
  direction: string;
  symbolName: string;
  count: number;
}

export interface CaptureOffpageAuditResult {
  scope?: CaptureOffpageAuditScope;
  designName: string;
  rootSchematicName?: string;
  activePageName: string;
  scannedPageCount?: number;
  totalOffpages: number;
  connectedCount: number;
  missingItems: CaptureOffpageAuditMissingItem[];
  orphanItems: CaptureOffpageAuditOrphanItem[];
  message?: string;
}

export interface CaptureOffpageApplyMissingPayload {
  scope?: CaptureOffpageAuditScope;
  direction: CaptureOffpageDirection;
  selectedItems: Array<{ netName: string; pageName: string }>;
}

export interface CaptureOffpageSelectByNetPayload {
  netName: string;
  pageName?: string;
  schematicName?: string;
  rawPageName?: string;
}

export interface CaptureOffpageSelectByNetResult {
  selectedCount: number;
  netName: string;
  message?: string;
}

export type CapturePartAnnotationAction = "mark" | "clear" | "toggle";

export interface CaptureNcHotkeyBinding {
  action: CapturePartAnnotationAction;
  shortcut: string;
}

export interface CaptureNcHotkeyConfigPayload {
  enabled: boolean;
  onlyCadenceOrBoomflow: boolean;
  bindings: CaptureNcHotkeyBinding[];
}

export interface CaptureNcHotkeyStatus {
  active: boolean;
  supported: boolean;
  onlyCadenceOrBoomflow: boolean;
  boundCount: number;
  warning?: string | null;
}

export interface CaptureNcHotkeyEventPayload {
  action: CapturePartAnnotationAction;
  shortcut: string;
  source: string;
}

export type CaptureNcCustomPropClearMode = "delete" | "empty" | "restore";

export interface CapturePartAnnotationPayload {
  action: CapturePartAnnotationAction;
  valuePrefix?: string;
  greyPart?: boolean;
  customPropEnabled?: boolean;
  customPropName?: string;
  customPropValue?: string;
  customPropClearMode?: CaptureNcCustomPropClearMode;
  customPropClearValue?: string;
}

export interface CapturePartAnnotationItem {
  refdes: string;
  action: string;
  oldValue: string;
  newValue: string;
  ok: boolean;
  error?: string;
  occId?: string;
  customPropName?: string;
  oldCustomPropValue?: string;
  newCustomPropValue?: string;
}

export interface CapturePartAnnotationResult {
  processedCount: number;
  successCount: number;
  failedCount: number;
  markedCount: number;
  clearedCount: number;
  items?: CapturePartAnnotationItem[];
  failures: Array<{ refdes: string; error: string }>;
  message?: string;
}

export interface CaptureInspectSelectedPartsPayload {
  ncPrefix?: string;
  customPropEnabled?: boolean;
  customPropName?: string;
  customPropValue?: string;
}

export interface CaptureSelectedPartInfo {
  refdes: string;
  value: string;
  isNc: boolean;
  partColor: number;
  valueColor: number;
  occId?: string;
  hierPath?: string;
  occurrenceCount?: number;
  customPropValue?: string;
}

export interface CaptureInspectSelectedPartsResult {
  selectedCount: number;
  items: CaptureSelectedPartInfo[];
  message?: string;
}

export type CapturePropertyManagerScope = "design" | "page" | "selection";

export interface CapturePropertyManagerPageSummary {
  pageName: string;
  schematicName: string;
  rawPageName: string;
  hierPath?: string;
  schOccId?: string;
  partCount: number;
}

export interface CapturePropertyManagerItem {
  objectId: string;
  occId?: string;
  schOccId?: string;
  hierPath?: string;
  occurrenceCount?: number;
  objectKey: string;
  refdes: string;
  value: string;
  footprint: string;
  partName: string;
  pageName: string;
  schematicName: string;
  rawPageName: string;
  properties: Record<string, string>;
  readOnlyKeys: string[];
}

export interface CapturePropertyManagerDataResult {
  scope: CapturePropertyManagerScope;
  designName: string;
  rootSchematicName: string;
  activePageName: string;
  isHierarchical?: boolean;
  pages: CapturePropertyManagerPageSummary[];
  propertyColumns: string[];
  readOnlyColumns: string[];
  totalCount: number;
  items: CapturePropertyManagerItem[];
}

export interface CaptureLocatePartPayload {
  objectId?: string;
  occId?: string;
  schOccId?: string;
  hierPath?: string;
  refdes?: string;
  pageName?: string;
  schematicName?: string;
  rawPageName?: string;
  zoom?: boolean;
  zoomOutSteps?: number;
}

export interface CaptureLocatePartResult {
  located: boolean;
  objectId: string;
  occId?: string;
  refdes: string;
  pageName: string;
  schematicName?: string;
  rawPageName?: string;
  pageSwitched: boolean;
  zoomed: boolean;
  selectedCount: number;
  message?: string;
}

export interface CapturePartTargetRef {
  objectId: string;
  occId?: string;
  refdes: string;
  pageName: string;
}

export interface CaptureUpdatePartPropertiesPayload {
  propName: string;
  propValue: string;
  targets: CapturePartTargetRef[];
}

export interface CaptureUpdatePartPropertiesResult {
  propName: string;
  propValue: string;
  updatedCount: number;
  failedCount: number;
  updatedIds: string[];
  failures: Array<{ objectId: string; occId?: string; refdes: string; message: string }>;
}

export interface CaptureDeletePartPropertyPayload {
  propName: string;
  targets: CapturePartTargetRef[];
}

export interface CaptureDeletePartPropertyResult {
  propName: string;
  deletedCount: number;
  failedCount: number;
  deletedIds: string[];
  failures: Array<{ objectId: string; occId?: string; refdes: string; message: string }>;
}

export interface CapturePropertyCellEdit {
  objectId: string;
  occId?: string;
  refdes: string;
  pageName: string;
  propName: string;
  propValue: string;
}

export interface CaptureBatchApplyPropertyEditsPayload {
  edits: CapturePropertyCellEdit[];
}

export interface CaptureBatchApplyPropertyEditsResult {
  appliedCount: number;
  failedCount: number;
  appliedEdits: Array<{ objectId: string; occId?: string; refdes: string; propName: string }>;
  failures: Array<{ objectId: string; occId?: string; refdes: string; propName: string; message: string }>;
}

export type CaptureHoverTooltipHeaderStyle = "banner" | "default" | "none";
export type CaptureHoverTooltipDisplayMode = "native" | "popup";

export interface CaptureHoverTooltipConfig {
  enabled: boolean;
  displayMode: CaptureHoverTooltipDisplayMode;
  fixedPanelMode: boolean;
  headerStyle: CaptureHoverTooltipHeaderStyle;
  fields: string[];
  skipEmpty: boolean;
  emptyPlaceholder: string;
  maxValueLength: number;
  maxLines: number;
  showAllProperties: boolean;
}

export interface CaptureHoverTooltipStatus {
  config: CaptureHoverTooltipConfig;
  configPath: string;
  persisted: boolean;
  bridgeSynced: boolean;
  registered: boolean;
  registerActionAvailable: boolean;
  popupHostActive: boolean;
  warning?: string | null;
}

export interface CaptureHoverTooltipSamplePart {
  refdes: string;
  value: string;
  defaultHeader: string;
  properties: Record<string, string>;
}

export interface CaptureHoverTooltipPropsResult {
  scope: "page" | "design";
  designName: string;
  activePageName: string;
  scannedParts: number;
  propertyNames: string[];
  samplePart: CaptureHoverTooltipSamplePart | null;
}

export interface CaptureHoverPartSnapshot {
  objectId: string;
  occId?: string;
  hierPath?: string;
  refdes: string;
  value: string;
  pageName: string;
  defaultHeader: string;
  hasOccurrence: boolean;
  occurrenceCount?: number;
  properties: Record<string, string>;
  readOnlyProps: string[];
}

export interface CaptureHoverCardStatePayload {
  part: CaptureHoverPartSnapshot | null;
  config: CaptureHoverTooltipConfig;
  pinned: boolean;
  preview: boolean;
}

export interface CaptureHoverCardInteractionPayload {
  pinned?: boolean;
  editing?: boolean;
}

export interface CaptureHoverCardResizePayload {
  height: number;
  width?: number;
}

export interface CaptureHoverUpdatePropertyPayload {
  objectId?: string;
  occId?: string;
  refdes?: string;
  pageName?: string;
  propName: string;
  propValue?: string;
  delete?: boolean;
}

export interface CaptureHoverUpdatePropertyResult {
  updated: boolean;
  deleted: boolean;
  propName: string;
  propValue: string;
  part: CaptureHoverPartSnapshot;
}

export interface SetWindowSizePayload {
  width: number;
  height?: number;
  animate?: boolean;
  durationMs?: number;
  easing?: "easeInOut" | "easeOut" | "linear";
  backgroundHex?: string;
}

export interface SetWindowAppearancePayload {
  style: string;
  isDark: boolean;
  colorMode?: "system" | "light" | "dark";
  radius?: string;
  borderHex?: string;
}

export interface WindowAppearanceResult {
  nativeShadow: boolean;
  nativeCorners: boolean;
  nativeBorder: boolean;
  cornerRadiusPx: number;
}

export interface PackageInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  installed: boolean;
  updateAvailable?: boolean;
  newVersion?: string;
}

export interface BmpTextRenderInput {
  text: string;
  font: string;
  style: FontStyleValue;
  sizeMm: number;
  mirror?: boolean;
}

export type ActionResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: ResolvedError };

export type SkillToolTag =
  | "import"
  | "graphics"
  | "automation"
  | "management"
  | "utility"
  | "schematic"
  | "export"
  | "manufacturing";

export type SkillToolCategory = "capture" | "allegro";

export interface SkillToolItem {
  id: string;
  title: string;
  titleKey?: string;
  keyword?: string;
  keywordKey?: string;
  description: string;
  descriptionKey?: string;
  tags: SkillToolTag[];
  category: SkillToolCategory;
  categories?: SkillToolCategory[];
  icon: IconNames;
}

export interface HomeToolFilterItem {
  id: Exclude<SkillToolTag, "utility">;
  label: string;
  labelKey?: string;
  icon: IconNames;
}

export interface IconNames {
  lucide: string;
  hugeicons: string;
  remixicon: string;
}

// ── Library Creator types ──

export type PinFunction =
  | "VCC"
  | "GND"
  | "IO"
  | "INPUT"
  | "OUTPUT"
  | "PASSIVE"
  | "NC"
  | "BIDIRECTIONAL"
  | "OPEN_COLLECTOR"
  | "OPEN_EMITTER"
  | "POWER";

export type PinSide = "left" | "right" | "top" | "bottom";

export type PackageFamily = "passive" | "ic";

export type PinArrangement = "dual" | "quad" | "grid" | "single";

export interface PinDefinition {
  pinNumber: string;
  pinName: string;
  pinFunction: PinFunction;
  side: PinSide;
}

export interface PackageTemplate {
  id: string;
  name: string;
  family: PackageFamily;
  pinArrangement: PinArrangement;
  defaultPinCount: number;
  bodyLengthMm: number;
  bodyWidthMm: number;
  padLengthMm: number;
  padWidthMm: number;
  pitchMm: number;
  padSpacingMm: number;
  silkMarginMm: number;
  courtyardMarginMm: number;
  hasExposedPad?: boolean;
  exposedPadLengthMm?: number;
  exposedPadWidthMm?: number;
}

export type LibraryCreatorEntry = "search" | "ai" | "manual";

export type LibraryCreatorStep =
  | "entry"
  | "package-select"
  | "dimensions"
  | "pin-definition"
  | "preview-generate";

export interface CreateFootprintPayload {
  packageType: string;
  pinArrangement: PinArrangement;
  partName: string;
  outputDir: string;
  bodyLengthMm: number;
  bodyWidthMm: number;
  padLengthMm: number;
  padWidthMm: number;
  pitchMm: number;
  padSpacingMm: number;
  pinCount: number;
  soldermaskExpansionMm: number;
  hasExposedPad: boolean;
  exposedPadLengthMm?: number;
  exposedPadWidthMm?: number;
  pins: Array<{ pinNumber: string; pinName: string }>;
}

export interface CreateFootprintResult extends BridgeCommandResult {
  filePath?: string;
  padFilePath?: string;
}

export interface CreateSymbolPayload {
  partName: string;
  outputPath: string;
  packageType: string;
  pinCount: number;
  pins: PinDefinition[];
}

export interface CreateSymbolResult extends BridgeCommandResult {
  filePath?: string;
}

// ── Multi-source Component Search types (Ultra Librarian, SnapEDA, LCSC, SamacSys) ──

export type SearchSource = "ultralibrarian" | "snapeda" | "szlcsc" | "componentsearchengine";

export interface ExternalComponentSearchResult {
  source: SearchSource;
  mpn: string;
  manufacturer: string;
  description: string;
  detailUrl: string;
  datasheetUrl: string;
  hasSymbol: boolean;
  hasFootprint: boolean;
  has3dModel: boolean;
  lcscCode?: string;
  packageName?: string;
  thumbUrl?: string;
  price?: number;
  stock?: number;
  category?: string;
  partClass?: string;
  canPaster?: boolean;
}

export interface ExternalComponentSearchResponse {
  source: SearchSource;
  hits: number;
  results: ExternalComponentSearchResult[];
}

export interface ExternalComponentSearchPayload {
  query: string;
  sources: SearchSource[];
  limit?: number;
  page?: number;
}

export interface ExternalSearchSourceSummary {
  source: SearchSource;
  hits: number;
  totalHits?: number;
  error?: string;
}

export interface MergedExternalSearchResponse {
  hits: number;
  totalHits?: number;
  page?: number;
  results: ExternalComponentSearchResult[];
  sources: ExternalSearchSourceSummary[];
}

// ── AI Recognition types ──

export interface AiRecognitionImage {
  base64: string;
  mimeType: string;
}

export interface AiRecognitionPayload {
  provider: AiProvider;
  /** New multi-image format */
  images?: AiRecognitionImage[];
  /** Legacy single image */
  imageBase64?: string;
  mimeType?: string;
}

export interface AiRecognitionDimensions {
  bodyLengthMm: number | null;
  bodyWidthMm: number | null;
  padLengthMm: number | null;
  padWidthMm: number | null;
  pitchMm: number | null;
}

export interface AiRecognitionResult {
  partName: string | null;
  packageType: string | null;
  pinCount: number;
  dimensions: AiRecognitionDimensions;
  pins: PinDefinition[];
}

// ── LCSC / EasyEDA Cadence Library Downloader types ──

export interface LcscRepairItem {
  severity: "info" | "warning" | string;
  ruleCode: string;
  message: string;
}

export interface LcscSymbolPinIr {
  number: string;
  name: string;
  originalNumber?: string;
  hotX: number;
  hotY: number;
  startX: number;
  startY: number;
  side: string;
  electricalType: number;
  visible: boolean;
  nameVisible: boolean;
  numberVisible: boolean;
  isClock: boolean;
  isInverted: boolean;
}

export type LcscSymbolGraphic =
  | { kind: "rect"; x1: number; y1: number; x2: number; y2: number; filled: boolean }
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "polyline"; points: [number, number][] }
  | { kind: "polygon"; points: [number, number][]; filled: boolean }
  | { kind: "ellipse"; x1: number; y1: number; x2: number; y2: number; filled: boolean }
  | {
      kind: "arc";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      startX: number;
      startY: number;
      endX: number;
      endY: number;
    }
  | { kind: "text"; x: number; y: number; text: string };

export interface LcscSymbolUnitIr {
  unitIndex: number;
  unitLabel: string;
  bboxMil10: [number, number, number, number];
  pins: LcscSymbolPinIr[];
  graphics: LcscSymbolGraphic[];
}

export interface LcscSymbolIr {
  isHeterogeneous: boolean;
  units: LcscSymbolUnitIr[];
}

export type LcscPadShape =
  | { kind: "rect" }
  | { kind: "circle" }
  | { kind: "oblong" }
  | { kind: "polygon"; points: [number, number][] };

export interface LcscDrillIr {
  kind: "circle" | "ovalSlot" | "rectSlot";
  diameterMm: number;
  slotLengthMm: number;
  slotRotationDeg: number;
  plated: boolean;
}

export interface LcscPadIr {
  number: string;
  originalNumber?: string;
  layer: "top" | "bottom" | "multi";
  xMm: number;
  yMm: number;
  rotationDeg: number;
  shape: LcscPadShape;
  widthMm: number;
  heightMm: number;
  drill?: LcscDrillIr | null;
  soldermaskExpansionMm: number;
  pastemaskExpansionMm: number;
  padstackName: string;
  shapeSymbolName?: string;
}

export interface LcscHoleIr {
  xMm: number;
  yMm: number;
  diameterMm: number;
  padstackName: string;
}

export type LcscFootprintLayer =
  | "silkTop"
  | "assemblyTop"
  | "placeBoundTop"
  | "boardOutline"
  | "other";

export type LcscFootprintGraphic =
  | { kind: "polyline"; layer: LcscFootprintLayer; widthMm: number; points: [number, number][] }
  | { kind: "circle"; layer: LcscFootprintLayer; cxMm: number; cyMm: number; radiusMm: number; widthMm: number }
  | { kind: "polygon"; layer: LcscFootprintLayer; points: [number, number][]; filled: boolean };

export interface LcscFootprintDimensions {
  totalWidthMm: number;
  totalHeightMm: number;
  silkWidthMm: number;
  silkHeightMm: number;
  typicalPitchMm?: number | null;
  typicalPadWidthMm?: number | null;
  typicalPadHeightMm?: number | null;
  padCount: number;
  slotPadCount: number;
  polygonPadCount: number;
  npthHoleCount: number;
  bboxMinXMm: number;
  bboxMinYMm: number;
  bboxMaxXMm: number;
  bboxMaxYMm: number;
}

export interface LcscFootprintIr {
  originXMm: number;
  originYMm: number;
  pads: LcscPadIr[];
  holes: LcscHoleIr[];
  graphics: LcscFootprintGraphic[];
  dimensions: LcscFootprintDimensions;
}

export interface LcscStepModelIr {
  uuid: string;
  title: string;
  fileName: string;
  widthMm: number;
  heightMm: number;
  modelHeightMm?: number | null;
  offsetCalibrated?: boolean;
  offsetXMm: number;
  offsetYMm: number;
  offsetZMm: number;
  rotationXDeg: number;
  rotationYDeg: number;
  rotationZDeg: number;
}

export interface LcscModel3dBounds {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
}

export interface LcscModel3dMesh {
  verticesB64: string;
  indicesB64: string;
  palette: [number, number, number][];
  triMaterialsB64: string;
  bounds: LcscModel3dBounds;
  heightMm: number;
  vertexCount: number;
  triangleCount: number;
}

export interface LcscComponentIr {
  lcscCode: string;
  mpn: string;
  manufacturer: string;
  description: string;
  packageRaw: string;
  footprintName: string;
  symbolName: string;
  refdesPrefix: string;
  thumbUrl: string;
  productImageUrl: string;
  datasheetUrl: string;
  productUrl: string;
  price?: number | null;
  stock?: number | null;
  symbol: LcscSymbolIr;
  footprint: LcscFootprintIr;
  stepModel?: LcscStepModelIr | null;
  repairs: LcscRepairItem[];
  sourceAttribution: string;
}

export interface LcscBatchFetchResult {
  items: LcscComponentIr[];
  errors: Array<{ lcscCode: string; code: string; message: string; detail: string }>;
}

export type LcscOutputLayout = "standard" | "flat";

export interface LcscComponentNameOverride {
  footprintName?: string;
  symbolName?: string;
}

export interface LcscGeneratePayload {
  lcscCodes: string[];
  libraryName: string;
  mode: "new" | "append";
  outputDir: string;
  appendPaths?: {
    olbFile?: string;
    pcbDir?: string;
    stepDir?: string;
    devicesDir?: string;
  };
  duplicatePolicy: "skip" | "overwrite";
  cadenceRoot?: string;
  nameOverrides?: Record<string, LcscComponentNameOverride>;
  options: {
    generateOlb: boolean;
    olbMode?: "merged" | "per_component";
    outputLayout?: LcscOutputLayout;
    generateAllegro: boolean;
    downloadStep: boolean;
    bindStep3d: boolean;
    stripLcedaLogo: boolean;
    thermalPasteWindowing: boolean;
    downloadDatasheet: boolean;
    generateDevicesTxt: boolean;
    nameCompat31: boolean;
    encryptedEnvMode: boolean;
    forcePassivePins: boolean;
    deduplicatePinNames: boolean;
  };
}

export interface LcscPlaceInCaptureResult extends BridgeCommandResult {
  placed?: boolean;
  message?: string;
  olbPath?: string;
  symbolName?: string;
}

export interface LcscComponentGenStatus {
  lcscCode: string;
  mpn: string;
  packageRaw?: string;
  symbolName: string;
  footprintName: string;
  nameNote?: string | null;
  olbStatus: string;
  olbPath?: string | null;
  allegroStatus: string;
  stepStatus: string;
  stepLogoRemoved?: number;
  datasheetStatus: string;
  draPath?: string | null;
  psmPath?: string | null;
  stepPath?: string | null;
  datasheetPath?: string | null;
  repairsCount: number;
  warnings: string[];
}

export interface LcscGenerateResult {
  ok: boolean;
  cadenceVersion: string;
  outputRoot: string;
  olbPath?: string | null;
  olbPaths?: string[];
  olbFallbackEdfPaths: string[];
  pcbDir?: string | null;
  stepDir?: string | null;
  datasheetDir?: string | null;
  devicesDir?: string | null;
  summaryTxtPath?: string | null;
  manifestPath?: string | null;
  footprintMapPath?: string | null;
  allegroScriptPath?: string | null;
  elapsedMs: number;
  components: LcscComponentGenStatus[];
  warnings: string[];
}

export interface CadenceInstallation {
  version: string;
  root: string;
  allegroExe?: string | null;
  captureExe?: string | null;
  hasAllegro: boolean;
  hasCapture: boolean;
  hasOlbTcl: boolean;
  isSystemDefault: boolean;
  isActive: boolean;
}

export interface LcscCadenceEnv {
  detected: boolean;
  version: string;
  root: string;
  allegroExe?: string;
  captureExe?: string;
  hasOlbTcl: boolean;
  hasAllegro: boolean;
  hasCapture?: boolean;
  activeRoot?: string;
  systemDefaultRoot?: string;
  installations?: CadenceInstallation[];
}

export interface LcscProgressEvent {
  stage: string;
  current: number;
  total: number;
  percent: number;
  lcscCode: string;
  message: string;
}

// ── Custom SKILL Virtual Form Host ──

export interface SkillCommandEntry {
  command: string;
  function: string;
  cmdType?: string;
}

export type CustomSkillFileKind = "plain" | "encrypted" | "context";
export type CustomSkillExecMode = "auto" | "native";
export type SkillHostLaunchMode =
  | "virtual_form"
  | "native_allegro"
  | "choose_command"
  | "executed"
  | "password_required"
  | "error";

export interface CustomSkillEntry {
  id: string;
  name: string;
  description: string;
  originalFileName: string;
  originalPath: string;
  sourceDir: string;
  storedPath: string;
  rewrittenPath: string;
  fileKind?: CustomSkillFileKind;
  isInteractive?: boolean;
  hasSavedPassword?: boolean;
  preferredExecMode?: CustomSkillExecMode;
  detectedCommands: SkillCommandEntry[];
  detectedProcedures: string[];
  callableProcedures?: string[];
  entryFunction: string;
  entryUserSelected?: boolean;
  analyzerVersion?: number;
  hasFormCalls: boolean;
  rewrittenCallCount: number;
  riskWarnings: string[];
  isDemo: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CustomSkillImportPayload {
  filePath?: string;
  fileName?: string;
  content?: string;
  contentBase64?: string;
  name?: string;
  description?: string;
}

export interface CustomSkillUpdateMetaPayload {
  skillId: string;
  name?: string;
  description?: string;
  entryFunction?: string;
  preferredExecMode?: CustomSkillExecMode;
  clearSavedPassword?: boolean;
}

export interface CustomSkillLaunchPayload {
  skillId: string;
  entryFunction?: string;
  command?: string;
  password?: string;
  rememberPassword?: boolean;
  execMode?: CustomSkillExecMode;
}

export interface CustomSkillDispatchPayload {
  formId: string;
  curField?: string | null;
  curValue: unknown;
  curValueInt?: number | null;
  doneState?: number;
  allFields: Record<string, unknown>;
  listSelections: Record<string, string[]>;
}

export interface CustomSkillCloseFormPayload {
  formId: string;
  allFields?: Record<string, unknown>;
  listSelections?: Record<string, string[]>;
}

export interface CustomSkillSourceView {
  skillId: string;
  fileKind?: CustomSkillFileKind;
  originalSource: string;
  rewrittenSource: string;
  rewrittenCallCount: number;
}

export interface FormPopupOption {
  label: string;
  value: string;
}

export interface FormTabDef {
  index: number;
  title: string;
  tabsetName: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FormGroupDef {
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  tabIndex?: number | null;
}

export interface FormTextDef {
  text: string;
  name?: string | null;
  x: number;
  y: number;
  bold: boolean;
  tabIndex?: number | null;
}

export interface FormFieldDef {
  name: string;
  kind:
    | "strfillin"
    | "intfillin"
    | "realfillin"
    | "textedit"
    | "button"
    | "checkbox"
    | "radio"
    | "popup"
    | "list"
    | "slider"
    | "progress"
    | "color"
    | "text"
    | "unsupported"
    | "unknown";
  rawType: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  maxLen?: number | null;
  decimal?: number | null;
  min?: number | null;
  max?: number | null;
  defaultValue: unknown;
  radioGroup?: string | null;
  popupName?: string | null;
  multiselect: boolean;
  disabled: boolean;
  info?: string | null;
  tabIndex?: number | null;
}

export interface VirtualFormSchema {
  title: string;
  width: number;
  height: number;
  tabs: FormTabDef[];
  groups: FormGroupDef[];
  texts: FormTextDef[];
  fields: FormFieldDef[];
  popups: Record<string, FormPopupOption[]>;
  unsupportedFields: string[];
  rawFormText: string;
}

export interface VirtualFormInstance {
  formId: string;
  formFile: string;
  title: string;
  displayed: boolean;
  closed: boolean;
  statusMessage: string;
  defaultButton?: string | null;
  activeTab?: string | null;
  schema: VirtualFormSchema;
  values: Record<string, unknown>;
  editable: Record<string, boolean>;
  visible: Record<string, boolean>;
  decimals?: Record<string, number>;
  dynamicPopups: Record<string, FormPopupOption[]>;
  lists: Record<string, string[]>;
  listSelections: Record<string, string[]>;
}

export interface SkillHostNotice {
  level: string;
  message: string;
}

export interface SkillHostResponse {
  ok: boolean;
  error?: string | null;
  passwordStatus?: "required" | "wrong" | null;
  launchMode?: SkillHostLaunchMode | null;
  launchedCommand?: string | null;
  elapsedMs: number;
  activeFormId?: string | null;
  forms: VirtualFormInstance[];
  registeredCommands: SkillCommandEntry[];
  notices: SkillHostNotice[];
}

// ── Differential Via Keepout types ──

export interface DiffViaKeepoutLayer {
  name: string;
  isEtch: boolean;
  layerType: "ALL" | "PLANE" | "CONDUCTOR" | "OTHER" | string;
}

export interface DiffViaKeepoutDiffPair {
  name: string;
  net1: string;
  net2: string;
  viaCount1: number;
  viaCount2: number;
}

export interface DiffViaKeepoutContext {
  ok: boolean;
  designName: string;
  units: "mil" | "mm" | string;
  layers: DiffViaKeepoutLayer[];
  diffPairCount: number;
  diffPairs: DiffViaKeepoutDiffPair[];
}

export interface DiffViaKeepoutPickPayload {
  expandValue: number;
  unit: "mil" | "mm";
  layers: string[];
  allowVias: boolean;
  allowRoutes: boolean;
  autoUpdateShape: boolean;
}

export interface DiffViaKeepoutPickResult {
  ok: boolean;
  mode: "pick";
  layerCount: number;
  layers: string;
}

export interface DiffViaKeepoutBatchPayload {
  expandValue: number;
  maxPitch: number;
  unit: "mil" | "mm";
  layers: string[];
  allowVias: boolean;
  allowRoutes: boolean;
  autoUpdateShape: boolean;
  skipExisting: boolean;
  diffPairs?: string[];
}

export interface DiffViaKeepoutBatchResult {
  ok: boolean;
  mode: "batch";
  diffPairsScanned: number;
  viaPairsMatched: number;
  shapesCreated: number;
  shapesSkipped: number;
  shapesError: number;
}

// ── Pad Corner Voiding types ──

export type PadCornerVoidAlignMode = "center" | "outer" | "inner";
export type PadCornerVoidMethod = "void" | "keepout";
export type PadCornerVoidLayerMode = "auto" | "manual";
export type PadCornerVoidNetScope = "all" | "same";

export interface PadCornerVoidEtchLayer {
  name: string;
  layerType: "PLANE" | "CONDUCTOR" | string;
  dynamicShapes: number;
  staticShapes: number;
}

export interface PadCornerVoidContext {
  ok: boolean;
  designName: string;
  units: "mil" | "mm" | string;
  etchLayers: PadCornerVoidEtchLayer[];
  keepoutLayers: DiffViaKeepoutLayer[];
  selectedPinCount: number;
}

export interface PadCornerVoidPayload {
  widthValue: number;
  heightValue: number;
  radiusValue: number;
  unit: "mil" | "mm";
  alignMode: PadCornerVoidAlignMode;
  offsetX: number;
  offsetY: number;
  voidMethod: PadCornerVoidMethod;
  layerMode: PadCornerVoidLayerMode;
  layers: string[];
  netScope: PadCornerVoidNetScope;
  allowPins: boolean;
  allowVias: boolean;
  allowRoutes: boolean;
  autoUpdateShape: boolean;
  skipExisting: boolean;
}

export interface PadCornerVoidPickResult {
  ok: boolean;
  mode: "pick";
  voidMethod: PadCornerVoidMethod;
  layerMode: PadCornerVoidLayerMode;
  layers: string;
}

export interface PadCornerVoidApplyResult {
  ok: boolean;
  mode: "selected";
  voidMethod: PadCornerVoidMethod;
  pinsProcessed: number;
  cornersTarget: number;
  cornersVoided: number;
  cornersSkipped: number;
  cornersNoCopper: number;
  cornersError: number;
  shapesModified: number;
  keepoutsCreated: number;
}

// ── Quick XNet types ──

export type QuickXnetActionMode = "create" | "remove";
export type QuickXnetNamingMode = "auto" | "left" | "right" | "custom";
export type QuickXnetRenameMode = "member" | "custom" | "auto";

export interface QuickXnetBridgeComp {
  refdes: string;
  signalModel: string;
  value: string;
}

export interface QuickXnetNetSide {
  net: string;
  side: "left" | "right" | "";
}

export interface QuickXnetEntry {
  name: string;
  selectedNet?: string;
  nets: string[];
  netSides?: QuickXnetNetSide[];
  components: QuickXnetBridgeComp[];
}

export interface QuickXnetSelectedPreview {
  refdes: string;
  pairs: QuickXnetPinPairResult[];
}

export interface QuickXnetContext {
  ok: boolean;
  designName: string;
  xnetCount: number;
  modeledCompCount: number;
  selectedCompCount: number;
  selectedPreview?: QuickXnetSelectedPreview | null;
  xnets: QuickXnetEntry[];
}

export interface QuickXnetPayload {
  actionMode: QuickXnetActionMode;
  skipPowerNets: boolean;
  onlyDiscrete: boolean;
  overwriteExisting: boolean;
  namingMode?: QuickXnetNamingMode;
  customName?: string;
}

export interface QuickXnetPinPairResult {
  pin1: string;
  net1: string;
  pin2: string;
  net2: string;
  xnet: string;
  renamedFrom?: string;
  renamedTo?: string;
  namingNote?: string;
}

export interface QuickXnetItemResult {
  refdes: string;
  status: "created" | "removed" | "skipped" | "failed";
  reason: string;
  model: string;
  xnets: string[];
  pairs: QuickXnetPinPairResult[];
}

export interface QuickXnetPickResult {
  ok: boolean;
  mode: "pick";
  actionMode: QuickXnetActionMode;
  compsProcessed: number;
  createdCount: number;
  removedCount: number;
  skippedCount: number;
  failedCount: number;
  xnetsAffected: number;
}

export interface QuickXnetApplyResult {
  ok: boolean;
  mode: "selected";
  actionMode: QuickXnetActionMode;
  compsProcessed: number;
  createdCount: number;
  removedCount: number;
  skippedCount: number;
  failedCount: number;
  xnetsAffected: number;
  items: QuickXnetItemResult[];
}

export interface QuickXnetRemoveResult {
  ok: boolean;
  removedCount: number;
  skippedCount: number;
  xnetsAffected: number;
}

export interface QuickXnetFocusResult {
  ok: boolean;
  xnetName: string;
  netCount: number;
  highlighted?: boolean;
}

export interface QuickXnetClearHighlightResult {
  ok: boolean;
  cleared: boolean;
}

export interface QuickXnetRenamePayload {
  xnetName: string;
  mode: QuickXnetRenameMode;
  targetValue?: string;
  renameSourceNet?: string;
}

export interface QuickXnetRenameResult {
  ok: boolean;
  oldXnetName: string;
  newXnetName: string;
  modeApplied: QuickXnetRenameMode;
  selectedNet: string;
  renamedNetFrom: string;
  renamedNetTo: string;
  nets: string[];
}

export interface QuickXnetStagedCandidate {
  refdes: string;
  value: string;
  pin1: string;
  net1: string;
  pin2: string;
  net2: string;
  currentXnet: string;
}

export interface QuickXnetSkippedInfo {
  refdes: string;
  reason: string;
}

export interface QuickXnetStageOptionsPayload {
  skipPowerNets: boolean;
  onlyDiscrete: boolean;
  overwriteExisting: boolean;
}

export interface QuickXnetStagePickResult {
  ok: boolean;
  mode: "stage_pick";
  compsProcessed: number;
  stagedCount: number;
  skippedCount: number;
}

export interface QuickXnetInspectSelectedResult {
  ok: boolean;
  mode: "inspect_selected";
  compsProcessed: number;
  stagedCount: number;
  skippedCount: number;
  items: QuickXnetStagedCandidate[];
  skipped: QuickXnetSkippedInfo[];
}

export interface QuickXnetCommitRowPayload {
  refdes: string;
  pin1: string;
  pin2: string;
  namingMode: QuickXnetRenameMode;
  targetValue: string;
}

export interface QuickXnetCommitStagedPayload {
  items: QuickXnetCommitRowPayload[];
  overwriteExisting?: boolean;
}

export interface QuickXnetCommitStagedResult {
  ok: boolean;
  mode: "commit_staged";
  actionMode: QuickXnetActionMode;
  compsProcessed: number;
  createdCount: number;
  removedCount: number;
  skippedCount: number;
  failedCount: number;
  xnetsAffected: number;
  items: QuickXnetItemResult[];
}

// ── PCB Color Preset & Reuse types ──

export type BuiltinColorPresetId =
  | "ad"
  | "kicad"
  | "lceda"
  | "pads-green"
  | "pads-red"
  | "allegro-soft";

export interface ColorPresetContext {
  ok: boolean;
  designName: string;
  etchLayers: string[];
  layerCount: number;
  transparencyGlobal: number;
  transparencyShape: number;
  gndNetCount: number;
  hasBackup: boolean;
}

export interface ColorPresetApplyPayload {
  presetId: BuiltinColorPresetId;
  highlightGnd: boolean;
  gndColor?: number;
  transparencyGlobal: number;
  transparencyShape: number;
  resetPalette: boolean;
}

export interface ColorPresetApplyResult {
  ok: boolean;
  presetId: string;
  layersUpdated: number;
  gndNetsColored: number;
  hasBackup: boolean;
}

export interface ColorPresetRestoreResult {
  ok: boolean;
  layersRestored: number;
}

export interface ColorPresetCaptureResult {
  ok: boolean;
  designName: string;
  layerCount: number;
  entries: string;
  swatches: string[];
  transparencyGlobal: number;
  transparencyShape: number;
}

export interface ColorPresetApplyCustomPayload {
  entries: string;
  transparencyGlobal: number;
  transparencyShape: number;
}

export interface ColorPresetApplyCustomResult {
  ok: boolean;
  layersUpdated: number;
  hasBackup: boolean;
}

export interface SavedCustomColorPreset {
  id: string;
  name: string;
  sourceDesign: string;
  layerCount: number;
  entries: string;
  swatches: string[];
  transparencyGlobal: number;
  transparencyShape: number;
  createdAt: number;
}

// ── Allegro Library Path Manager types ──

export type LibPathVarName = "psmpath" | "padpath" | "steppath" | "devpath";

export interface LibPathEntry {
  path: string;
  exists: boolean;
  isRelative: boolean;
}

export interface LibPathSnapshot {
  ok: boolean;
  designName: string;
  envFile: string;
  hasBackup: boolean;
  paths: Record<LibPathVarName, LibPathEntry[]>;
}

export interface LibPathSetVarPayload {
  varName: LibPathVarName;
  paths: string[];
  persistEnv: boolean;
}

export interface LibPathAddToVarsPayload {
  dirPath: string;
  vars: LibPathVarName[];
  persistEnv: boolean;
  position?: "prepend" | "append";
}

// ── Allegro ENV Shortcut Manager types ──

export type ShortcutKind = "funckey" | "alias";
export type EnvShortcutScope = "env" | "session";
export type EnvShortcutLiveSyncState =
  | "synced"
  | "out_of_sync"
  | "unbound_live"
  | "disabled"
  | "shadowed"
  | "offline";

export interface EnvFileCandidate {
  path: string;
  source: string;
  exists: boolean;
  active: boolean;
}

export interface EnvShortcutEntry {
  id: string;
  lineNumber: number;
  kind: ShortcutKind;
  key: string;
  canonicalKey: string;
  command: string;
  liveCommand: string;
  comment: string;
  enabled: boolean;
  rawLine: string;
  isDuplicate: boolean;
  isShadowedByLater: boolean;
  duplicateLines: number[];
  shadowedByTelenv: boolean;
  overridesTelenv: boolean;
  liveSyncState: EnvShortcutLiveSyncState;
  liveActualCommand?: string | null;
  liveActualKind?: ShortcutKind | null;
  liveProtected: boolean;
}

export interface TelenvShortcutEntry {
  lineNumber: number;
  kind: ShortcutKind;
  key: string;
  canonicalKey: string;
  command: string;
  liveCommand: string;
  comment: string;
  overriddenByLocal: boolean;
}

export interface LiveOnlyShortcut {
  kind: ShortcutKind;
  key: string;
  canonicalKey: string;
  command: string;
  protected: boolean;
}

export interface EnvShortcutSnapshot {
  ok: boolean;
  envFile: string;
  exists: boolean;
  source: string;
  encoding: string;
  lineEnding: string;
  designName: string;
  allegroOnline: boolean;
  telenvFile: string;
  candidates: EnvFileCandidate[];
  entries: EnvShortcutEntry[];
  telenvEntries: TelenvShortcutEntry[];
  liveOnlyEntries: LiveOnlyShortcut[];
  sourceTelenvLines: number[];
  trailingSourceTelenvLine?: number | null;
  userPrefsLine?: number | null;
  duplicateCount: number;
  outOfSyncCount: number;
  hasUndo: boolean;
  undoDepth: number;
  backupPath?: string | null;
  liveSyncApplied?: number | null;
  liveSyncFailed?: number | null;
  liveSyncErrors: string[];
}

export interface EnvRawContent {
  envFile: string;
  exists: boolean;
  encoding: string;
  lineEnding: string;
  content: string;
}

export interface EnvShortcutSaveEntryPayload {
  filePath?: string;
  lineNumber?: number;
  kind: ShortcutKind;
  key: string;
  command: string;
  comment?: string;
  enabled: boolean;
  scope?: EnvShortcutScope;
}

export interface EnvShortcutToggleEntryPayload {
  filePath?: string;
  lineNumber: number;
  enabled: boolean;
  scope?: EnvShortcutScope;
}

export interface EnvShortcutDeleteEntryPayload {
  filePath?: string;
  lineNumber: number;
  scope?: EnvShortcutScope;
}

export interface EnvShortcutSaveRawPayload {
  filePath?: string;
  content: string;
  syncLive?: boolean;
}

export interface TemplateShortcutItem {
  kind: ShortcutKind;
  key: string;
  command: string;
  comment?: string;
}

export interface EnvShortcutApplyTemplatePayload {
  filePath?: string;
  items: TemplateShortcutItem[];
  conflictMode?: "skip" | "overwrite";
  scope?: EnvShortcutScope;
}

// ── Footprint Hub (Library Browser, Overlay/Diff, Audit, Batch Normalize & Light Edit) ──

export interface FootprintHubConfig {
  draDirs: string[];
  psmDirs: string[];
  padDirs: string[];
  psmOutputDir: string;
  includeSubdirs: boolean;
  encryptedEnvMode: boolean;
}

export interface FootprintHubEnvDetect {
  allegroDetected: boolean;
  cadenceVersion: string;
  cadenceRoot: string;
  allegroExe: string;
  envFilesRead: string[];
  draDirs: string[];
  psmDirs: string[];
  padDirs: string[];
  defaultPsmOutputDir: string;
  padCount: number;
}

export interface FootprintAuditIssue {
  code: string;
  severity: "error" | "warn" | "info" | string;
  message: string;
}

export interface FootprintPreview {
  bb: [number, number, number, number];
  pads: [number, number, number, number, number][];
  lines: [number, number, number, number, number][];
  padGeoms?: [number, number][][][];
  padInsts?: [number, number, number, number][];
  holes?: [number, number, number, number, number, number][];
  filledEtch?: [number, number][][];
}

export interface FootprintCatalogItem {
  id: string;
  name: string;
  nameKey: string;
  draPath?: string | null;
  draSize: number;
  draMtimeMs: number;
  psmPath?: string | null;
  psmSize: number;
  psmMtimeMs: number;
  sourceKind: "both" | "dra_only" | "psm_only" | string;
  psmOutdated: boolean;
  duplicateDraPaths: string[];
  duplicatePsmPaths: string[];
  indexed: boolean;
  indexedFrom?: "dra" | "psm" | string | null;
  loadError?: string | null;
  units: string;
  symbolType: string;
  widthMm: number;
  heightMm: number;
  bBoxMm: [number, number, number, number];
  pinCount: number;
  thCount: number;
  smdCount: number;
  mountType: "SMD" | "PTH" | "MIX" | "NONE" | string;
  estimatedPitchMm?: number | null;
  padstacks: string[];
  missingPadstacks: string[];
  hasPlaceBound: boolean;
  placeBoundHeightMax?: string | null;
  placeBoundHeightMin?: string | null;
  hasSilk: boolean;
  hasAssembly: boolean;
  hasRefDesSilk: boolean;
  hasRefDesAssy: boolean;
  hasSolderMask: boolean;
  hasPaste: boolean;
  silkOverPadCount: number;
  missingMaskPinCount: number;
  missingPastePinCount: number;
  pathCount: number;
  shapeCount: number;
  textCount: number;
  issues: FootprintAuditIssue[];
  preview?: FootprintPreview | null;
}

export interface FootprintAuditSummary {
  total: number;
  indexed: number;
  bothCount: number;
  draOnlyCount: number;
  psmOnlyCount: number;
  outdatedCount: number;
  duplicateNameCount: number;
  loadErrorCount: number;
  missingPadstackCount: number;
  missingPlaceBoundCount: number;
  missingHeightCount: number;
  missingRefDesCount: number;
  silkOverPadItems: number;
  missingMaskPasteItems: number;
  itemsWithErrors: number;
  itemsWithWarnings: number;
  totalPadFiles: number;
  orphanPads: string[];
  orphanPadsComplete: boolean;
}

export interface FootprintScanResult {
  items: FootprintCatalogItem[];
  padNames: string[];
  summary: FootprintAuditSummary;
  cacheDir: string;
  scanMs: number;
}

export interface FootprintHubProgress {
  phase: "index" | "compile" | "done" | string;
  done: number;
  total: number;
  current: string;
  succeeded: number;
  failed: number;
  cancelled: boolean;
}

export interface FootprintDetailPin {
  n: string;
  x: number;
  y: number;
  r: number;
  ps: string;
  th: boolean;
  p: Partial<Record<"ET" | "EB" | "SMT" | "SMB" | "PMT" | "PMB", string>>;
  h: { t: string; w: number; h: number; ox: number; oy: number } | null;
}

export interface FootprintDetailData {
  name: string;
  symbolType?: string;
  sourceKind?: "dra" | "psm";
  units?: string;
  heightMax?: string | null;
  heightMin?: string | null;
  bBox?: [number, number, number, number];
  layers: string[];
  textBlocks?: { id: string; h: number; w: number; pw: number }[];
  padGeoms: Record<string, unknown[][]>;
  pins: FootprintDetailPin[];
  paths: { l: string; s: (string | number)[][] }[];
  shapes: { l: string; o: (string | number)[][]; v?: (string | number)[][][] }[];
  texts: {
    l: string;
    t: string;
    x: number;
    y: number;
    r: number;
    j: string;
    m: boolean;
    h: number;
    w?: number;
    pw?: number;
    tb?: string;
    st?: [number, number][][];
  }[];
}

export interface FootprintDetailResult {
  item?: FootprintCatalogItem | null;
  detail: FootprintDetailData;
  fromCache?: boolean;
}

export interface FootprintEngineStatus {
  mode: "gui_bridge" | "warming" | "warm_worker" | "on_demand" | "stopped";
  detail: string;
}

export interface IndexBatchPayload {
  config: FootprintHubConfig;
  ids?: string[];
  force?: boolean;
  batchSize?: number;
}

export interface IndexBatchResult {
  requested: number;
  succeeded: number;
  failed: number;
  cancelled: boolean;
  elapsedMs: number;
  warning?: string | null;
  scan: FootprintScanResult;
}

export interface CompilePsmPayload {
  config: FootprintHubConfig;
  draPaths: string[];
  outputDir?: string;
}

export interface BatchFileReceipt {
  draPath: string;
  name: string;
  ok: boolean;
  psmPath?: string | null;
  backupPath?: string | null;
  message: string;
}

export interface BatchActionResult {
  total: number;
  succeeded: number;
  failed: number;
  elapsedMs: number;
  results: BatchFileReceipt[];
  scan: FootprintScanResult;
}

export interface NormalizeOps {
  silkWidthMm?: number;
  refDesTextBlock?: string;
  centerRefDes?: boolean;
  centerValue?: boolean;
  originMode?: "pins_center" | "pin1" | "place_bound_center";
  replacePadFrom?: string;
  replacePadTo?: string;
  placeBoundHeightMax?: string;
}

export interface BatchNormalizePayload {
  config: FootprintHubConfig;
  draPaths: string[];
  createBackup?: boolean;
  compilePsm?: boolean;
  psmOutputDir?: string;
  ops: NormalizeOps;
}

export interface PinEditOp {
  op: "update" | "add" | "delete";
  origNumber: string;
  origXMm: number;
  origYMm: number;
  number: string;
  xMm: number;
  yMm: number;
  rotation: number;
  padstack: string;
}

export interface TextEditOp {
  op: "update" | "add" | "delete";
  origLayer?: string;
  layer: string;
  origText: string;
  origXMm: number;
  origYMm: number;
  text: string;
  xMm: number;
  yMm: number;
  rotation: number;
  justify: string;
  mirrored: boolean;
  textBlock: string;
}

export interface PlaceBoundEditOp {
  heightMax?: string | null;
  heightMin?: string | null;
  createIfMissing?: boolean;
}

export interface EditDraPayload {
  config: FootprintHubConfig;
  id: string;
  draPath: string;
  createBackup?: boolean;
  compilePsm?: boolean;
  psmOutputDir?: string;
  pinEdits: PinEditOp[];
  textEdits: TextEditOp[];
  placeBoundEdit?: PlaceBoundEditOp | null;
}

export interface EditDraResult {
  ok: boolean;
  draPath: string;
  psmPath?: string | null;
  backupPath?: string | null;
  appliedNotes: string[];
  elapsedMs: number;
  item: FootprintCatalogItem;
  detail?: FootprintDetailData | null;
  summary?: FootprintAuditSummary | null;
}

export type PadFigureKind =
  | "RECTANGLE"
  | "ROUNDED_RECTANGLE"
  | "SQUARE"
  | "CIRCLE"
  | "OBLONG_X"
  | "OBLONG_Y"
  | "OCTAGON"
  | "SHAPE"
  | "OTHER";

export interface PadLayerDim {
  enabled: boolean;
  figure: PadFigureKind;
  rawFigure: string;
  widthMm: number;
  heightMm: number;
  cornerRadiusMm?: number;
  corners?: string | null;
  offsetXMm: number;
  offsetYMm: number;
  shapeName?: string | null;
  flashName?: string | null;
  contours?: unknown[][] | null;
  shapeExpandMm?: number;
  shapeSourceLayer?: "SELF" | "COPPER" | null;
}

export interface PadDrillSpec {
  holeType: "NONE" | "CIRCLE_DRILL" | "OVAL_SLOT" | "RECTANGLE_SLOT";
  plating: "PLATED" | "NON_PLATED" | "OPTIONAL";
  widthMm: number;
  heightMm: number;
  offsetXMm: number;
  offsetYMm: number;
}

export interface PadstackSpec {
  name: string;
  filePath: string;
  isStandardLib: boolean;
  defaultSaveDir: string;
  isThrough: boolean;
  primaryEtchLayer: "TOP" | "BOTTOM";
  drill: PadDrillSpec;
  copper: PadLayerDim;
  internalCopper: PadLayerDim;
  bottomCopper: PadLayerDim;
  antiPad: PadLayerDim;
  thermalPad: PadLayerDim;
  solderMaskTop: PadLayerDim;
  solderMaskBot: PadLayerDim;
  pasteMaskTop: PadLayerDim;
  pasteMaskBot: PadLayerDim;
  warnings: string[];
  availableShapes?: string[];
  defaultSsmDir?: string;
}

export interface ReadPadPayload {
  config: FootprintHubConfig;
  padName: string;
  draPath?: string | null;
}

export interface SavePadPayload {
  config: FootprintHubConfig;
  origName: string;
  origFilePath?: string;
  saveMode: "overwrite" | "save_as" | "create";
  newName: string;
  targetDir: string;
  createBackup?: boolean;
  failIfExists?: boolean;
  spec: PadstackSpec;
  refreshDraPath?: string | null;
  refreshDraId?: string | null;
  replacePinsInDra?: boolean;
  compilePsm?: boolean;
  psmOutputDir?: string;
}

export interface SavePadResult {
  ok: boolean;
  padName: string;
  filePath: string;
  backupPath?: string | null;
  elapsedMs: number;
  notes: string[];
  updatedItem?: FootprintCatalogItem | null;
  updatedDetail?: FootprintDetailData | null;
  scan?: FootprintScanResult | null;
}

// ── Interactive BOM (iBOM) types ──

export interface IbomExportOptions {
  includeCopper: boolean;
  textsAsSvgPaths: boolean;
  excludeDnp: boolean;
  includeInnerLayers?: boolean;
  revision: string;
  company: string;
  encryptedEnvMode: boolean;
}

export interface IbomConfig {
  pcbDirs: string[];
  includeSubdirs: boolean;
  exportOptions: IbomExportOptions;
}

export interface IbomContextResult {
  allegroDetected: boolean;
  cadenceVersion: string;
  allegroExe: string;
  bridgeReady: boolean;
  allegroRunning: boolean;
  selectedPort: number | null;
  sessions: AllegroBridgeSession[];
  cacheDir: string;
  cachedCount: number;
}

export interface IbomPcbFileItem {
  id: string;
  name: string;
  path: string;
  dir: string;
  ext: string;
  size: number;
  mtimeMs: number;
  cached: boolean;
}

export interface IbomScanPayload {
  dirs: string[];
  includeSubdirs: boolean;
  options: IbomExportOptions;
}

export interface IbomScanResult {
  items: IbomPcbFileItem[];
  cacheDir: string;
  scanMs: number;
}

export interface IbomExportBridgedPayload {
  port?: number | null;
  options: IbomExportOptions;
}

export interface IbomExportFilePayload {
  path: string;
  force?: boolean;
  options: IbomExportOptions;
}

export interface IbomExportResult {
  sourceKind: "bridged" | "file" | "json";
  sourcePath: string;
  designName: string;
  fromCache: boolean;
  elapsedMs: number;
  bridgePort?: number | null;
  data: unknown;
}

export interface IbomLocatePayload {
  refdes?: string[];
  netName?: string | null;
  port?: number | null;
}

export interface IbomLocateResult {
  ok: boolean;
  message: string;
}

// ── Utility aliases ──

export type SetFormState = Dispatch<SetStateAction<AppFormState>>;
export type SetSilkState = Dispatch<SetStateAction<SilkState>>;
export type SetStringState = Dispatch<SetStateAction<string>>;
export type FiniteNumberResolver = (value: unknown, fallback?: number) => number;
