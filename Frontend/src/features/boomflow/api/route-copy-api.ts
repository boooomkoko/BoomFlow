import { bindApiMethod } from "@/features/boomflow/api/transport";
import type {
  RouteCopyCommitResult,
  RouteCopyExtractPayload,
  RouteCopyExtractResult,
  RouteCopyFocusPayload,
  RouteCopyPreviewPayload,
  RouteCopyPreviewResult,
  RouteCopySessionsPayload,
  RouteCopySessionsResult,
  RouteCopyUndoPayload,
  RouteCopyUndoResult
} from "@/features/boomflow/generated";

export const routeCopyApi = {
  routeCopyGetSessions: bindApiMethod<[RouteCopySessionsPayload], RouteCopySessionsResult>(
    "routeCopyGetSessions",
    {
      command: "route_copy_get_sessions",
      argKey: "payload"
    }
  ),
  routeCopyExtract: bindApiMethod<[RouteCopyExtractPayload], RouteCopyExtractResult>(
    "routeCopyExtract",
    {
      command: "route_copy_extract",
      argKey: "payload"
    }
  ),
  routeCopyPreview: bindApiMethod<[RouteCopyPreviewPayload], RouteCopyPreviewResult>(
    "routeCopyPreview",
    {
      command: "route_copy_preview",
      argKey: "payload"
    }
  ),
  routeCopyCommit: bindApiMethod<[RouteCopyPreviewPayload], RouteCopyCommitResult>(
    "routeCopyCommit",
    {
      command: "route_copy_commit",
      argKey: "payload"
    }
  ),
  routeCopyUndo: bindApiMethod<[RouteCopyUndoPayload], RouteCopyUndoResult>("routeCopyUndo", {
    command: "route_copy_undo",
    argKey: "payload"
  }),
  routeCopyFocusBbox: bindApiMethod<[RouteCopyFocusPayload], boolean>("routeCopyFocusBbox", {
    command: "route_copy_focus_bbox",
    argKey: "payload"
  })
};
