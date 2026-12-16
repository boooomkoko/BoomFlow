pub mod allegro_builder;
pub mod client;
pub mod fixer;
pub mod generator;
pub mod ir;
pub mod obj_mesh;
pub mod olb_builder;
pub mod olb_xml;
pub mod parser_std;
pub mod step_cleaner;

use std::fs;
use tauri::AppHandle;

use crate::error::{CommandError, CommandResult};

pub use ir::{
    LcscBatchFetchResult, LcscComponentIr, LcscGeneratePayload, LcscGenerateResult,
    LcscOpenDatasheetResult,
};
pub use obj_mesh::LcscModel3dMesh;

pub fn calibrate_step_model(app: &AppHandle, ir: &mut LcscComponentIr) {
    let Some(step) = ir.step_model.as_mut() else {
        return;
    };
    if step.offset_calibrated || step.uuid.trim().is_empty() {
        return;
    }
    let bounds = client::ensure_obj_model(app, &ir.lcsc_code, &step.uuid)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|txt| obj_mesh::parse_obj_bounds(&txt))
        .or_else(|| {
            client::ensure_step_model(app, &ir.lcsc_code, &step.uuid)
                .ok()
                .and_then(|p| fs::read(p).ok())
                .and_then(|bytes| obj_mesh::parse_step_vertex_bounds(&bytes))
        });
    let Some(bounds) = bounds else {
        return;
    };

    let calibrated = obj_mesh::compute_calibrated_step_offset(
        [step.offset_x_mm, step.offset_y_mm, step.offset_z_mm],
        [
            step.rotation_x_deg,
            step.rotation_y_deg,
            step.rotation_z_deg,
        ],
        &bounds,
    );
    step.offset_x_mm = calibrated[0];
    step.offset_y_mm = calibrated[1];
    step.offset_z_mm = calibrated[2];
    step.model_height_mm = Some(((bounds.size[2] * 100.0).round() / 100.0).max(0.0));
    step.offset_calibrated = true;
}

pub fn fetch_component(
    app: &AppHandle,
    lcsc_code: &str,
    force_refresh: bool,
) -> CommandResult<LcscComponentIr> {
    let normalized = client::normalize_lcsc_code(lcsc_code)?;
    let bundle = client::fetch_component_raw(app, &normalized, force_refresh)?;
    let mut ir = parser_std::parse_standard_component(&normalized, &bundle)?;
    fixer::normalize_and_repair(&mut ir);
    calibrate_step_model(app, &mut ir);
    Ok(ir)
}

pub fn fetch_3d_mesh(
    app: &AppHandle,
    lcsc_code: &str,
    model_uuid: &str,
) -> CommandResult<LcscModel3dMesh> {
    let normalized = client::normalize_lcsc_code(lcsc_code)?;
    let obj_path = client::ensure_obj_model(app, &normalized, model_uuid)?;
    let obj_bytes = fs::read(&obj_path).map_err(|e| {
        CommandError::new(
            "LCSC_OBJ_READ_FAILED",
            "Failed to read cached 3D OBJ preview file.",
            e.to_string(),
        )
    })?;
    let obj_text = String::from_utf8_lossy(&obj_bytes);
    obj_mesh::parse_easyeda_obj(&obj_text)
}

pub fn batch_fetch_components(
    app: &AppHandle,
    lcsc_codes: &[String],
    force_refresh: bool,
) -> CommandResult<LcscBatchFetchResult> {
    let mut items = Vec::new();
    let mut errors = Vec::new();

    for (idx, raw_code) in lcsc_codes.iter().enumerate() {
        if idx > 0 {
            std::thread::sleep(std::time::Duration::from_millis(160));
        }
        match fetch_component(app, raw_code, force_refresh) {
            Ok(ir) => items.push(ir),
            Err(err) => errors.push(ir::LcscFetchErrorItem {
                lcsc_code: raw_code.trim().to_uppercase(),
                code: err.code,
                message: err.message,
                detail: err.detail,
            }),
        }
    }

    Ok(LcscBatchFetchResult { items, errors })
}

