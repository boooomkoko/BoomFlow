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
    bridge_events::BridgeEventEnvelope,
    design_qa,
    error::CommandError,
    layer_view,
    lcsc::ir,
    models,
    quick_export,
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
    export_type::<layer_view::LayerViewHotkeyStatus>(&out_dir, &mut names);
    export_type::<layer_view::LayerViewHotkeyAppliedEvent>(&out_dir, &mut names);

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
