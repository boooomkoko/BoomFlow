use std::{
    collections::BTreeMap,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::json;
use tauri::{AppHandle, Emitter};

use crate::{
    edif,
    error::{CommandError, CommandResult},
    settings, system,
};

use super::{
    allegro_builder, client, fixer,
    ir::{
        LcscComponentGenStatus, LcscComponentIr, LcscGeneratePayload, LcscGenerateResult,
        LcscProgressEvent,
    },
    olb_builder, parser_std, step_cleaner,
};

pub(crate) const PROGRESS_EVENT: &str = "lcsc-job-progress";

/// Maps enabled pipeline stages into monotonically increasing 0..=100 percentages.
#[derive(Debug, Clone)]
struct StageProgressPlan {
    ranges: BTreeMap<&'static str, (f32, f32)>,
}

impl StageProgressPlan {
    fn new(
        download_step: bool,
        download_datasheet: bool,
        generate_olb: bool,
        generate_allegro: bool,
    ) -> Self {
        let mut stages: Vec<(&'static str, f32)> = vec![("fetch", 22.0)];
        if download_step {
            stages.push(("step", 18.0));
        }
        if download_datasheet {
            stages.push(("datasheet", 10.0));
        }
        if generate_olb {
            stages.push(("olb", 26.0));
        }
        if generate_allegro {
            stages.push(("allegro", 36.0));
        }
        stages.push(("finalize", 5.0));

        let sum: f32 = stages.iter().map(|(_, w)| *w).sum();
        let mut ranges = BTreeMap::new();
        let mut cursor = 2.0_f32;
        let span = 97.0_f32; // 2%..99%; done emits 100%
        for (name, weight) in stages {
            let delta = (weight / sum) * span;
            let end = (cursor + delta).min(99.0);
            ranges.insert(name, (cursor, end));
            cursor = end;
        }
        Self { ranges }
    }

    fn percent(&self, stage: &str, fraction: f32) -> u8 {
        if stage == "done" {
            return 100;
        }
        if stage == "init" {
            return 2;
        }
        let clamped = fraction.clamp(0.0, 1.0);
        if let Some((start, end)) = self.ranges.get(stage) {
            (start + (end - start) * clamped).round().clamp(1.0, 99.0) as u8
        } else {
            50
        }
    }
}

pub fn run_generate_job(
    app: &AppHandle,
    payload: LcscGeneratePayload,
) -> CommandResult<LcscGenerateResult> {
    let started = Instant::now();
    if payload.lcsc_codes.is_empty() {
        return Err(CommandError::new(
            "LCSC_EMPTY_SELECTION",
            "Please select at least one LCSC component to generate.",
            String::new(),
        ));
    }

    let append_mode = payload.mode.eq_ignore_ascii_case("append");
    let lib_name = {
        let trimmed = payload.library_name.trim();
        if trimmed.is_empty() {
            format!("JLC-LIB-{}", today_compact_ymd())
        } else {
            fixer::sanitize_cadence_identifier(trimmed, 48, "JLC-LIB")
        }
    };

    // Resolve output paths
    let progress_plan = StageProgressPlan::new(
        payload.options.download_step,
        payload.options.download_datasheet,
        payload.options.generate_olb,
        payload.options.generate_allegro,
    );
    let total = payload.lcsc_codes.len();
    emit_progress(
        app,
        "init",
        0,
        total,
        progress_plan.percent("init", 0.0),
        "",
        "正在检查输出路径与本机 Cadence 环境...",
    );

    let (output_root, target_olb, pcb_dir, step_dir, datasheet_dir, devices_dir) =
        resolve_output_paths(&payload, &lib_name, append_mode)?;

    fs::create_dir_all(&output_root).map_err(|e| {
        CommandError::new(
            "LCSC_OUTPUT_DIR_FAILED",
            "Failed to create output directory.",
            e.to_string(),
        )
    })?;

    // Resolve local Cadence installation (honors explicit payload override / selected settings version)
    let (cadence_root, cadence_version, allegro_exe) =
        resolve_cadence_env(app, payload.cadence_root.as_deref());
    let mut global_warnings: Vec<String> = Vec::new();
    if cadence_root.is_none() {
        global_warnings.push(
            "未检测到本机 Cadence 安装路径：OrCAD 将降级输出 .edf 文件，Allegro 封装无法在无 Cadence 环境下编译。"
                .to_string(),
        );
    }

    // 1. Fetch & parse all selected components
    let need_3d_calibrate = payload.options.generate_allegro || payload.options.download_step;
    let mut components: Vec<LcscComponentIr> = Vec::new();
    for (idx, raw_code) in payload.lcsc_codes.iter().enumerate() {
        let code = client::normalize_lcsc_code(raw_code)?;
        let base_frac = idx as f32 / total.max(1) as f32;
        let step_span = 1.0 / total.max(1) as f32;
        emit_progress(
            app,
            "fetch",
            idx + 1,
            total,
            progress_plan.percent("fetch", base_frac + step_span * 0.15),
            &code,
            format!("正在下载立创器件资源 {code} ({}/{total})...", idx + 1),
        );
        let bundle = client::fetch_component_raw(app, &code, false)?;
        emit_progress(
            app,
            "fetch",
            idx + 1,
            total,
            progress_plan.percent("fetch", base_frac + step_span * 0.55),
            &code,
            format!("正在解析与规范化符号/封装 {code} ({}/{total})...", idx + 1),
        );
        let mut ir = parser_std::parse_standard_component(&code, &bundle)?;
        fixer::normalize_and_repair(&mut ir);
        if need_3d_calibrate {
            emit_progress(
                app,
                "fetch",
                idx + 1,
                total,
                progress_plan.percent("fetch", base_frac + step_span * 0.8),
                &code,
                format!("正在下载并校准 {code} 3D 模型坐标 ({}/{total})...", idx + 1),
            );
            super::calibrate_step_model(app, &mut ir);
        }
        if payload.options.name_compat_31 {
            fixer::apply_compat_naming(&mut ir, true);
        }
        fixer::apply_symbol_pin_options(
            &mut ir,
            payload.options.force_passive_pins,
            payload.options.deduplicate_pin_names,
        );
        components.push(ir);
    }

    // 2. Download 3D STEP models & PDF datasheets
    let mut step_files_by_code: BTreeMap<String, String> = BTreeMap::new();
    let mut step_paths_by_code: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut step_status_by_code: BTreeMap<String, String> = BTreeMap::new();
    let mut step_logo_removed_by_code: BTreeMap<String, usize> = BTreeMap::new();

    if payload.options.download_step {
        fs::create_dir_all(&step_dir).map_err(|e| {
            CommandError::new(
                "LCSC_STEP_DIR_FAILED",
                "Failed to create STEP directory.",
                e.to_string(),
            )
        })?;
        for (idx, comp) in components.iter().enumerate() {
            let base_frac = idx as f32 / total.max(1) as f32;
            let step_span = 1.0 / total.max(1) as f32;
            if let Some(step_meta) = &comp.step_model {
                emit_progress(
                    app,
                    "step",
                    idx + 1,
                    total,
                    progress_plan.percent("step", base_frac + step_span * 0.25),
                    &comp.lcsc_code,
                    format!("正在下载 3D STEP 模型: {} ({}/{total})...", comp.mpn, idx + 1),
                );
                match client::ensure_step_model(app, &comp.lcsc_code, &step_meta.uuid) {
                    Ok(cached_step) => {
                        let dest = step_dir.join(&step_meta.file_name);
                        let skip_copy = dest.is_file()
                            && payload.duplicate_policy.eq_ignore_ascii_case("skip");
                        let mut removed_logo_bodies = 0usize;
                        if !skip_copy {
                            if payload.options.strip_lceda_logo {
                                emit_progress(
                                    app,
                                    "step",
                                    idx + 1,
                                    total,
                                    progress_plan.percent("step", base_frac + step_span * 0.75),
                                    &comp.lcsc_code,
                                    format!(
                                        "正在清理 3D STEP Logo 并写入: {} ({}/{total})...",
                                        comp.mpn,
                                        idx + 1
                                    ),
                                );
                                if let Ok(raw_bytes) = fs::read(&cached_step) {
                                    let (cleaned, report) =
                                        step_cleaner::clean_lceda_logo_from_step_bytes(&raw_bytes);
                                    if report.modified {
                                        removed_logo_bodies = report.removed_bodies;
                                        let _ = fs::write(&dest, cleaned);
                                    } else {
                                        let _ = fs::copy(&cached_step, &dest);
                                    }
                                } else {
                                    let _ = fs::copy(&cached_step, &dest);
                                }
                            } else {
                                let _ = fs::copy(&cached_step, &dest);
                            }
                        }
                        step_files_by_code
                            .insert(comp.lcsc_code.clone(), step_meta.file_name.clone());
                        step_paths_by_code.insert(comp.lcsc_code.clone(), dest);
                        step_logo_removed_by_code
                            .insert(comp.lcsc_code.clone(), removed_logo_bodies);
                        step_status_by_code.insert(
                            comp.lcsc_code.clone(),
                            if skip_copy {
                                "skipped_exists".to_string()
                            } else if removed_logo_bodies > 0 {
                                "downloaded_cleaned".to_string()
                            } else {
                                "downloaded".to_string()
                            },
                        );
                    }
                    Err(err) => {
                        step_status_by_code.insert(comp.lcsc_code.clone(), "failed".to_string());
                        global_warnings
                            .push(format!("{} 3D STEP 下载失败: {}", comp.lcsc_code, err.detail));
                    }
                }
            } else {
                emit_progress(
                    app,
                    "step",
                    idx + 1,
                    total,
                    progress_plan.percent("step", base_frac + step_span),
                    &comp.lcsc_code,
                    format!("{} 无可用 3D STEP 模型 ({}/{total})", comp.mpn, idx + 1),
                );
                step_status_by_code.insert(comp.lcsc_code.clone(), "unavailable".to_string());
            }
        }
    }

    let mut datasheet_paths_by_code: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut datasheet_status_by_code: BTreeMap<String, String> = BTreeMap::new();
    if payload.options.download_datasheet {
        let _ = fs::create_dir_all(&datasheet_dir);
        for (idx, comp) in components.iter().enumerate() {
            let base_frac = idx as f32 / total.max(1) as f32;
            let step_span = 1.0 / total.max(1) as f32;
            if comp.datasheet_url.is_empty() {
                datasheet_status_by_code.insert(comp.lcsc_code.clone(), "unavailable".to_string());
                continue;
            }
            emit_progress(
                app,
                "datasheet",
                idx + 1,
                total,
                progress_plan.percent("datasheet", base_frac + step_span * 0.35),
                &comp.lcsc_code,
                format!("正在下载 PDF 数据手册: {} ({}/{total})...", comp.mpn, idx + 1),
            );
            let pdf_name = format!("{}_{}.pdf", comp.lcsc_code, comp.symbol_name);
            let dest = datasheet_dir.join(pdf_name);
            match client::download_datasheet_pdf_to_path(&dest, &comp.lcsc_code, &comp.datasheet_url)
            {
                Ok(saved_pdf) => {
                    datasheet_paths_by_code.insert(comp.lcsc_code.clone(), saved_pdf);
                    datasheet_status_by_code
                        .insert(comp.lcsc_code.clone(), "downloaded".to_string());
                }
                Err(_) => {
                    datasheet_status_by_code.insert(comp.lcsc_code.clone(), "link_only".to_string());
                }
            }
        }
    }

    // Create isolated pure-ASCII temp job workspace (falls back to %PUBLIC%\boomflow_temp when
    // the Windows username / system TEMP contains Chinese or other non-ASCII characters).
    let job_stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let work_dir = crate::util::ascii_temp_dir().join(format!("boomflow_lcsc_job_{job_stamp}"));
    let _ = fs::create_dir_all(&work_dir);

    // 3. Build OrCAD Capture .olb (via SPB tclsh + XMATIC_XML2OLB, fallback EDIF)
    let per_component_olb = payload.options.olb_mode.eq_ignore_ascii_case("per_component");
    let olb_mode_label = if per_component_olb {
        "per_component"
    } else {
        "merged"
    };
    let mut olb_path_out: Option<String> = None;
    let mut olb_paths_out: Vec<String> = Vec::new();
    let mut olb_path_by_code: BTreeMap<String, String> = BTreeMap::new();
    let mut olb_status_by_code: BTreeMap<String, String> = BTreeMap::new();
    let mut fallback_edf_paths: Vec<String> = Vec::new();
    let olb_out_dir = resolve_per_component_olb_dir(&target_olb, &output_root, append_mode);

    if payload.options.generate_olb {
        let tcl_toolchain = cadence_root
            .as_deref()
            .and_then(olb_builder::locate_capture_tcl_toolchain);

        if let Some(tc) = tcl_toolchain {
            if per_component_olb {
                let stems = assign_component_olb_stems(&components);
                let skip_existing = payload.duplicate_policy.eq_ignore_ascii_case("skip");
                for (idx, (comp, stem)) in components.iter().zip(stems.iter()).enumerate() {
                    let olb_frac = (idx as f32 + 0.35) / total.max(1) as f32;
                    emit_progress(
                        app,
                        "olb",
                        idx + 1,
                        total,
                        progress_plan.percent("olb", olb_frac),
                        &comp.lcsc_code,
                        format!(
                            "正在通过 Capture Tcl 编译独立 .olb ({}/{total}): {stem}.olb...",
                            idx + 1
                        ),
                    );
                    let comp_olb = olb_out_dir.join(format!("{stem}.olb"));
                    let comp_olb_str = comp_olb.to_string_lossy().to_string();
                    if skip_existing && comp_olb.is_file() && comp.symbol.units.len() <= 1 {
                        olb_status_by_code
                            .insert(comp.lcsc_code.clone(), "skipped_exists".to_string());
                        olb_path_by_code.insert(comp.lcsc_code.clone(), comp_olb_str.clone());
                        olb_paths_out.push(comp_olb_str);
                        continue;
                    }
                    match olb_builder::build_or_append_olb(
                        &tc,
                        &comp_olb,
                        std::slice::from_ref(comp),
                        false,
                        &payload.duplicate_policy,
                        &work_dir.join(format!("olb_{idx}")),
                    ) {
                        Ok(outcome) => {
                            let saved = outcome.olb_path.to_string_lossy().to_string();
                            let status = outcome
                                .per_component_status
                                .get(&comp.lcsc_code)
                                .cloned()
                                .unwrap_or_else(|| "created".to_string());
                            olb_status_by_code.insert(comp.lcsc_code.clone(), status);
                            olb_path_by_code.insert(comp.lcsc_code.clone(), saved.clone());
                            olb_paths_out.push(saved);
                            global_warnings.extend(outcome.warnings);
                        }
                        Err(err) if err.code == "OLB_FILE_LOCKED" => {
                            global_warnings.push(format!("{stem}.olb 写入被阻止：{}", err.message));
                            olb_status_by_code
                                .insert(comp.lcsc_code.clone(), "failed".to_string());
                        }
                        Err(err) => {
                            global_warnings.push(format!(
                                "{} 独立 .olb 直接编译失败（已降级输出 .edf）: {} {}",
                                stem, err.message, err.detail
                            ));
                            fallback_edf_paths
                                .extend(emit_edif_fallbacks(std::slice::from_ref(comp), &output_root));
                            olb_status_by_code
                                .insert(comp.lcsc_code.clone(), "fallback_edif".to_string());
                        }
                    }
                }
                if olb_paths_out.len() == 1 {
                    olb_path_out = olb_paths_out.first().cloned();
                }
            } else {
                emit_progress(
                    app,
                    "olb",
                    1,
                    total,
                    progress_plan.percent("olb", 0.35),
                    components.first().map(|c| c.lcsc_code.as_str()).unwrap_or(""),
                    format!(
                        "正在通过 Capture Tcl 编译 OrCAD 原理图库 (.olb，共 {} 个器件)...",
                        components.len()
                    ),
                );
                match olb_builder::build_or_append_olb(
                    &tc,
                    &target_olb,
                    &components,
                    append_mode,
                    &payload.duplicate_policy,
                    &work_dir.join("olb"),
                ) {
                    Ok(outcome) => {
                        let saved = outcome.olb_path.to_string_lossy().to_string();
                        for (code, status) in &outcome.per_component_status {
                            if status != "failed" && status != "fallback_edif" {
                                olb_path_by_code.insert(code.clone(), saved.clone());
                            }
                        }
                        olb_paths_out.push(saved.clone());
                        olb_path_out = Some(saved);
                        olb_status_by_code = outcome.per_component_status;
                        global_warnings.extend(outcome.warnings);
                    }
                    Err(err) if err.code == "OLB_FILE_LOCKED" => {
                        global_warnings.push(err.message.clone());
                        for comp in &components {
                            olb_status_by_code
                                .insert(comp.lcsc_code.clone(), "failed".to_string());
                        }
                    }
                    Err(err) => {
                        global_warnings.push(format!(
                            "OrCAD .olb 直接编译失败（已降级输出 .edf）: {} {}",
                            err.message, err.detail
                        ));
                        fallback_edf_paths = emit_edif_fallbacks(&components, &output_root);
                        for comp in &components {
                            olb_status_by_code
                                .insert(comp.lcsc_code.clone(), "fallback_edif".to_string());
                        }
                    }
                }
            }
        } else {
            emit_progress(
                app,
                "olb",
                total,
                total,
                progress_plan.percent("olb", 0.6),
                "",
                "未检测到 Capture Tcl，正在生成 EDIF (.edf) 降级文件...",
            );
            fallback_edf_paths = emit_edif_fallbacks(&components, &output_root);
            for comp in &components {
                olb_status_by_code.insert(comp.lcsc_code.clone(), "fallback_edif".to_string());
            }
        }
    }

    // 4. Build Allegro PCB footprints (.ssm / .pad / .dra / .psm + STEP binding)
    let mut allegro_outcomes = BTreeMap::new();
    let mut allegro_script_path_out: Option<String> = None;
    if payload.options.generate_allegro {
        if let Some(allegro_path) = &allegro_exe {
            let mode_label = if payload.options.encrypted_env_mode {
                format!("{cadence_version} · 加密环境窗口模式")
            } else {
                cadence_version.clone()
            };
            emit_progress(
                app,
                "allegro",
                1,
                total,
                progress_plan.percent("allegro", 0.05),
                "",
                format!(
                    "准备通过 Allegro ({}) 批量编译 {} 个 PCB 封装...",
                    mode_label,
                    components.len()
                ),
            );
            let skip_existing = payload.duplicate_policy.eq_ignore_ascii_case("skip");
            let allegro_work_dir = if payload.options.encrypted_env_mode {
                pcb_dir.join("_boomflow_allegro_work")
            } else {
                work_dir.join("allegro")
            };
            let on_allegro_progress = |fraction: f32, msg: &str| {
                emit_progress(
                    app,
                    "allegro",
                    1,
                    total,
                    progress_plan.percent("allegro", fraction),
                    "",
                    msg,
                );
            };
            match allegro_builder::build_allegro_batch_with_progress(
                allegro_path,
                cadence_root.as_deref(),
                &pcb_dir,
                payload.options.download_step.then_some(step_dir.as_path()),
                &components,
                &step_files_by_code,
                payload.options.bind_step_3d && payload.options.download_step,
                payload.options.thermal_paste_windowing,
                skip_existing,
                payload.options.encrypted_env_mode,
                &allegro_work_dir,
                Some(&on_allegro_progress),
            ) {
                Ok(outcome) => {
                    allegro_outcomes = outcome.per_component;
                    allegro_script_path_out = outcome
                        .retained_script_path
                        .map(|p| p.to_string_lossy().to_string());
                    global_warnings.extend(outcome.warnings);
                }
                Err(err) => {
                    global_warnings
                        .push(format!("Allegro 批处理失败: {} {}", err.message, err.detail));
                }
            }
        } else {
            global_warnings.push("未找到 allegro.exe，跳过 Allegro PCB 封装编译。".to_string());
        }
    }

    // Optional devices/*.txt
    emit_progress(
        app,
        "finalize",
        total,
        total,
        progress_plan.percent("finalize", 0.4),
        "",
        if payload.options.generate_devices_txt {
            "正在生成 devices/*.txt 与封装库清单报告..."
        } else {
            "正在写入 manifest.json 与生成报告..."
        },
    );
    let mut devices_dir_out: Option<String> = None;
    if payload.options.generate_devices_txt {
        for comp in &components {
            let _ = allegro_builder::write_device_txt(&devices_dir, comp);
        }
        devices_dir_out = Some(devices_dir.to_string_lossy().to_string());
    }

    // Assemble per-component summary
    let mut comp_statuses: Vec<LcscComponentGenStatus> = Vec::new();
    for comp in &components {
        let alg = allegro_outcomes.get(&comp.lcsc_code);
        let mut comp_warnings = Vec::new();
        if let Some(w) = alg.and_then(|a| a.warning.clone()) {
            comp_warnings.push(w);
        }
        comp_statuses.push(LcscComponentGenStatus {
            lcsc_code: comp.lcsc_code.clone(),
            mpn: comp.mpn.clone(),
            symbol_name: comp.symbol_name.clone(),
            footprint_name: comp.footprint_name.clone(),
            olb_status: olb_status_by_code
                .get(&comp.lcsc_code)
                .cloned()
                .unwrap_or_else(|| "disabled".to_string()),
            olb_path: olb_path_by_code.get(&comp.lcsc_code).cloned(),
            allegro_status: alg
                .map(|a| a.status.clone())
                .unwrap_or_else(|| {
                    if payload.options.generate_allegro {
                        "skipped_no_allegro".to_string()
                    } else {
                        "disabled".to_string()
                    }
                }),
            step_status: step_status_by_code
                .get(&comp.lcsc_code)
                .cloned()
                .unwrap_or_else(|| "disabled".to_string()),
            step_logo_removed: step_logo_removed_by_code
                .get(&comp.lcsc_code)
                .copied()
                .unwrap_or(0),
            datasheet_status: datasheet_status_by_code
                .get(&comp.lcsc_code)
                .cloned()
                .unwrap_or_else(|| "disabled".to_string()),
            dra_path: alg
                .and_then(|a| a.dra_path.as_ref())
                .map(|p| p.to_string_lossy().to_string()),
            psm_path: alg
                .and_then(|a| a.psm_path.as_ref())
                .map(|p| p.to_string_lossy().to_string()),
            step_path: step_paths_by_code
                .get(&comp.lcsc_code)
                .map(|p| p.to_string_lossy().to_string()),
            datasheet_path: datasheet_paths_by_code
                .get(&comp.lcsc_code)
                .map(|p| p.to_string_lossy().to_string()),
            repairs_count: comp.repairs.len(),
            warnings: comp_warnings,
        });
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;

    // Write manifest.json and 生成结果.txt
    let manifest_path = output_root.join("manifest.json");
    let summary_txt_path = output_root.join("生成结果.txt");
    let manifest_json = json!({
        "generatedBy": "BoomFlow",
        "sourceAttribution": "嘉立创EDA / EasyEDA 官方库 (https://lceda.cn/ · https://easyeda.com)",
        "cadenceVersion": cadence_version,
        "libraryName": lib_name,
        "mode": payload.mode,
        "olbMode": olb_mode_label,
        "olbPath": olb_path_out,
        "olbPaths": olb_paths_out,
        "pcbDir": pcb_dir.to_string_lossy(),
        "stepDir": step_dir.to_string_lossy(),
        "components": comp_statuses,
        "warnings": global_warnings,
    });
    let _ = fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&manifest_json).unwrap_or_default(),
    );

    let summary_txt = format_summary_txt(
        &lib_name,
        &cadence_version,
        per_component_olb,
        &olb_out_dir,
        olb_path_out.as_deref(),
        &olb_paths_out,
        &pcb_dir,
        &step_dir,
        &comp_statuses,
        &global_warnings,
        elapsed_ms,
    );
    let _ = fs::write(&summary_txt_path, summary_txt);

    // Clean temp directory if no warnings; keep on warnings for easy debugging
    if global_warnings.is_empty() {
        let _ = fs::remove_dir_all(&work_dir);
    }

    emit_progress(app, "done", total, total, 100, "", "封装库生成完成");

    let all_ok = comp_statuses
        .iter()
        .all(|c| c.allegro_status != "failed" && c.olb_status != "failed");

    Ok(LcscGenerateResult {
        ok: all_ok,
        cadence_version,
        output_root: output_root.to_string_lossy().to_string(),
        olb_path: olb_path_out,
        olb_paths: olb_paths_out,
        olb_fallback_edf_paths: fallback_edf_paths,
        pcb_dir: payload
            .options
            .generate_allegro
            .then(|| pcb_dir.to_string_lossy().to_string()),
        step_dir: payload
            .options
            .download_step
            .then(|| step_dir.to_string_lossy().to_string()),
        datasheet_dir: payload
            .options
            .download_datasheet
            .then(|| datasheet_dir.to_string_lossy().to_string()),
        devices_dir: devices_dir_out,
        summary_txt_path: Some(summary_txt_path.to_string_lossy().to_string()),
        manifest_path: Some(manifest_path.to_string_lossy().to_string()),
        allegro_script_path: allegro_script_path_out,
        elapsed_ms,
        components: comp_statuses,
        warnings: global_warnings,
    })
}

fn resolve_output_paths(
    payload: &LcscGeneratePayload,
    lib_name: &str,
    append_mode: bool,
) -> CommandResult<(PathBuf, PathBuf, PathBuf, PathBuf, PathBuf, PathBuf)> {
    if append_mode {
        let ap = payload.append_paths.as_ref().ok_or_else(|| {
            CommandError::new(
                "LCSC_APPEND_PATHS_MISSING",
                "Append mode requires target library paths.",
                String::new(),
            )
        })?;
        let base_dir = if !payload.output_dir.trim().is_empty() {
            PathBuf::from(payload.output_dir.trim())
        } else if !ap.pcb_dir.trim().is_empty() {
            PathBuf::from(ap.pcb_dir.trim())
        } else if !ap.olb_file.trim().is_empty() {
            PathBuf::from(ap.olb_file.trim())
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from("."))
        } else {
            return Err(CommandError::new(
                "LCSC_APPEND_PATHS_EMPTY",
                "Please specify at least an existing .olb file or PCB footprint folder.",
                String::new(),
            ));
        };

        let olb_file = if !ap.olb_file.trim().is_empty() {
            PathBuf::from(ap.olb_file.trim())
        } else {
            base_dir.join(format!("{lib_name}.olb"))
        };
        let pcb_dir = if !ap.pcb_dir.trim().is_empty() {
            PathBuf::from(ap.pcb_dir.trim())
        } else {
            base_dir.join("pcb")
        };
        let step_dir = if !ap.step_dir.trim().is_empty() {
            PathBuf::from(ap.step_dir.trim())
        } else {
            base_dir.join("3D")
        };
        let devices_dir = if !ap.devices_dir.trim().is_empty() {
            PathBuf::from(ap.devices_dir.trim())
        } else {
            base_dir.join("devices")
        };
        let datasheet_dir = base_dir.join("Datasheet");
        Ok((
            base_dir,
            olb_file,
            pcb_dir,
            step_dir,
            datasheet_dir,
            devices_dir,
        ))
    } else {
        let root_base = payload.output_dir.trim();
        if root_base.is_empty() {
            return Err(CommandError::new(
                "LCSC_OUTPUT_DIR_EMPTY",
                "Please choose an output folder.",
                String::new(),
            ));
        }
        let output_root = if payload.library_name.trim().is_empty() {
            PathBuf::from(root_base)
        } else {
            PathBuf::from(root_base).join(lib_name)
        };
        let cadence_dir = output_root.join("Cadence");
        let olb_file = cadence_dir.join(format!("{lib_name}.olb"));
        let pcb_dir = cadence_dir.join("pcb");
        let devices_dir = cadence_dir.join("devices");
        let step_dir = output_root.join("3D");
        let datasheet_dir = output_root.join("Datasheet");
        Ok((
            output_root,
            olb_file,
            pcb_dir,
            step_dir,
            datasheet_dir,
            devices_dir,
        ))
    }
}