pub fn open_datasheet(
    lcsc_code: &str,
    symbol_name: &str,
    datasheet_url: &str,
    target_dir: &str,
) -> CommandResult<LcscOpenDatasheetResult> {
    let normalized = client::normalize_lcsc_code(lcsc_code)?;
    let trimmed_dir = target_dir.trim();
    if trimmed_dir.is_empty() {
        return Err(CommandError::new(
            "LCSC_DATASHEET_DIR_REQUIRED",
            "Please configure a library output folder before saving the datasheet PDF.",
            String::new(),
        ));
    }
    let file_name = if symbol_name.trim().is_empty() {
        format!("{normalized}.pdf")
    } else {
        let safe_sym = fixer::sanitize_cadence_identifier(symbol_name.trim(), 48, &normalized);
        format!("{normalized}_{safe_sym}.pdf")
    };
    let dest_path = std::path::Path::new(trimmed_dir).join(file_name);
    let local_path = client::download_datasheet_pdf_to_path(&dest_path, &normalized, datasheet_url)?;
    Ok(LcscOpenDatasheetResult {
        lcsc_code: normalized,
        local_path: local_path.to_string_lossy().to_string(),
    })
}

pub fn generate_cadence_library(
    app: &AppHandle,
    payload: LcscGeneratePayload,
) -> CommandResult<LcscGenerateResult> {
    generator::run_generate_job(app, payload)
}

