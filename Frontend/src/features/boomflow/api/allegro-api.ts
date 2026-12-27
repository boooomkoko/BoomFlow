import { bindApiMethod, bindSubscriptionMethod } from "@/features/boomflow/api/transport";
import type {
  AddDynShapePayload,
  AutoViaPayload,
  BridgeCommandResult,
  ColorPresetApplyCustomPayload,
  ColorPresetApplyCustomResult,
  ColorPresetApplyPayload,
  ColorPresetApplyResult,
  ColorPresetCaptureResult,
  ColorPresetContext,
  ColorPresetRestoreResult,
  DiffViaKeepoutBatchPayload,
  DiffViaKeepoutBatchResult,
  DiffViaKeepoutContext,
  DiffViaKeepoutPickPayload,
  DiffViaKeepoutPickResult,
  EnvRawContent,
  EnvShortcutApplyTemplatePayload,
  EnvShortcutDeleteEntryPayload,
  EnvShortcutSaveEntryPayload,
  EnvShortcutSaveRawPayload,
  EnvShortcutSnapshot,
  EnvShortcutToggleEntryPayload,
  LibPathAddToVarsPayload,
  LibPathSetVarPayload,
  LibPathSnapshot,
  PackageInfo,
  PadCornerVoidApplyResult,
  PadCornerVoidContext,
  PadCornerVoidPayload,
  PadCornerVoidPickResult,
  QuickExportContext,
  QuickExportFabDrawingPayload,
  QuickExportFabDrawingResult,
  QuickExportFileItem,
  QuickExportLogResult,
  QuickExportPayload,
  QuickExportProgressEvent,
  QuickExportRunPayload,
  QuickExportRunResult,
  QuickExportSaveIbomPayload,
  QuickGridsPayload,
  QuickXnetApplyResult,
  QuickXnetClearHighlightResult,
  QuickXnetCommitStagedPayload,
  QuickXnetCommitStagedResult,
  QuickXnetContext,
  QuickXnetFocusResult,
  QuickXnetInspectSelectedResult,
  QuickXnetPayload,
  QuickXnetPickResult,
  QuickXnetRemoveResult,
  QuickXnetRenamePayload,
  QuickXnetRenameResult,
  QuickXnetStageOptionsPayload,
  QuickXnetStagePickResult
} from "@/features/boomflow/types";

