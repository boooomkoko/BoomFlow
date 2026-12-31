//! Deterministic TypeScript contract exporter powered by `ts-rs`.
//!
//! Run via:
//!   `npm run gen:types`
//!   (or `cargo test --manifest-path src-tauri/Cargo.toml --features ts-export export_bindings`)
//!
//! This module is compiled ONLY under `#[cfg(all(test, feature = "ts-export"))]`
//! so production Release builds carry zero runtime or binary-size overhead.

use std::{fs, path::Path};

use ts_rs::TS;

use crate::{
    auto_refdes,
    bridge_events::BridgeEventEnvelope,
    dc_ir,
    design_qa,
    error::CommandError,
    layer_view,
    lcsc::ir,
    models,
    quick_export,
    route_copy,
    sch_diff,
    stackup,
};

fn export_type<T: TS + 'static>(out_dir: &Path, exported_files: &mut Vec<String>) {
    T::export_all_to(out_dir).unwrap_or_else(|err| {
        panic!("Failed to export TypeScript binding for {}: {}", T::name(), err)
    });
    exported_files.push(T::name());
}

#[test]
fn export_bindings() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let out_dir = manifest_dir.join("../src/features/boomflow/generated");
    fs::create_dir_all(&out_dir).expect("create generated bindings directory");

    let mut names = Vec::<String>::new();

    // Error & Core Models (Tier 1)
    export_type::<CommandError>(&out_dir, &mut names);
    export_type::<models::SettingsState>(&out_dir, &mut names);
    export_type::<models::SettingsPatch>(&out_dir, &mut names);
    export_type::<models::AutoDetectPayload>(&out_dir, &mut names);
    export_type::<models::AutoDetectResult>(&out_dir, &mut names);
    export_type::<models::CadenceInstallation>(&out_dir, &mut names);
    export_type::<models::CadenceEnvStatus>(&out_dir, &mut names);
    export_type::<models::SwitchCadenceVersionPayload>(&out_dir, &mut names);
    export_type::<models::SystemFontFamiliesResult>(&out_dir, &mut names);
    export_type::<models::WindowState>(&out_dir, &mut names);
    export_type::<models::EdgeHideStateSnapshot>(&out_dir, &mut names);
    export_type::<models::ResourceUpdateStatus>(&out_dir, &mut names);
    export_type::<models::SaveTempSilkBmpResult>(&out_dir, &mut names);
    export_type::<models::AllegroBridgeSession>(&out_dir, &mut names);
    export_type::<models::BridgeStatus>(&out_dir, &mut names);
    export_type::<models::CaptureDesignSession>(&out_dir, &mut names);
    export_type::<models::CaptureBridgeStatus>(&out_dir, &mut names);
    export_type::<models::SelectAllegroBridgePortPayload>(&out_dir, &mut names);
    export_type::<models::SelectCaptureDesignPayload>(&out_dir, &mut names);
    export_type::<models::DiagnoseCheck>(&out_dir, &mut names);
    export_type::<models::DiagnoseResult>(&out_dir, &mut names);
    export_type::<models::BridgeCommandResult>(&out_dir, &mut names);
    export_type::<models::InstallResult>(&out_dir, &mut names);

    // Bridge Event Contracts (Tier 1)
    export_type::<BridgeEventEnvelope>(&out_dir, &mut names);

    // LCSC IR & Library Generation Contracts (Tier 1)
    export_type::<ir::LcscComponentIr>(&out_dir, &mut names);
    export_type::<ir::LcscBatchFetchResult>(&out_dir, &mut names);
    export_type::<ir::LcscOpenDatasheetResult>(&out_dir, &mut names);
    export_type::<ir::LcscGeneratePayload>(&out_dir, &mut names);
    export_type::<ir::LcscGenerateResult>(&out_dir, &mut names);
    export_type::<ir::LcscProgressEvent>(&out_dir, &mut names);

    // Quick Export V2 Contracts (Tier 1)
    export_type::<quick_export::QuickExportContext>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportFabDrawingPayload>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportFabDrawingResult>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportGerberFormatOptions>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportNamingOptions>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportPdfSheet>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportPdfOptions>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportDxfOptions>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportFilmLayerOverride>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportRunPayload>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportProgressEvent>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportRunResult>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportPathPayload>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportLogResult>(&out_dir, &mut names);
    export_type::<quick_export::QuickExportSaveIbomPayload>(&out_dir, &mut names);

    // Design QA Contracts (Tier 1)
    export_type::<design_qa::DesignQaContext>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaThresholds>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaWaiverEntry>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaIssueItem>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaRuleResult>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaRunPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaProgressEvent>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaReport>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaFocusPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaFocusResult>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaRestoreViewResult>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaRefDesLinksPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaRefDesLinksResult>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaClearOverlayPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaClearOverlayResult>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaFixDanglingPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaFixDanglingResult>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaWaiversPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaWaiversSnapshot>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaExportReportPayload>(&out_dir, &mut names);
    export_type::<design_qa::DesignQaExportReportResult>(&out_dir, &mut names);

    // Layer View & Persistent Hotkey Contracts (Tier 1)
    export_type::<layer_view::LayerViewConductiveLayer>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewArtworkFilm>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewProcessRow>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewProcessMatrix>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewOverlays>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewSubclassItem>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewContext>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewToggleLayersPayload>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewApplyFilmPayload>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewActionPayload>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewSnapshotData>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewApplySnapshotPayload>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewQuickArtworkResult>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewHotkeyBindingInput>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewHotkeyConfigPayload>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewEnvConflict>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewHotkeyStatus>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewHotkeyAppliedEvent>(&out_dir, &mut names);

    // Auto RefDes Silkscreen Placement Contracts (Tier 1)
    export_type::<auto_refdes::AutoRefDesTextBlockInfo>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesContext>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesOptions>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesItemResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesStats>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesPreviewScene>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesSolveResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesPickResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesRunPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesRunResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesApplyResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesUndoResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesFocusPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesFocusResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesLinksPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesLinksResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesSyncViewPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesSyncViewResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesClearOverlayPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesClearOverlayResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesUpsertTextBlockPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesUpsertTextBlockResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesCompactTextBlocksResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlChangeLayerPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlLayerInfo>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlAutoPlacePayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlAutoPlaceResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlLocatePayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlLocateResult>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlUpdateUnplacedPayload>(&out_dir, &mut names);
    export_type::<auto_refdes::AutoRefDesDljlUpdateUnplacedResult>(&out_dir, &mut names);

    // OrCAD Schematic Diff Contracts (Tier 1)
    export_type::<sch_diff::SchPrimitive>(&out_dir, &mut names);
    export_type::<sch_diff::SchTextLabel>(&out_dir, &mut names);
    export_type::<sch_diff::SchSymbolDef>(&out_dir, &mut names);
    export_type::<sch_diff::SchPlacedPin>(&out_dir, &mut names);
    export_type::<sch_diff::SchPagePart>(&out_dir, &mut names);
    export_type::<sch_diff::SchWire>(&out_dir, &mut names);
    export_type::<sch_diff::SchConnector>(&out_dir, &mut names);
    export_type::<sch_diff::SchBlockPin>(&out_dir, &mut names);
    export_type::<sch_diff::SchBlock>(&out_dir, &mut names);
    export_type::<sch_diff::SchTitleBlock>(&out_dir, &mut names);
    export_type::<sch_diff::SchPage>(&out_dir, &mut names);
    export_type::<sch_diff::SchCompPin>(&out_dir, &mut names);
    export_type::<sch_diff::SchComponent>(&out_dir, &mut names);
    export_type::<sch_diff::SchNetPin>(&out_dir, &mut names);
    export_type::<sch_diff::SchNet>(&out_dir, &mut names);
    export_type::<sch_diff::SchDesignDocument>(&out_dir, &mut names);
    export_type::<sch_diff::SchFieldDelta>(&out_dir, &mut names);
    export_type::<sch_diff::SchPinNetDelta>(&out_dir, &mut names);
    export_type::<sch_diff::SchComponentDiff>(&out_dir, &mut names);
    export_type::<sch_diff::SchRenameEvidence>(&out_dir, &mut names);
    export_type::<sch_diff::SchNetDiff>(&out_dir, &mut names);
    export_type::<sch_diff::SchPageDiff>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffCounts>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffResult>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffFileItem>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffScanDirsPayload>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffScanDirsResult>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffLoadPayload>(&out_dir, &mut names);
    export_type::<sch_diff::SchDiffComparePayload>(&out_dir, &mut names);

    // Cross-Board Route Copy Contracts (Tier 1)
    export_type::<route_copy::RouteCopyLayerInfo>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyDiffPair>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPadstackInfo>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyComponentSummary>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopySelectionSummary>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyBoardSummary>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopySessionsPayload>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopySessionsResult>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyExtractPayload>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyAlignTransform>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyLayerMappingRule>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyWidthBucketRule>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyViaMappingRule>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyNetMappingRule>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyCommitOptions>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewPayload>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewPad>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewCompBox>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewRefTrack>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewSegment>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewVia>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyEffectiveTransform>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewStats>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyPreviewResult>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyExtractResult>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyCommitResult>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyUndoPayload>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyUndoResult>(&out_dir, &mut names);
    export_type::<route_copy::RouteCopyFocusPayload>(&out_dir, &mut names);

    // Stackup & Impedance Constraint Manager Contracts (Tier 1)
    export_type::<stackup::StackupLayerRole>(&out_dir, &mut names);
    export_type::<stackup::ImpedanceTargetMode>(&out_dir, &mut names);
    export_type::<stackup::ImpedanceTopology>(&out_dir, &mut names);
    export_type::<stackup::LayerPhysicalClass>(&out_dir, &mut names);
    export_type::<stackup::LayerTopologyOverride>(&out_dir, &mut names);
    export_type::<stackup::StackupLayer>(&out_dir, &mut names);
    export_type::<stackup::StackupPreset>(&out_dir, &mut names);
    export_type::<stackup::ImpedanceRuleConfig>(&out_dir, &mut names);
    export_type::<stackup::SolverOptions>(&out_dir, &mut names);
    export_type::<stackup::CellManualOverride>(&out_dir, &mut names);
    export_type::<stackup::ImpedanceSolvedCell>(&out_dir, &mut names);
    export_type::<stackup::StackupSolveMatrixPayload>(&out_dir, &mut names);
    export_type::<stackup::StackupSolveMatrixResult>(&out_dir, &mut names);
    export_type::<stackup::StackupSolveSinglePayload>(&out_dir, &mut names);
    export_type::<stackup::SpacingConfig>(&out_dir, &mut names);
    export_type::<stackup::StackupBoardLayerSummary>(&out_dir, &mut names);
    export_type::<stackup::StackupBoardCsetSummary>(&out_dir, &mut names);
    export_type::<stackup::StackupBoardContext>(&out_dir, &mut names);
    export_type::<stackup::StackupImportFilePayload>(&out_dir, &mut names);
    export_type::<stackup::StackupImportTextPayload>(&out_dir, &mut names);
    export_type::<stackup::StackupImportResult>(&out_dir, &mut names);
    export_type::<stackup::StackupPresetsBundle>(&out_dir, &mut names);
    export_type::<stackup::StackupSaveTemplatePayload>(&out_dir, &mut names);
    export_type::<stackup::StackupDeleteTemplatePayload>(&out_dir, &mut names);
    export_type::<stackup::StackupApplyOptions>(&out_dir, &mut names);
    export_type::<stackup::StackupApplyPayload>(&out_dir, &mut names);
    export_type::<stackup::StackupApplyResult>(&out_dir, &mut names);
    export_type::<stackup::StackupUndoResult>(&out_dir, &mut names);
    export_type::<stackup::StackupProfileExport>(&out_dir, &mut names);
    export_type::<stackup::StackupExportPayload>(&out_dir, &mut names);

    // 2.5D DC IR Drop & Via Current Analyzer Contracts (Tier 1)
    export_type::<dc_ir::DcIrLayerSpec>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrNetSummary>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrBoardContext>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrPolygon>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrTrace>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrVia>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrPin>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrTerminalRole>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrComponentGroup>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrNetGeometry>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrDemoInfo>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrTerminalSpec>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrMeshQuality>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrSolverOptions>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrExtractNetPayload>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrLoadDemoPayload>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrSolvePayload>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrFocusPayload>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrViaResult>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrTerminalResult>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrHotspot>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrStreamlinePoint>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrStreamline>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrLayerFieldResult>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrVerificationReport>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrSummaryStats>(&out_dir, &mut names);
    export_type::<dc_ir::DcIrSolveResult>(&out_dir, &mut names);

    // Collect all generated .ts stems deterministically for barrel export
    let mut stems: Vec<String> = fs::read_dir(&out_dir)
        .expect("read generated dir")
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            if path.extension()?.to_str()? != "ts" {
                return None;
            }
            let stem = path.file_stem()?.to_str()?.to_string();
            if stem == "index" {
                return None;
            }
            Some(stem)
        })
        .collect();
    stems.sort();

    let mut barrel = String::from(
        "// This file was generated by `npm run gen:types` (ts-rs). Do not edit manually.\n\n",
    );
    for stem in &stems {
        barrel.push_str(&format!("export type {{ {stem} }} from \"./{stem}\";\n"));
    }
    fs::write(out_dir.join("index.ts"), barrel).expect("write generated/index.ts");
}