fn resolve_cadence_env(
    app: &AppHandle,
    override_root: Option<&str>,
) -> (Option<PathBuf>, String, Option<PathBuf>) {
    let settings_state = settings::read_settings(app);
    let env = system::resolve_cadence_env(&settings_state, override_root);
    let root = (!env.root.trim().is_empty() && Path::new(&env.root).is_dir())
        .then(|| PathBuf::from(&env.root));
    let allegro = (!env.allegro_exe.trim().is_empty() && Path::new(&env.allegro_exe).is_file())
        .then(|| PathBuf::from(&env.allegro_exe));
    (root, env.version, allegro)
}

fn emit_edif_fallbacks(components: &[LcscComponentIr], output_root: &Path) -> Vec<String> {
    let edf_dir = output_root.join("Cadence").join("edif_fallback");
    let mut paths = Vec::new();
    for comp in components {
        let pins = comp
            .symbol
            .units
            .iter()
            .flat_map(|u| {
                u.pins.iter().map(|p| edif::CreateSymbolPin {
                    pin_number: p.number.clone(),
                    pin_name: p.name.clone(),
                    side: p.side.clone(),
                })
            })
            .collect();
        if let Ok(gen) = edif::generate_edif(edif::CreateSymbolPayload {
            part_name: comp.symbol_name.clone(),
            output_path: edf_dir.to_string_lossy().to_string(),
            package_type: comp.refdes_prefix.clone(),
            pins,
        }) {
            paths.push(gen.edf_path);
        }
    }
    paths
}

