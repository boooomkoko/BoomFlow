import { bindApiMethod } from "@/features/boomflow/api/transport";
import type {
  AutoRefDesApplyResult,
  AutoRefDesClearOverlayPayload,
  AutoRefDesClearOverlayResult,
  AutoRefDesCompactTextBlocksResult,
  AutoRefDesDljlAutoPlacePayload,
  AutoRefDesDljlAutoPlaceResult,
  AutoRefDesDljlChangeLayerPayload,
  AutoRefDesDljlLayerInfo,
  AutoRefDesDljlLocatePayload,
  AutoRefDesDljlLocateResult,
  AutoRefDesDljlUpdateUnplacedPayload,
  AutoRefDesDljlUpdateUnplacedResult,
  AutoRefDesFocusPayload,
  AutoRefDesFocusResult,
  AutoRefDesLinksPayload,
  AutoRefDesLinksResult,
  AutoRefDesOptions,
  AutoRefDesPickResult,
  AutoRefDesRunPayload,
  AutoRefDesRunResult,
  AutoRefDesSolveResult,
  AutoRefDesSyncViewPayload,
  AutoRefDesSyncViewResult,
  AutoRefDesUndoResult,
  AutoRefDesUpsertTextBlockPayload,
  AutoRefDesUpsertTextBlockResult
} from "@/features/boomflow/generated";

export const autoRefdesApi = {
  autoRefdesScan: bindApiMethod<[AutoRefDesOptions], AutoRefDesSolveResult>("autoRefdesScan", {
    command: "auto_refdes_scan",
    argKey: "options"
  }),
  autoRefdesSolve: bindApiMethod<[AutoRefDesOptions], AutoRefDesSolveResult>("autoRefdesSolve", {
    command: "auto_refdes_solve",
    argKey: "options"
  }),
  autoRefdesPick: bindApiMethod<[], AutoRefDesPickResult>("autoRefdesPick", {
    command: "auto_refdes_pick"
  }),
  autoRefdesRun: bindApiMethod<[AutoRefDesRunPayload], AutoRefDesRunResult>("autoRefdesRun", {
    command: "auto_refdes_run",
    argKey: "payload"
  }),
  autoRefdesRunFontOnly: bindApiMethod<[AutoRefDesRunPayload], AutoRefDesRunResult>(
    "autoRefdesRunFontOnly",
    {
      command: "auto_refdes_run_font_only",
      argKey: "payload"
    }
  ),
  autoRefdesApply: bindApiMethod<[AutoRefDesOptions], AutoRefDesApplyResult>("autoRefdesApply", {
    command: "auto_refdes_apply",
    argKey: "options"
  }),
  autoRefdesApplyFontOnly: bindApiMethod<[AutoRefDesOptions], AutoRefDesApplyResult>(
    "autoRefdesApplyFontOnly",
    {
      command: "auto_refdes_apply_font_only",
      argKey: "options"
    }
  ),
  autoRefdesUpsertTextBlock: bindApiMethod<
    [AutoRefDesUpsertTextBlockPayload],
    AutoRefDesUpsertTextBlockResult
  >("autoRefdesUpsertTextBlock", {
    command: "auto_refdes_upsert_text_block",
    argKey: "payload"
  }),
  autoRefdesCompactTextBlocks: bindApiMethod<[], AutoRefDesCompactTextBlocksResult>(
    "autoRefdesCompactTextBlocks",
    {
      command: "auto_refdes_compact_text_blocks"
    }
  ),
  autoRefdesUndo: bindApiMethod<[], AutoRefDesUndoResult>("autoRefdesUndo", {
    command: "auto_refdes_undo"
  }),
  autoRefdesFocus: bindApiMethod<[AutoRefDesFocusPayload], AutoRefDesFocusResult>(
    "autoRefdesFocus",
    {
      command: "auto_refdes_focus",
      argKey: "payload"
    }
  ),
  autoRefdesToggleLinks: bindApiMethod<[AutoRefDesLinksPayload], AutoRefDesLinksResult>(
    "autoRefdesToggleLinks",
    {
      command: "auto_refdes_toggle_links",
      argKey: "payload"
    }
  ),
  autoRefdesSyncView: bindApiMethod<[AutoRefDesSyncViewPayload], AutoRefDesSyncViewResult>(
    "autoRefdesSyncView",
    {
      command: "auto_refdes_sync_view",
      argKey: "payload"
    }
  ),
  autoRefdesClearOverlay: bindApiMethod<
    [AutoRefDesClearOverlayPayload],
    AutoRefDesClearOverlayResult
  >("autoRefdesClearOverlay", {
    command: "auto_refdes_clear_overlay",
    argKey: "payload"
  }),
  autoRefdesDljlChangeLayer: bindApiMethod<
    [AutoRefDesDljlChangeLayerPayload],
    AutoRefDesDljlLayerInfo
  >("autoRefdesDljlChangeLayer", {
    command: "auto_refdes_dljl_change_layer",
    argKey: "payload"
  }),
  autoRefdesDljlAutoPlace: bindApiMethod<
    [AutoRefDesDljlAutoPlacePayload],
    AutoRefDesDljlAutoPlaceResult
  >("autoRefdesDljlAutoPlace", {
    command: "auto_refdes_dljl_auto_place",
    argKey: "payload"
  }),
  autoRefdesDljlLocatePlace: bindApiMethod<
    [AutoRefDesDljlLocatePayload],
    AutoRefDesDljlLocateResult
  >("autoRefdesDljlLocatePlace", {
    command: "auto_refdes_dljl_locate_place",
    argKey: "payload"
  }),
  autoRefdesDljlUpdateUnplaced: bindApiMethod<
    [AutoRefDesDljlUpdateUnplacedPayload],
    AutoRefDesDljlUpdateUnplacedResult
  >("autoRefdesDljlUpdateUnplaced", {
    command: "auto_refdes_dljl_update_unplaced",
    argKey: "payload"
  }),
  autoRefdesDljlOpenTextSetup: bindApiMethod<[], void>("autoRefdesDljlOpenTextSetup", {
    command: "auto_refdes_dljl_open_text_setup"
  }),
  autoRefdesDljlExit: bindApiMethod<[], void>("autoRefdesDljlExit", {
    command: "auto_refdes_dljl_exit"
  })
};
