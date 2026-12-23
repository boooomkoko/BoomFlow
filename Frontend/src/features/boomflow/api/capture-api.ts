import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type {
  BomDataResult,
  CaptureBatchApplyPropertyEditsPayload,
  CaptureBatchApplyPropertyEditsResult,
  CaptureDeletePartPropertyPayload,
  CaptureDeletePartPropertyResult,
  CaptureHoverCardInteractionPayload,
  CaptureHoverCardResizePayload,
  CaptureHoverCardStatePayload,
  CaptureHoverPartSnapshot,
  CaptureHoverTooltipConfig,
  CaptureHoverTooltipPropsResult,
  CaptureHoverTooltipStatus,
  CaptureHoverUpdatePropertyPayload,
  CaptureHoverUpdatePropertyResult,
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
  }),
  getCaptureHoverTooltipStatus: bindApiMethod<[], CaptureHoverTooltipStatus>(
    "getCaptureHoverTooltipStatus",
    {
      command: "get_capture_hover_tooltip_status",
      useFallback: true,
      fallbackValue: {
        config: {
          enabled: true,
          displayMode: "popup",
          fixedPanelMode: false,
          headerStyle: "banner",
          fields: ["PCB Footprint", "Value", "Description", "Tolerance"],
          skipEmpty: false,
          emptyPlaceholder: "-",
          maxValueLength: 96,
          maxLines: 16,
          showAllProperties: false
        },
        configPath: "",
        persisted: false,
        bridgeSynced: false,
        registered: false,
        registerActionAvailable: false,
        popupHostActive: false
      }
    }
  ),
  saveCaptureHoverTooltipConfig: bindApiMethod<
    [CaptureHoverTooltipConfig],
    CaptureHoverTooltipStatus
  >("saveCaptureHoverTooltipConfig", {
    command: "save_capture_hover_tooltip_config",
    argKey: "payload"
  }),
  scanCaptureHoverTooltipProps: bindApiMethod<
    [{ scope?: "page" | "design" }?],
    CaptureHoverTooltipPropsResult
  >("scanCaptureHoverTooltipProps", {
    command: "scan_capture_hover_tooltip_props",
    argKey: "payload"
  }),
  getCaptureHoverCardState: bindApiMethod<[], CaptureHoverCardStatePayload>(
    "getCaptureHoverCardState",
    {
      command: "get_capture_hover_card_state",
      useFallback: true,
      fallbackValue: {
        part: null,
        config: {
          enabled: true,
          displayMode: "popup",
          fixedPanelMode: false,
          headerStyle: "banner",
          fields: ["PCB Footprint", "Value", "Description", "Tolerance"],
          skipEmpty: false,
          emptyPlaceholder: "-",
          maxValueLength: 96,
          maxLines: 16,
          showAllProperties: false
        },
        pinned: false,
        preview: false
      }
    }
  ),
  setCaptureHoverCardInteraction: bindApiMethod<[CaptureHoverCardInteractionPayload], void>(
    "setCaptureHoverCardInteraction",
    {
      command: "set_capture_hover_card_interaction",
      argKey: "payload",
      useFallback: true,
      fallbackValue: undefined
    }
  ),
  resizeCaptureHoverCard: bindApiMethod<[CaptureHoverCardResizePayload], void>(
    "resizeCaptureHoverCard",
    {
      command: "resize_capture_hover_card",
      argKey: "payload",
      useFallback: true,
      fallbackValue: undefined
    }
  ),
  startCaptureHoverCardDrag: bindApiMethod<[], void>("startCaptureHoverCardDrag", {
    command: "start_capture_hover_card_drag",
    useFallback: true,
    fallbackValue: undefined
  }),
  hideCaptureHoverCard: bindApiMethod<[], void>("hideCaptureHoverCard", {
    command: "hide_capture_hover_card",
    useFallback: true,
    fallbackValue: undefined
  }),
  previewCaptureHoverCard: bindApiMethod<[CaptureHoverPartSnapshot?], void>(
    "previewCaptureHoverCard",
    {
      command: "preview_capture_hover_card",
      argKey: "payload"
    }
  ),
  updateCaptureHoverPartProperty: bindApiMethod<
    [CaptureHoverUpdatePropertyPayload],
    CaptureHoverUpdatePropertyResult
  >("updateCaptureHoverPartProperty", {
    command: "update_capture_hover_part_property",
    argKey: "payload"
  }),
  onCaptureHoverCardData: bindSubscriptionMethod<CaptureHoverCardStatePayload>(
    "onCaptureHoverCardData",
    "capture-hover-card:data"
  )
};
