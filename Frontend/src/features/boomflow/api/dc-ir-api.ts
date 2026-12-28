import { bindApiMethod } from "@/features/boomflow/api/transport";
import type {
  DcIrBoardContext,
  DcIrDemoInfo,
  DcIrExtractNetPayload,
  DcIrFocusPayload,
  DcIrLoadDemoPayload,
  DcIrNetGeometry,
  DcIrSolvePayload,
  DcIrSolveResult
} from "@/features/boomflow/generated";

export const dcIrApi = {
  dcIrListDemos: bindApiMethod<[], DcIrDemoInfo[]>("dcIrListDemos", {
    command: "dc_ir_list_demos"
  }),
  dcIrLoadDemo: bindApiMethod<[DcIrLoadDemoPayload], DcIrNetGeometry>("dcIrLoadDemo", {
    command: "dc_ir_load_demo",
    argKey: "payload"
  }),
  dcIrGetBoardContext: bindApiMethod<[], DcIrBoardContext>("dcIrGetBoardContext", {
    command: "dc_ir_get_board_context"
  }),
  dcIrExtractNet: bindApiMethod<[DcIrExtractNetPayload], DcIrNetGeometry>("dcIrExtractNet", {
    command: "dc_ir_extract_net",
    argKey: "payload"
  }),
  dcIrSolve: bindApiMethod<[DcIrSolvePayload], DcIrSolveResult>("dcIrSolve", {
    command: "dc_ir_solve",
    argKey: "payload"
  }),
  dcIrFocusPoint: bindApiMethod<[DcIrFocusPayload], void>("dcIrFocusPoint", {
    command: "dc_ir_focus_point",
    argKey: "payload"
  }),
  dcIrClearHighlight: bindApiMethod<[], void>("dcIrClearHighlight", {
    command: "dc_ir_clear_highlight"
  })
};
