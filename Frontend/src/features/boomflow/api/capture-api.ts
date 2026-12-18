import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type {
  BomDataResult,
  CaptureBatchApplyPropertyEditsPayload,
  CaptureBatchApplyPropertyEditsResult,
  CaptureDeletePartPropertyPayload,
  CaptureDeletePartPropertyResult,
  CaptureInspectSelectedPartsPayload,
  CaptureInspectSelectedPartsResult,
  CaptureLocatePartPayload,
  CaptureLocatePartResult,
  CaptureNcHotkeyConfigPayload,
  CaptureNcHotkeyEventPayload,
  CaptureNcHotkeyStatus,
  CaptureOffpageApplyMissingPayload,
  CaptureOffpageAuditResult,
  CaptureOffpageAuditScope,
  CaptureOffpageCreatePayload,
  CaptureOffpageRealignResult,
  CaptureOffpageResult,
  CaptureOffpageSelectByNetPayload,
  CaptureOffpageSelectByNetResult,
  CaptureOffpageSelectionResult,
  CapturePartAnnotationPayload,
  CapturePartAnnotationResult,
  CapturePropertyManagerDataResult,
  CapturePropertyManagerScope,
  CaptureUpdatePartPropertiesPayload,
  CaptureUpdatePartPropertiesResult,
  ReannotatePayload,
  ReannotateResult
} from "@/features/boomflow/types";

export const captureApi = {
  getCaptureBomData: bindApiMethod<[Record<string, unknown>?], BomDataResult>("getCaptureBomData", {
    command: "get_capture_bom_data",
    argKey: "payload"
  }),
  annotateCaptureParts: bindApiMethod<[CapturePartAnnotationPayload], CapturePartAnnotationResult>(
    "annotateCaptureParts",
    { command: "annotate_capture_parts", argKey: "payload" }
  ),
  inspectCaptureSelectedParts: bindApiMethod<
    [CaptureInspectSelectedPartsPayload?],
    CaptureInspectSelectedPartsResult
  >("inspectCaptureSelectedParts", {
    command: "inspect_capture_selected_parts",
    argKey: "payload"
  }),
  syncCaptureNcHotkeys: bindApiMethod<[CaptureNcHotkeyConfigPayload], CaptureNcHotkeyStatus>(
    "syncCaptureNcHotkeys",
    {
      command: "sync_capture_nc_hotkeys",
      argKey: "payload",
      useFallback: true,
      fallbackValue: {
        active: false,
        supported: false,
        onlyCadenceOrBoomflow: true,
        boundCount: 0
      }
    }
  ),
  onCaptureNcHotkey: bindSubscriptionMethod<CaptureNcHotkeyEventPayload>(
    "onCaptureNcHotkey",
    "capture-nc:hotkey"
  ),
  captureReannotate: bindApiMethod<[ReannotatePayload], ReannotateResult>("captureReannotate", {
    command: "capture_reannotate",
    argKey: "payload"
  }),
  createCaptureOffpage: bindApiMethod<[CaptureOffpageCreatePayload], CaptureOffpageResult>(
    "createCaptureOffpage",
    { command: "create_capture_offpage", argKey: "payload" }
  ),
  inspectCaptureOffpageSelection: bindApiMethod<[], CaptureOffpageSelectionResult>(
    "inspectCaptureOffpageSelection",
    { command: "inspect_capture_offpage_selection" }
  ),
  flipCaptureOffpageDirection: bindApiMethod<[], CaptureOffpageResult>(
    "flipCaptureOffpageDirection",
    { command: "flip_capture_offpage_direction" }
  ),
  realignCaptureOffpageNames: bindApiMethod<
    [{ scope?: "selection" | "page"; fallbackToPage?: boolean }?],
    CaptureOffpageRealignResult
  >("realignCaptureOffpageNames", {
    command: "realign_capture_offpage_names",
    argKey: "payload"
  }),
  auditCaptureOffpage: bindApiMethod<
    [{ scope?: CaptureOffpageAuditScope }?],
    CaptureOffpageAuditResult
  >("auditCaptureOffpage", {
    command: "audit_capture_offpage",
    argKey: "payload"
  }),
  applyCaptureOffpageMissing: bindApiMethod<
    [CaptureOffpageApplyMissingPayload],
    CaptureOffpageResult
  >("applyCaptureOffpageMissing", {
    command: "apply_capture_offpage_missing",
    argKey: "payload"
  }),
  selectCaptureOffpageByNet: bindApiMethod<
    [CaptureOffpageSelectByNetPayload],
    CaptureOffpageSelectByNetResult
  >("selectCaptureOffpageByNet", {
    command: "select_capture_offpage_by_net",
    argKey: "payload"
  }),
  getCapturePropertyManagerData: bindApiMethod<
    [{ scope?: CapturePropertyManagerScope }?],
    CapturePropertyManagerDataResult
  >("getCapturePropertyManagerData", {
    command: "get_capture_property_manager_data",
    argKey: "payload"
  }),
  locateCapturePart: bindApiMethod<[CaptureLocatePartPayload], CaptureLocatePartResult>(
    "locateCapturePart",
    { command: "locate_capture_part", argKey: "payload" }
  ),
  updateCapturePartProperties: bindApiMethod<
    [CaptureUpdatePartPropertiesPayload],
    CaptureUpdatePartPropertiesResult
  >("updateCapturePartProperties", {
    command: "update_capture_part_properties",
    argKey: "payload"
  }),
  deleteCapturePartProperty: bindApiMethod<
    [CaptureDeletePartPropertyPayload],
    CaptureDeletePartPropertyResult
  >("deleteCapturePartProperty", {
    command: "delete_capture_part_property",
    argKey: "payload"
  }),
  batchApplyCapturePropertyEdits: bindApiMethod<
    [CaptureBatchApplyPropertyEditsPayload],
    CaptureBatchApplyPropertyEditsResult
  >("batchApplyCapturePropertyEdits", {
    command: "batch_apply_capture_property_edits",
    argKey: "payload"
  })
};