pub(crate) fn emit_progress(
    app: &AppHandle,
    stage: &str,
    current: usize,
    total: usize,
    percent: u8,
    lcsc_code: &str,
    message: impl Into<String>,
) {
    let _ = app.emit(
        PROGRESS_EVENT,
        LcscProgressEvent {
            stage: stage.to_string(),
            current,
            total,
            percent,
            lcsc_code: lcsc_code.to_string(),
            message: message.into(),
        },
    );
}

fn resolve_per_component_olb_dir(
    target_olb: &Path,
    output_root: &Path,
    append_mode: bool,
) -> PathBuf {
    if append_mode && target_olb.is_dir() {
        return target_olb.to_path_buf();
    }
    target_olb
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(output_root)
        .to_path_buf()
}

fn assign_component_olb_stems(components: &[LcscComponentIr]) -> Vec<String> {
    let base_stems: Vec<String> = components
        .iter()
        .map(|comp| {
            let raw = if comp.symbol_name.trim().is_empty() {
                comp.mpn.as_str()
            } else {
                comp.symbol_name.as_str()
            };
            fixer::sanitize_cadence_identifier(raw, 64, &comp.lcsc_code)
        })
        .collect();

    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for stem in &base_stems {
        *counts.entry(stem.to_ascii_lowercase()).or_insert(0) += 1;
    }

    let mut used: BTreeMap<String, usize> = BTreeMap::new();
    components
        .iter()
        .zip(base_stems)
        .map(|(comp, base)| {
            let candidate = if counts
                .get(&base.to_ascii_lowercase())
                .copied()
                .unwrap_or(0)
                > 1
            {
                format!("{base}_{}", comp.lcsc_code)
            } else {
                base
            };
            let key = candidate.to_ascii_lowercase();
            let seq = used.entry(key).or_insert(0);
            *seq += 1;
            if *seq == 1 {
                candidate
            } else {
                format!("{candidate}_{seq}")
            }
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn format_summary_txt(
    lib_name: &str,
    cadence_version: &str,
    per_component_olb: bool,
    olb_out_dir: &Path,
    olb_path: Option<&str>,
    olb_paths: &[String],
    pcb_dir: &Path,
    step_dir: &Path,
    components: &[LcscComponentGenStatus],
    warnings: &[String],
    elapsed_ms: u64,
) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "=== BoomFlow 立创商城 Cadence 封装库生成报告 ===");
    let _ = writeln!(out, "库名称: {lib_name}");
    let _ = writeln!(
        out,
        "本机 Cadence 版本: {}",
        if cadence_version.is_empty() {
            "未检测到"
        } else {
            cadence_version
        }
    );
    let _ = writeln!(out, "总耗时: {:.2} s", elapsed_ms as f64 / 1000.0);
    let _ = writeln!(
        out,
        "数据来源: 嘉立创EDA / EasyEDA 官方库 (https://lceda.cn/ · https://easyeda.com)"
    );
    let _ = writeln!(out);
    if per_component_olb && !olb_paths.is_empty() {
        let _ = writeln!(
            out,
            "[OrCAD Capture 原理图库] {}（独立文件，共 {} 个 .olb）",
            olb_out_dir.display(),
            olb_paths.len()
        );
    } else if let Some(olb) = olb_path {
        let _ = writeln!(out, "[OrCAD Capture 原理图库] {olb}");
    }
    let _ = writeln!(out, "[Allegro PCB 封装目录] {}", pcb_dir.display());
    let _ = writeln!(out, "[3D STEP 模型目录]     {}", step_dir.display());
    let _ = writeln!(out);
    let _ = writeln!(out, "--- 元件清单 ({}) ---", components.len());
    for c in components {
        let olb_file_hint = if per_component_olb {
            c.olb_path
                .as_deref()
                .and_then(|p| Path::new(p).file_name())
                .map(|n| format!(" ({})", n.to_string_lossy()))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let _ = writeln!(
            out,
            "- {} | {} | 封装: {} | OLB: {}{} | Allegro: {} | 3D: {} | 自动修复: {} 项",
            c.lcsc_code,
            c.mpn,
            c.footprint_name,
            c.olb_status,
            olb_file_hint,
            c.allegro_status,
            c.step_status,
            c.repairs_count
        );
    }
    if !warnings.is_empty() {
        let _ = writeln!(out);
        let _ = writeln!(out, "--- 提示与告警 ---");
        for w in warnings {
            let _ = writeln!(out, "! {w}");
        }
    }
    let _ = writeln!(out);
    let _ = writeln!(out, "--- Allegro 路径配置指引 ---");
    let _ = writeln!(
        out,
        "1. 在 Allegro 中打开 Setup -> User Preferences -> Paths -> Library："
    );
    let _ = writeln!(
        out,
        "   - 将 {} 加入 padpath 与 psmpath",
        pcb_dir.display()
    );
    let _ = writeln!(out, "   - 将 {} 加入 steppath", step_dir.display());
    let _ = writeln!(
        out,
        "2. 在 OrCAD Capture 中直接 Place -> Part -> Add Library 选择生成的 .olb 文件即可。"
    );
    out
}

fn today_compact_ymd() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let mut days = now.div_euclid(86400);
    let mut year = 1970;
    loop {
        let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
        let ydays = if leap { 366 } else { 365 };
        if days < ydays {
            break;
        }
        days -= ydays;
        year += 1;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let months = if leap {
        [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    } else {
        [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    };
    let mut month = 1;
    for md in months {
        if days < md {
            break;
        }
        days -= md;
        month += 1;
    }
    format!("{:04}{:02}{:02}", year, month, days + 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lcsc::ir::{FootprintIr, SymbolIr};

    fn stub_comp(code: &str, symbol_name: &str) -> LcscComponentIr {
        LcscComponentIr {
            lcsc_code: code.to_string(),
            mpn: symbol_name.to_string(),
            manufacturer: String::new(),
            description: String::new(),
            package_raw: "PKG".to_string(),
            footprint_name: "PKG".to_string(),
            symbol_name: symbol_name.to_string(),
            refdes_prefix: "U".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: Vec::new(),
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: Vec::new(),
                holes: Vec::new(),
                graphics: Vec::new(),
                dimensions: Default::default(),
            },
            step_model: None,
            repairs: Vec::new(),
            source_attribution: String::new(),
        }
    }

    #[test]
    fn assigns_symbol_named_olb_stems_and_disambiguates_case_insensitive_collisions() {
        let comps = vec![
            stub_comp("C891005", "FDMF5820DC"),
            stub_comp("C7950", "LM358"),
            stub_comp("C12345", "lm358"),
        ];
        let stems = assign_component_olb_stems(&comps);
        assert_eq!(stems, vec!["FDMF5820DC", "LM358_C7950", "lm358_C12345"]);
    }

    #[test]
    fn empty_library_name_outputs_directly_into_root_dir() {
        let base_payload = LcscGeneratePayload {
            lcsc_codes: vec!["C891005".to_string()],
            library_name: "   ".to_string(),
            mode: "new".to_string(),
            output_dir: r"C:\Users\demo\Downloads\MyLib".to_string(),
            append_paths: None,
            duplicate_policy: "skip".to_string(),
            cadence_root: None,
            options: Default::default(),
        };
        let (root, olb, pcb, step, _, _) =
            resolve_output_paths(&base_payload, "JLC-LIB-20261210", false).unwrap();
        assert_eq!(root, PathBuf::from(r"C:\Users\demo\Downloads\MyLib"));
        assert_eq!(
            olb,
            PathBuf::from(r"C:\Users\demo\Downloads\MyLib\Cadence\JLC-LIB-20261210.olb")
        );
        assert_eq!(pcb, PathBuf::from(r"C:\Users\demo\Downloads\MyLib\Cadence\pcb"));
        assert_eq!(step, PathBuf::from(r"C:\Users\demo\Downloads\MyLib\3D"));

        let named_payload = LcscGeneratePayload {
            library_name: "PowerLib".to_string(),
            ..base_payload
        };
        let (named_root, _, _, _, _, _) =
            resolve_output_paths(&named_payload, "PowerLib", false).unwrap();
        assert_eq!(
            named_root,
            PathBuf::from(r"C:\Users\demo\Downloads\MyLib\PowerLib")
        );
    }

    #[test]
    fn stage_progress_plan_is_monotonic_for_quick_place_and_full_export() {
        let quick = StageProgressPlan::new(false, false, true, false);
        let p_init = quick.percent("init", 0.0);
        let p_fetch_start = quick.percent("fetch", 0.0);
        let p_fetch_end = quick.percent("fetch", 1.0);
        let p_olb_mid = quick.percent("olb", 0.5);
        let p_fin = quick.percent("finalize", 0.5);
        let p_done = quick.percent("done", 1.0);
        assert!(p_init <= p_fetch_start);
        assert!(p_fetch_start < p_fetch_end);
        assert!(p_fetch_end < p_olb_mid);
        assert!(p_olb_mid < p_fin);
        assert_eq!(p_done, 100);

        let full = StageProgressPlan::new(true, true, true, true);
        let seq = [
            full.percent("init", 0.0),
            full.percent("fetch", 0.5),
            full.percent("step", 0.5),
            full.percent("datasheet", 0.5),
            full.percent("olb", 0.5),
            full.percent("allegro", 0.5),
            full.percent("finalize", 0.5),
            full.percent("done", 1.0),
        ];
        for pair in seq.windows(2) {
            assert!(
                pair[0] < pair[1],
                "Expected strictly increasing progress across full pipeline, got {seq:?}"
            );
        }
    }
}