#[cfg(test)]
mod spb_e2e_tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::Path;

    #[test]
    #[ignore = "Requires local Cadence SPB 17.2 and cached C165948 bundle"]
    fn verify_c165948_e2e_on_spb_172() {
        let cadence_root = Path::new(r"D:\Cadence\SPB_17.2");
        let allegro_exe = cadence_root.join(r"tools\bin\allegro.exe");
        assert!(allegro_exe.is_file(), "allegro.exe not found");

        let appdata = std::env::var("APPDATA").expect("APPDATA");
        let cache_dir = Path::new(&appdata).join(r"com.boomflow.desktop\lcsc-cache\C165948");
        let bundle_text = fs::read_to_string(cache_dir.join("bundle.json")).expect("bundle.json");
        let bundle: client::RawComponentBundle =
            serde_json::from_str(&bundle_text).expect("parse bundle.json");

        let mut ir = parser_std::parse_standard_component("C165948", &bundle).expect("parse IR");
        fixer::normalize_and_repair(&mut ir);

        // Verify Bug 1: OrCAD symbol rect flush with pins & hollow fill
        let u0 = &ir.symbol.units[0];
        assert_eq!(u0.bbox_mil10, [0, 0, 50, 130], "symbol bbox");
        let left_pins: Vec<_> = u0.pins.iter().filter(|p| p.side == "left").collect();
        let right_pins: Vec<_> = u0.pins.iter().filter(|p| p.side == "right").collect();
        assert!(!left_pins.is_empty() && !right_pins.is_empty());
        for p in &left_pins {
            assert_eq!(p.start_x, 0, "left pin {} start_x", p.number);
            assert_eq!(p.hot_x, -30, "left pin {} hot_x", p.number);
        }
        for p in &right_pins {
            assert_eq!(p.start_x, 50, "right pin {} start_x", p.number);
            assert_eq!(p.hot_x, 80, "right pin {} hot_x", p.number);
        }

        // Verify Bug 2 & 3: OBJ parsing + STEP calibration (if cached OBJ exists)
        let step = ir.step_model.as_mut().expect("step_model");
        let obj_path = cache_dir.join(format!("{}.obj", step.uuid));
        if let Ok(obj_text) = fs::read_to_string(&obj_path) {
            let mesh = obj_mesh::parse_easyeda_obj(&obj_text).expect("parse obj mesh");
            assert!(mesh.triangle_count > 100);
            let bounds = obj_mesh::parse_obj_bounds(&obj_text).expect("parse obj bounds");
            let cal = obj_mesh::compute_calibrated_step_offset(
                [step.offset_x_mm, step.offset_y_mm, step.offset_z_mm],
                [step.rotation_x_deg, step.rotation_y_deg, step.rotation_z_deg],
                &bounds,
            );
            step.offset_x_mm = cal[0];
            step.offset_y_mm = cal[1];
            step.offset_z_mm = cal[2];
            step.model_height_mm = Some((bounds.size[2] * 100.0).round() / 100.0);
            step.offset_calibrated = true;
            assert!((step.offset_y_mm - (-2.45)).abs() < 0.02);
            assert!(step.offset_z_mm.abs() < 0.02);
        }

        // Compile real .olb + real Allegro .dra/.psm + STEP binding into temp dir
        let out_dir = std::env::temp_dir().join("bf_e2e_verify_c165948");
        let _ = fs::remove_dir_all(&out_dir);
        let pcb_dir = out_dir.join("pcb");
        let step_dir = out_dir.join("3D");
        let work_dir = out_dir.join("work");
        fs::create_dir_all(&step_dir).unwrap();

        let step_src = cache_dir.join(format!("{}.step", step.uuid));
        let step_file_name = step.file_name.clone();
        fs::copy(&step_src, step_dir.join(&step_file_name)).expect("copy step");

        // Snapshot real allegro.ini & adlayout/symbol dockState before running Allegro
        let ini_path = Path::new(r"D:\Cadence\SPB_Data\pcbenv\allegro.ini");
        let ini_before = fs::read(ini_path).expect("read allegro.ini");
        let ini_mtime_before = fs::metadata(ini_path).unwrap().modified().unwrap();
        #[cfg(windows)]
        let (ad_before, sym_before) = {
            use winreg::{enums::HKEY_CURRENT_USER, RegKey};
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let ad = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\adlayout")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            let sy = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\symbol")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            (ad, sy)
        };

        let tc = olb_builder::locate_capture_tcl_toolchain(cadence_root).expect("tcl toolchain");
        let olb_target = out_dir.join("VERIFY_C165948.olb");
        let olb_res = olb_builder::build_or_append_olb(
            &tc,
            &olb_target,
            &[ir.clone()],
            false,
            "overwrite",
            &work_dir.join("olb"),
        )
        .expect("build olb");
        assert!(olb_res.olb_path.is_file(), "olb created");

        let mut step_map = BTreeMap::new();
        step_map.insert("C165948".to_string(), step_file_name);
        let alg_res = allegro_builder::build_allegro_batch(
            &allegro_exe,
            Some(cadence_root),
            &pcb_dir,
            Some(&step_dir),
            &[ir],
            &step_map,
            true,
            true,
            false,
            false,
            &work_dir.join("allegro"),
        )
        .expect("build allegro");

        let c_out = alg_res.per_component.get("C165948").expect("C165948 outcome");
        println!("Allegro outcome: {:?}", c_out);
        assert_eq!(c_out.status, "created_with_3d");
        assert!(c_out.dra_path.as_ref().unwrap().is_file());
        assert!(c_out.psm_path.as_ref().unwrap().is_file());

        // Verify Bug 4: allegro.ini & adlayout/symbol dockState byte-for-byte unchanged!
        let ini_after = fs::read(ini_path).expect("read allegro.ini after");
        let ini_mtime_after = fs::metadata(ini_path).unwrap().modified().unwrap();
        assert_eq!(ini_before, ini_after, "allegro.ini content MUST NOT change");
        assert_eq!(ini_mtime_before, ini_mtime_after, "allegro.ini mtime MUST NOT change");
        #[cfg(windows)]
        {
            use winreg::{enums::HKEY_CURRENT_USER, RegKey};
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let ad_after = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\adlayout")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            let sym_after = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\symbol")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            assert_eq!(ad_before, ad_after, "adlayout dockState MUST NOT change");
            assert_eq!(sym_before, sym_after, "symbol dockState MUST NOT change");
        }

        let _ = fs::remove_dir_all(&out_dir);
    }

    #[test]
    #[ignore = "Requires local Cadence SPB 17.2 and cached C165948/C207642/C125897 bundles"]
    fn verify_phase2_features_on_spb_172() {
        let cadence_root = Path::new(r"D:\Cadence\SPB_17.2");
        let allegro_exe = cadence_root.join(r"tools\bin\allegro.exe");
        assert!(allegro_exe.is_file(), "allegro.exe not found");

        let appdata = std::env::var("APPDATA").expect("APPDATA");
        let cache_root = Path::new(&appdata).join(r"com.boomflow.desktop\lcsc-cache");

        let load_ir = |code: &str| -> LcscComponentIr {
            let dir = cache_root.join(code);
            let bundle_text = fs::read_to_string(dir.join("bundle.json")).expect("bundle.json");
            let bundle: client::RawComponentBundle =
                serde_json::from_str(&bundle_text).expect("parse bundle.json");
            let mut ir = parser_std::parse_standard_component(code, &bundle).expect("parse IR");
            fixer::normalize_and_repair(&mut ir);
            if let Some(step) = ir.step_model.as_mut() {
                let obj_path = dir.join(format!("{}.obj", step.uuid));
                if let Ok(obj_text) = fs::read_to_string(&obj_path) {
                    if let Some(bounds) = obj_mesh::parse_obj_bounds(&obj_text) {
                        let cal = obj_mesh::compute_calibrated_step_offset(
                            [step.offset_x_mm, step.offset_y_mm, step.offset_z_mm],
                            [step.rotation_x_deg, step.rotation_y_deg, step.rotation_z_deg],
                            &bounds,
                        );
                        step.offset_x_mm = cal[0];
                        step.offset_y_mm = cal[1];
                        step.offset_z_mm = cal[2];
                        step.offset_calibrated = true;
                    }
                }
            }
            ir
        };

        let ir_c165948 = load_ir("C165948");
        let ir_c207642 = load_ir("C207642");

        // 1. Verify STEP LCEDA Logo Cleaner on real cached STEP files (byte-safe for GBK STEP exports!)
        let c165948_step_uuid = &ir_c165948.step_model.as_ref().unwrap().uuid;
        let raw_c165948_step = fs::read(
            cache_root.join("C165948").join(format!("{c165948_step_uuid}.step")),
        )
        .expect("read C165948 step");
        let (cleaned_c165948_step, rep_c165948) =
            step_cleaner::clean_lceda_logo_from_step_bytes(&raw_c165948_step);
        println!("C165948 STEP clean report: {:?}", rep_c165948);
        assert!(rep_c165948.modified, "C165948 should strip LCEDA logo");
        assert_eq!(rep_c165948.total_solids, 14, "C165948 has 14 total solids");
        assert_eq!(
            rep_c165948.removed_bodies, 18,
            "C165948 has 13 top separate + 5 bottom merged LCEDA logo glyphs"
        );

        let c207642_step_uuid = &ir_c207642.step_model.as_ref().unwrap().uuid;
        let raw_c207642_step = fs::read(
            cache_root.join("C207642").join(format!("{c207642_step_uuid}.step")),
        )
        .expect("read C207642 step");
        let (cleaned_c207642_step, rep_c207642) =
            step_cleaner::clean_lceda_logo_from_step_bytes(&raw_c207642_step);
        println!("C207642 STEP clean report: {:?}", rep_c207642);
        assert!(rep_c207642.modified, "C207642 has merged LCEDA logo");
        assert_eq!(
            rep_c207642.removed_bodies, 18,
            "C207642 has 13 top + 5 bottom merged LCEDA glyph islands"
        );
        assert!(rep_c207642.removed_faces >= 270, "C207642 removes top+bottom merged logo faces");

        let c125897_dir = cache_root.join("C125897");
        if c125897_dir.is_dir() {
            if let Ok(entries) = fs::read_dir(&c125897_dir) {
                for entry in entries.flatten() {
                    if entry.path().extension().and_then(|e| e.to_str()) == Some("step") {
                        let raw = fs::read(entry.path()).unwrap();
                        let (cleaned, rep) = step_cleaner::clean_lceda_logo_from_step_bytes(&raw);
                        println!("C125897 STEP clean report: {:?}", rep);
                        assert!(rep.modified && rep.removed_bodies == 13);
                        // All 11 MANIFOLD_SOLID_BREP solids (1 body + 10 real 0.2mm pins) must stay intact
                        let cleaned_str = String::from_utf8_lossy(&cleaned);
                        assert_eq!(
                            cleaned_str.matches("MANIFOLD_SOLID_BREP").count(),
                            11,
                            "C125897 real 0.2mm pins MUST NOT be stripped"
                        );
                    }
                }
            }
        }

        // 2. Verify C207642 irregular polygon pads received dedicated _sm.ssm names
        let poly_pads: Vec<_> = ir_c207642
            .footprint
            .pads
            .iter()
            .filter(|p| matches!(p.shape, ir::PadShape::Polygon { .. }))
            .collect();
        assert!(!poly_pads.is_empty(), "C207642 should have irregular polygon pads");
        for p in &poly_pads {
            assert!(p.shape_symbol_name.is_some());
            assert!(p.sm_shape_symbol_name.is_some());
        }

        // Build a synthetic QFN thermal pad component to verify rectangular + polygon thermal paste windowing
        let mut ir_thermal = ir_c207642.clone();
        ir_thermal.lcsc_code = "C999999".to_string();
        ir_thermal.symbol_name = "TEST_THERMAL_QFN".to_string();
        ir_thermal.step_model = None;
        ir_thermal.footprint.pads.push(ir::PadIr {
            number: "EP".to_string(),
            original_number: None,
            shape: ir::PadShape::Rect,
            layer: ir::PadLayer::Top,
            x_mm: 0.0,
            y_mm: 0.0,
            width_mm: 4.2,
            height_mm: 4.2,
            rotation_deg: 0.0,
            drill: None,
            soldermask_expansion_mm: 0.05,
            pastemask_expansion_mm: 0.0,
            padstack_name: String::new(),
            shape_symbol_name: None,
            sm_shape_symbol_name: None,
            pm_shape_symbol_name: None,
            is_thermal_pad: false,
        });
        fixer::normalize_and_repair(&mut ir_thermal);
        ir_thermal.footprint_name = "QFN_THERMAL_TEST".to_string();
        let ep_pad = ir_thermal
            .footprint
            .pads
            .iter()
            .find(|p| p.number == "EP")
            .expect("EP pad");
        assert!(ep_pad.is_thermal_pad, "4.2x4.2mm pad must be classified as thermal");
        assert!(ep_pad.padstack_name.ends_with("_ep"));

        // Prepare temp output dir & snapshot Allegro UI state
        let out_dir = std::env::temp_dir().join("bf_e2e_verify_phase2");
        let _ = fs::remove_dir_all(&out_dir);
        let pcb_dir = out_dir.join("pcb");
        let step_dir = out_dir.join("3D");
        let work_dir = out_dir.join("work");
        fs::create_dir_all(&step_dir).unwrap();

        let c165948_step_name = ir_c165948.step_model.as_ref().unwrap().file_name.clone();
        let c207642_step_name = ir_c207642.step_model.as_ref().unwrap().file_name.clone();
        // Write CLEANED C165948 (separate logo) & CLEANED C207642 (merged B-Rep logo) to verify Allegro 17.2 axlStepSet accepts BOTH!
        fs::write(step_dir.join(&c165948_step_name), &cleaned_c165948_step).unwrap();
        fs::write(step_dir.join(&c207642_step_name), &cleaned_c207642_step).unwrap();

        let ini_path = Path::new(r"D:\Cadence\SPB_Data\pcbenv\allegro.ini");
        let ini_before = fs::read(ini_path).expect("read allegro.ini");
        let ini_mtime_before = fs::metadata(ini_path).unwrap().modified().unwrap();
        #[cfg(windows)]
        let (ad_before, sym_before) = {
            use winreg::{enums::HKEY_CURRENT_USER, RegKey};
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let ad = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\adlayout")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            let sy = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\symbol")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            (ad, sy)
        };

        // 3. Test hardened .olb create -> append -> skip duplicate
        let tc = olb_builder::locate_capture_tcl_toolchain(cadence_root).expect("tcl toolchain");
        let olb_target = out_dir.join("PHASE2_TEST.olb");
        let res1 = olb_builder::build_or_append_olb(
            &tc,
            &olb_target,
            &[ir_c165948.clone()],
            false,
            "skip",
            &work_dir.join("olb_1"),
        )
        .expect("create olb");
        assert_eq!(res1.per_component_status.get("C165948").map(String::as_str), Some("created"));

        let res2 = olb_builder::build_or_append_olb(
            &tc,
            &olb_target,
            &[ir_c207642.clone()],
            true,
            "skip",
            &work_dir.join("olb_2"),
        )
        .expect("append olb");
        println!("OLB append warnings: {:?}", res2.warnings);
        assert_eq!(res2.per_component_status.get("C207642").map(String::as_str), Some("appended"));
        assert!(olb_target.with_extension("olb.bak").is_file(), "latest .olb.bak created");

        let res3 = olb_builder::build_or_append_olb(
            &tc,
            &olb_target,
            &[ir_c165948.clone()],
            true,
            "skip",
            &work_dir.join("olb_3"),
        )
        .expect("skip existing olb");
        assert_eq!(
            res3.per_component_status.get("C165948").map(String::as_str),
            Some("skipped_exists")
        );

        // 4. Test Allegro 17.2 batch with: cleaned STEP + irregular polygon _sm.ssm + thermal paste windowing
        let mut step_map = BTreeMap::new();
        step_map.insert("C165948".to_string(), c165948_step_name);
        step_map.insert("C207642".to_string(), c207642_step_name);
        let alg_res = allegro_builder::build_allegro_batch(
            &allegro_exe,
            Some(cadence_root),
            &pcb_dir,
            Some(&step_dir),
            &[ir_c165948, ir_c207642.clone(), ir_thermal],
            &step_map,
            true,
            true,
            false,
            false,
            &work_dir.join("allegro"),
        )
        .expect("allegro phase 2 batch");

        println!("Phase 2 Allegro outcomes: {:?}", alg_res.per_component);
        assert_eq!(
            alg_res.per_component.get("C165948").unwrap().status,
            "created_with_3d",
            "Cleaned C165948 STEP must load cleanly in Allegro 17.2"
        );
        assert_eq!(
            alg_res.per_component.get("C207642").unwrap().status,
            "created_with_3d",
            "C207642 with _sm.ssm polygon pads must compile cleanly with 3D"
        );
        assert_eq!(
            alg_res.per_component.get("C999999").unwrap().status,
            "created",
            "Thermal pad footprint with segmented PASTEMASK_TOP must compile cleanly"
        );
        for p in &poly_pads {
            let sm_ssm = pcb_dir.join(format!("{}.ssm", p.sm_shape_symbol_name.as_ref().unwrap()));
            assert!(sm_ssm.is_file(), "Expected soldermask SSM {:?}", sm_ssm);
        }

        // 5. Verify zero UI mutation
        let ini_after = fs::read(ini_path).expect("read allegro.ini after");
        let ini_mtime_after = fs::metadata(ini_path).unwrap().modified().unwrap();
        assert_eq!(ini_before, ini_after, "allegro.ini content MUST NOT change");
        assert_eq!(ini_mtime_before, ini_mtime_after, "allegro.ini mtime MUST NOT change");
        #[cfg(windows)]
        {
            use winreg::{enums::HKEY_CURRENT_USER, RegKey};
            let hkcu = RegKey::predef(HKEY_CURRENT_USER);
            let ad_after = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\adlayout")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            let sym_after = hkcu
                .open_subkey(r"Software\Cadence Design Systems\17.2\symbol")
                .unwrap()
                .get_raw_value("dockState")
                .unwrap()
                .bytes;
            assert_eq!(ad_before, ad_after, "adlayout dockState MUST NOT change");
            assert_eq!(sym_before, sym_after, "symbol dockState MUST NOT change");
        }

        let _ = fs::remove_dir_all(&out_dir);
    }

    #[test]
    #[ignore = "Requires local Cadence SPB 17.2 and cached C2913202 bundle"]
    fn verify_c2913202_pin_assembly_shapes_on_spb_172() {
        let cadence_root = Path::new(r"D:\Cadence\SPB_17.2");
        let allegro_exe = cadence_root.join(r"tools\bin\allegro.exe");
        assert!(allegro_exe.is_file(), "allegro.exe not found");

        let appdata = std::env::var("APPDATA").expect("APPDATA");
        let cache_dir = Path::new(&appdata).join(r"com.boomflow.desktop\lcsc-cache\C2913202");
        let bundle_text = fs::read_to_string(cache_dir.join("bundle.json")).expect("bundle.json");
        let bundle: client::RawComponentBundle = serde_json::from_str(&bundle_text).unwrap();
        let mut ir = parser_std::parse_standard_component("C2913202", &bundle).unwrap();
        fixer::normalize_and_repair(&mut ir);

        let out_dir = std::env::temp_dir().join("bf_e2e_verify_c2913202_asm_shape");
        let _ = fs::remove_dir_all(&out_dir);
        let pcb_dir = out_dir.join("pcb");
        let work_dir = out_dir.join("work");

        let alg_res = allegro_builder::build_allegro_batch(
            &allegro_exe,
            Some(cadence_root),
            &pcb_dir,
            None,
            &[ir],
            &BTreeMap::new(),
            false,
            true,
            false,
            false,
            &work_dir,
        )
        .expect("build C2913202 allegro");

        let c_out = alg_res.per_component.get("C2913202").unwrap();
        println!("C2913202 outcome: {:?}", c_out);
        assert_eq!(c_out.status, "created");
        assert!(c_out.dra_path.as_ref().unwrap().is_file());
        assert!(c_out.psm_path.as_ref().unwrap().is_file());

        let _ = fs::remove_dir_all(&out_dir);
    }
}