export const allegroApi = {
  autoVia: bindApiMethod<[AutoViaPayload], BridgeCommandResult>("autoVia", {
    command: "auto_via",
    argKey: "payload"
  }),
  diffViaKeepoutGetContext: bindApiMethod<[], DiffViaKeepoutContext>("diffViaKeepoutGetContext", {
    command: "diff_via_keepout_get_context"
  }),
  diffViaKeepoutStartPick: bindApiMethod<[DiffViaKeepoutPickPayload], DiffViaKeepoutPickResult>(
    "diffViaKeepoutStartPick",
    { command: "diff_via_keepout_start_pick", argKey: "payload" }
  ),
  diffViaKeepoutBatch: bindApiMethod<[DiffViaKeepoutBatchPayload], DiffViaKeepoutBatchResult>(
    "diffViaKeepoutBatch",
    { command: "diff_via_keepout_batch", argKey: "payload" }
  ),
  padCornerVoidGetContext: bindApiMethod<[], PadCornerVoidContext>("padCornerVoidGetContext", {
    command: "pad_corner_void_get_context"
  }),
  padCornerVoidStartPick: bindApiMethod<[PadCornerVoidPayload], PadCornerVoidPickResult>(
    "padCornerVoidStartPick",
    { command: "pad_corner_void_start_pick", argKey: "payload" }
  ),
  padCornerVoidApplySelected: bindApiMethod<[PadCornerVoidPayload], PadCornerVoidApplyResult>(
    "padCornerVoidApplySelected",
    { command: "pad_corner_void_apply_selected", argKey: "payload" }
  ),
  quickXnetGetContext: bindApiMethod<[], QuickXnetContext>("quickXnetGetContext", {
    command: "quick_xnet_get_context"
  }),
  quickXnetStartPick: bindApiMethod<[QuickXnetPayload], QuickXnetPickResult>(
    "quickXnetStartPick",
    { command: "quick_xnet_start_pick", argKey: "payload" }
  ),
  quickXnetApplySelected: bindApiMethod<[QuickXnetPayload], QuickXnetApplyResult>(
    "quickXnetApplySelected",
    { command: "quick_xnet_apply_selected", argKey: "payload" }
  ),
  quickXnetRemoveByComp: bindApiMethod<[{ refdesList: string[] }], QuickXnetRemoveResult>(
    "quickXnetRemoveByComp",
    { command: "quick_xnet_remove_by_comp", argKey: "payload" }
  ),
  quickXnetFocus: bindApiMethod<[{ xnetName: string }], QuickXnetFocusResult>("quickXnetFocus", {
    command: "quick_xnet_focus",
    argKey: "payload"
  }),
  quickXnetClearHighlight: bindApiMethod<[], QuickXnetClearHighlightResult>(
    "quickXnetClearHighlight",
    { command: "quick_xnet_clear_highlight" }
  ),
  quickXnetRename: bindApiMethod<[QuickXnetRenamePayload], QuickXnetRenameResult>(
    "quickXnetRename",
    { command: "quick_xnet_rename", argKey: "payload" }
  ),
  quickXnetStartStagePick: bindApiMethod<
    [QuickXnetStageOptionsPayload],
    QuickXnetStagePickResult
  >("quickXnetStartStagePick", {
    command: "quick_xnet_start_stage_pick",
    argKey: "payload"
  }),
  quickXnetInspectSelected: bindApiMethod<
    [QuickXnetStageOptionsPayload],
    QuickXnetInspectSelectedResult
  >("quickXnetInspectSelected", {
    command: "quick_xnet_inspect_selected",
    argKey: "payload"
  }),
  quickXnetCommitStaged: bindApiMethod<
    [QuickXnetCommitStagedPayload],
    QuickXnetCommitStagedResult
  >("quickXnetCommitStaged", {
    command: "quick_xnet_commit_staged",
    argKey: "payload"
  }),
  colorPresetGetContext: bindApiMethod<[], ColorPresetContext>("colorPresetGetContext", {
    command: "color_preset_get_context"
  }),
  colorPresetApply: bindApiMethod<[ColorPresetApplyPayload], ColorPresetApplyResult>(
    "colorPresetApply",
    { command: "color_preset_apply", argKey: "payload" }
  ),
  colorPresetRestoreBackup: bindApiMethod<[], ColorPresetRestoreResult>(
    "colorPresetRestoreBackup",
    { command: "color_preset_restore_backup" }
  ),
  colorPresetCaptureBoard: bindApiMethod<[], ColorPresetCaptureResult>("colorPresetCaptureBoard", {
    command: "color_preset_capture_board"
  }),
  colorPresetApplyCustom: bindApiMethod<
    [ColorPresetApplyCustomPayload],
    ColorPresetApplyCustomResult
  >("colorPresetApplyCustom", {
    command: "color_preset_apply_custom",
    argKey: "payload"
  }),
  libPathGetAll: bindApiMethod<[], LibPathSnapshot>("libPathGetAll", {
    command: "lib_path_get_all"
  }),
  libPathSetVar: bindApiMethod<[LibPathSetVarPayload], LibPathSnapshot>("libPathSetVar", {
    command: "lib_path_set_var",
    argKey: "payload"
  }),
  libPathAddToVars: bindApiMethod<[LibPathAddToVarsPayload], LibPathSnapshot>("libPathAddToVars", {
    command: "lib_path_add_to_vars",
    argKey: "payload"
  }),
  libPathRestoreBackup: bindApiMethod<[{ persistEnv: boolean }], LibPathSnapshot>(
    "libPathRestoreBackup",
    { command: "lib_path_restore_backup", argKey: "payload" }
  ),
  envShortcutLoad: bindApiMethod<[{ filePath?: string }?], EnvShortcutSnapshot>("envShortcutLoad", {
    command: "env_shortcut_load",
    argKey: "payload"
  }),
  envShortcutSaveEntry: bindApiMethod<[EnvShortcutSaveEntryPayload], EnvShortcutSnapshot>(
    "envShortcutSaveEntry",
    { command: "env_shortcut_save_entry", argKey: "payload" }
  ),
  envShortcutToggleEntry: bindApiMethod<[EnvShortcutToggleEntryPayload], EnvShortcutSnapshot>(
    "envShortcutToggleEntry",
    { command: "env_shortcut_toggle_entry", argKey: "payload" }
  ),
  envShortcutDeleteEntry: bindApiMethod<[EnvShortcutDeleteEntryPayload], EnvShortcutSnapshot>(
    "envShortcutDeleteEntry",
    { command: "env_shortcut_delete_entry", argKey: "payload" }
  ),
  envShortcutSyncAllLive: bindApiMethod<[{ filePath?: string }?], EnvShortcutSnapshot>(
    "envShortcutSyncAllLive",
    { command: "env_shortcut_sync_all_live", argKey: "payload" }
  ),
  envShortcutFixSourceTelenv: bindApiMethod<[{ filePath?: string }?], EnvShortcutSnapshot>(
    "envShortcutFixSourceTelenv",
    { command: "env_shortcut_fix_source_telenv", argKey: "payload" }
  ),
  envShortcutApplyTemplate: bindApiMethod<[EnvShortcutApplyTemplatePayload], EnvShortcutSnapshot>(
    "envShortcutApplyTemplate",
    { command: "env_shortcut_apply_template", argKey: "payload" }
  ),
  envShortcutUndo: bindApiMethod<[{ filePath?: string }?], EnvShortcutSnapshot>("envShortcutUndo", {
    command: "env_shortcut_undo",
    argKey: "payload"
  }),
  envShortcutReadRaw: bindApiMethod<[{ filePath?: string }?], EnvRawContent>("envShortcutReadRaw", {
    command: "env_shortcut_read_raw",
    argKey: "payload"
  }),
  envShortcutSaveRaw: bindApiMethod<[EnvShortcutSaveRawPayload], EnvShortcutSnapshot>(
    "envShortcutSaveRaw",
    { command: "env_shortcut_save_raw", argKey: "payload" }
  ),
  quickGrids: bindApiMethod<[QuickGridsPayload], BridgeCommandResult>("quickGrids", {
    command: "quick_grids",
    argKey: "payload"
  }),
  quickExport: bindApiMethod<[QuickExportPayload], BridgeCommandResult>("quickExport", {
    command: "quick_export",
    argKey: "payload"
  }),
  quickExportGetContext: bindApiMethod<[], QuickExportContext>("quickExportGetContext", {
    command: "quick_export_get_context"
  }),
  quickExportPlaceFabDrawing: bindApiMethod<
    [QuickExportFabDrawingPayload],
    QuickExportFabDrawingResult
  >("quickExportPlaceFabDrawing", {
    command: "quick_export_place_fab_drawing",
    argKey: "payload"
  }),
  quickExportClearFabDrawing: bindApiMethod<[], QuickExportFabDrawingResult>(
    "quickExportClearFabDrawing",
    {
      command: "quick_export_clear_fab_drawing"
    }
  ),
  quickExportRun: bindApiMethod<[QuickExportRunPayload], QuickExportRunResult>("quickExportRun", {
    command: "quick_export_run",
    argKey: "payload"
  }),
  quickExportRevealPath: bindApiMethod<[{ path: string }], void>("quickExportRevealPath", {
    command: "quick_export_reveal_path",
    argKey: "payload"
  }),
  quickExportReadLog: bindApiMethod<[{ path: string }], QuickExportLogResult>("quickExportReadLog", {
    command: "quick_export_read_log",
    argKey: "payload"
  }),
  quickExportSaveIbom: bindApiMethod<[QuickExportSaveIbomPayload], QuickExportFileItem>(
    "quickExportSaveIbom",
    {
      command: "quick_export_save_ibom",
      argKey: "payload"
    }
  ),
  onQuickExportProgress: bindSubscriptionMethod<QuickExportProgressEvent>(
    "onQuickExportProgress",
    "quick-export-progress"
  ),
  addDynShape: bindApiMethod<[AddDynShapePayload], BridgeCommandResult>("addDynShape", {
    command: "add_dyn_shape",
    argKey: "payload"
  }),
  getSymbolList: bindApiMethod<[], string[]>("getSymbolList", {
    command: "get_symbol_list",
    useFallback: true,
    fallbackValue: []
  }),
  exportSymbols: bindApiMethod<[{ symbols: string[]; outputDir: string }], void>("exportSymbols", {
    command: "export_symbols",
    argKey: "payload"
  }),
  getInstalledPackages: bindApiMethod<[], PackageInfo[]>("getInstalledPackages", {
    command: "get_installed_packages",
    useFallback: true,
    fallbackValue: []
  }),
  installPackage: bindApiMethod<[{ packageId: string }], void>("installPackage", {
    command: "install_package",
    argKey: "payload"
  }),
  uninstallPackage: bindApiMethod<[{ packageId: string }], void>("uninstallPackage", {
    command: "uninstall_package",
    argKey: "payload"
  }),
  updatePackage: bindApiMethod<[{ packageId: string }], void>("updatePackage", {
    command: "update_package",
    argKey: "payload"
  })
};
