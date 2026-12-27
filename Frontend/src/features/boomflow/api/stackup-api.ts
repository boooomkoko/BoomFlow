import { bindApiMethod } from "@/features/boomflow/api/transport";
import type {
  ImpedanceSolvedCell,
  StackupApplyPayload,
  StackupApplyResult,
  StackupBoardContext,
  StackupDeleteTemplatePayload,
  StackupExportPayload,
  StackupImportFilePayload,
  StackupImportResult,
  StackupImportTextPayload,
  StackupPreset,
  StackupPresetsBundle,
  StackupSaveTemplatePayload,
  StackupSolveMatrixPayload,
  StackupSolveMatrixResult,
  StackupSolveSinglePayload,
  StackupUndoResult
} from "@/features/boomflow/generated";

export const stackupApi = {
  stackupGetPresets: bindApiMethod<[], StackupPresetsBundle>("stackupGetPresets", {
    command: "stackup_get_presets"
  }),
  stackupSaveCustomTemplate: bindApiMethod<[StackupSaveTemplatePayload], StackupPreset[]>(
    "stackupSaveCustomTemplate",
    {
      command: "stackup_save_custom_template",
      argKey: "payload"
    }
  ),
  stackupDeleteCustomTemplate: bindApiMethod<[StackupDeleteTemplatePayload], StackupPreset[]>(
    "stackupDeleteCustomTemplate",
    {
      command: "stackup_delete_custom_template",
      argKey: "payload"
    }
  ),
  stackupGetBoardContext: bindApiMethod<[], StackupBoardContext>("stackupGetBoardContext", {
    command: "stackup_get_board_context"
  }),
  stackupImportFile: bindApiMethod<[StackupImportFilePayload], StackupImportResult>(
    "stackupImportFile",
    {
      command: "stackup_import_file",
      argKey: "payload"
    }
  ),
  stackupImportText: bindApiMethod<[StackupImportTextPayload], StackupImportResult>(
    "stackupImportText",
    {
      command: "stackup_import_text",
      argKey: "payload"
    }
  ),
  stackupSolveMatrix: bindApiMethod<[StackupSolveMatrixPayload], StackupSolveMatrixResult>(
    "stackupSolveMatrix",
    {
      command: "stackup_solve_matrix",
      argKey: "payload"
    }
  ),
  stackupSolveSingle: bindApiMethod<[StackupSolveSinglePayload], ImpedanceSolvedCell>(
    "stackupSolveSingle",
    {
      command: "stackup_solve_single",
      argKey: "payload"
    }
  ),
  stackupApplyToAllegro: bindApiMethod<[StackupApplyPayload], StackupApplyResult>(
    "stackupApplyToAllegro",
    {
      command: "stackup_apply_to_allegro",
      argKey: "payload"
    }
  ),
  stackupUndoLast: bindApiMethod<[], StackupUndoResult>("stackupUndoLast", {
    command: "stackup_undo_last"
  }),
  stackupExportProfile: bindApiMethod<[StackupExportPayload], string>("stackupExportProfile", {
    command: "stackup_export_profile",
    argKey: "payload"
  })
};
