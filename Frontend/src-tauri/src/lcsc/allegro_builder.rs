use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    process::Command,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::error::{CommandError, CommandResult};

use super::{
    fixer,
    ir::{
        DrillKind, FootprintGraphic, FootprintLayer, HoleIr, LcscComponentIr, PadIr, PadLayer,
        PadShape,
    },
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct AllegroBatchOutcome {
    pub per_component: BTreeMap<String, AllegroComponentOutcome>,
    pub warnings: Vec<String>,
    pub retained_script_path: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct AllegroComponentOutcome {
    pub status: String,
    pub dra_path: Option<PathBuf>,
    pub psm_path: Option<PathBuf>,
    #[allow(dead_code)]
    pub step_bound: bool,
    pub warning: Option<String>,
}

struct ShapeDef {
    name: String,
    points: Vec<[f64; 2]>,
}

#[allow(clippy::too_many_arguments)]
#[allow(dead_code)]
pub fn build_allegro_batch(
    allegro_exe: &Path,
    cadence_root: Option<&Path>,
    pcb_out_dir: &Path,
    step_dir: Option<&Path>,
    components: &[LcscComponentIr],
    step_files_by_code: &BTreeMap<String, String>,
    bind_step_3d: bool,
    thermal_paste_windowing: bool,
    skip_existing: bool,
    encrypted_env_mode: bool,
    work_dir: &Path,
) -> CommandResult<AllegroBatchOutcome> {
    build_allegro_batch_with_progress(
        allegro_exe,
        cadence_root,
        pcb_out_dir,
        step_dir,
        components,
        step_files_by_code,
        bind_step_3d,
        thermal_paste_windowing,
        skip_existing,
        encrypted_env_mode,
        work_dir,
        None,
    )
}

fn needs_allegro_ascii_staging(path: &Path) -> bool {
    let s = path.to_string_lossy();
    s.bytes().any(|b| {
        !b.is_ascii()
            || b < 0x20
            || matches!(b, b'"' | b'$' | b'%' | b';' | b'&' | b'!')
    })
}

fn sync_staged_pcb_outputs(staged_dir: &Path, final_dir: &Path) -> CommandResult<()> {
    fs::create_dir_all(final_dir).map_err(|e| {
        CommandError::new(
            "ALLEGRO_PCB_DIR_FAILED",
            "Failed to create Allegro PCB output directory.",
            e.to_string(),
        )
    })?;
    let entries = fs::read_dir(staged_dir).map_err(|e| {
        CommandError::new(
            "ALLEGRO_STAGE_READ_FAILED",
            "Failed to read staged Allegro output directory.",
            e.to_string(),
        )
    })?;
    for entry in entries.flatten() {
        let src = entry.path();
        if !src.is_file() {
            continue;
        }
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(ext.as_str(), "dra" | "psm" | "pad" | "ssm") {
            continue;
        }
        let Some(name) = src.file_name() else {
            continue;
        };
        let dst = final_dir.join(name);
        fs::copy(&src, &dst).map_err(|e| {
            CommandError::new(
                "ALLEGRO_STAGE_SYNC_FAILED",
                "Failed to copy generated Allegro library file to output directory.",
                format!("{} -> {}: {}", src.display(), dst.display(), e),
            )
        })?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub fn build_allegro_batch_with_progress(
    allegro_exe: &Path,
    cadence_root: Option<&Path>,
    pcb_out_dir: &Path,
    step_dir: Option<&Path>,
    components: &[LcscComponentIr],
    step_files_by_code: &BTreeMap<String, String>,
    bind_step_3d: bool,
    thermal_paste_windowing: bool,
    skip_existing: bool,
    encrypted_env_mode: bool,
    work_dir: &Path,
    on_progress: Option<&dyn Fn(f32, &str)>,
) -> CommandResult<AllegroBatchOutcome> {
    let report = |fraction: f32, msg: String| {
        if let Some(cb) = on_progress {
            cb(fraction.clamp(0.0, 1.0), &msg);
        }
    };
    fs::create_dir_all(pcb_out_dir).map_err(|e| {
        CommandError::new(
            "ALLEGRO_PCB_DIR_FAILED",
            "Failed to create Allegro PCB output directory.",
            e.to_string(),
        )
    })?;
    fs::create_dir_all(work_dir).map_err(|e| {
        CommandError::new(
            "ALLEGRO_WORK_DIR_FAILED",
            "Failed to create Allegro work directory.",
            e.to_string(),
        )
    })?;

    let mut per_component: BTreeMap<String, AllegroComponentOutcome> = BTreeMap::new();
    let mut active_components: Vec<&LcscComponentIr> = Vec::new();
    let mut seen_fp: BTreeSet<String> = BTreeSet::new();

    for comp in components {
        let dra = pcb_out_dir.join(format!("{}.dra", comp.footprint_name));
        let psm = pcb_out_dir.join(format!("{}.psm", comp.footprint_name));
        let fp_key = comp.footprint_name.to_uppercase();

        if seen_fp.contains(&fp_key) {
            per_component.insert(
                comp.lcsc_code.clone(),
                AllegroComponentOutcome {
                    status: "reused_in_batch".to_string(),
                    dra_path: Some(dra),
                    psm_path: Some(psm),
                    step_bound: false,
                    warning: None,
                },
            );
            continue;
        }
        if skip_existing && dra.is_file() && psm.is_file() {
            per_component.insert(
                comp.lcsc_code.clone(),
                AllegroComponentOutcome {
                    status: "skipped_exists".to_string(),
                    dra_path: Some(dra),
                    psm_path: Some(psm),
                    step_bound: false,
                    warning: None,
                },
            );
            continue;
        }
        seen_fp.insert(fp_key);
        active_components.push(comp);
    }

    if active_components.is_empty() {
        report(
            1.0,
            "目标 Allegro 封装均已存在，已跳过重复编译".to_string(),
        );
        return Ok(AllegroBatchOutcome {
            per_component,
            warnings: Vec::new(),
            retained_script_path: None,
        });
    }

    // Collect deduplicated irregular polygon shape symbols (.ssm):
    // copper shape + outward-expanded soldermask shape.
    // Irregular polygon pads always use the exact 1:1 copper shape symbol for PASTEMASK
    // (centroid scaling distorts concave/comb polygons and pushes paste outside copper).
    let mut shapes: Vec<ShapeDef> = Vec::new();
    let mut seen_shapes: BTreeSet<String> = BTreeSet::new();
    for comp in &active_components {
        for pad in &comp.footprint.pads {
            if let (Some(ssm_name), PadShape::Polygon { points }) =
                (&pad.shape_symbol_name, &pad.shape)
            {
                if seen_shapes.insert(ssm_name.clone()) {
                    let ssm_file = pcb_out_dir.join(format!("{ssm_name}.ssm"));
                    if !(skip_existing && ssm_file.is_file()) {
                        shapes.push(ShapeDef {
                            name: ssm_name.clone(),
                            points: points.clone(),
                        });
                    }
                }
                if let Some(sm_name) = &pad.sm_shape_symbol_name {
                    if seen_shapes.insert(sm_name.clone()) {
                        let sm_file = pcb_out_dir.join(format!("{sm_name}.ssm"));
                        if !(skip_existing && sm_file.is_file()) {
                            let exp = pad.soldermask_expansion_mm.max(0.05);
                            shapes.push(ShapeDef {
                                name: sm_name.clone(),
                                points: fixer::offset_polygon_outward(points, exp),
                            });
                        }
                    }
                }
            }
        }
    }

    // Collect deduplicated padstacks (.pad)
    let mut unique_pads: Vec<&PadIr> = Vec::new();
    let mut seen_pads: BTreeSet<String> = BTreeSet::new();
    for comp in &active_components {
        for pad in &comp.footprint.pads {
            if seen_pads.insert(pad.padstack_name.clone()) {
                let pad_file = pcb_out_dir.join(format!("{}.pad", pad.padstack_name));
                if !(skip_existing && pad_file.is_file()) {
                    unique_pads.push(pad);
                }
            }
        }
    }

    let mut unique_holes: Vec<&HoleIr> = Vec::new();
    for comp in &active_components {
        for hole in &comp.footprint.holes {
            if seen_pads.insert(hole.padstack_name.clone()) {
                let pad_file = pcb_out_dir.join(format!("{}.pad", hole.padstack_name));
                if !(skip_existing && pad_file.is_file()) {
                    unique_holes.push(hole);
                }
            }
        }
    }

    let effective_cadence_root = cadence_root
        .map(Path::to_path_buf)
        .or_else(|| crate::system::infer_cadence_root_from_exe(allegro_exe));
    let target_version = detect_target_cadence_version(effective_cadence_root.as_deref(), allegro_exe);
    // SPB 16.6 lacks the `axlStepSet` SKILL API (added in 17.0+), so bind STEP models
    // via the native `step pkg map` (`FORM pkgmap3d`) script commands instead.
    let use_legacy_step_form = is_legacy_16x_version(target_version);

    let skill_path = work_dir.join("build_all.il");
    let scr_path = work_dir.join("runner.scr");
    let receipt_path = work_dir.join("allegro_receipt.txt");
    let jrl_path = work_dir.join("allegro_batch.jrl");

    report(
        0.15,
        format!(
            "正在生成 Allegro 编译脚本（{} 个封装 / {} 个焊盘 / {} 个异形形状）...",
            active_components.len(),
            unique_pads.len() + unique_holes.len(),
            shapes.len()
        ),
    );

    let stage_pcb_needed = needs_allegro_ascii_staging(pcb_out_dir);
    let exec_pcb_dir = if stage_pcb_needed {
        let dir = work_dir.join("stage_pcb");
        fs::create_dir_all(&dir).map_err(|e| {
            CommandError::new(
                "ALLEGRO_WORK_DIR_FAILED",
                "Failed to create staged Allegro PCB workspace.",
                e.to_string(),
            )
        })?;
        // Pre-seed any existing .ssm / .pad artifacts that active components reference when
        // skip_existing prevented regenerating them into the staged workspace.
        if skip_existing {
            for comp in &active_components {
                for pad in &comp.footprint.pads {
                    for ssm in pad
                        .shape_symbol_name
                        .iter()
                        .chain(pad.sm_shape_symbol_name.iter())
                    {
                        let src = pcb_out_dir.join(format!("{ssm}.ssm"));
                        let dst = dir.join(format!("{ssm}.ssm"));
                        if src.is_file() && !dst.is_file() {
                            let _ = fs::copy(&src, &dst);
                        }
                    }
                    let src = pcb_out_dir.join(format!("{}.pad", pad.padstack_name));
                    let dst = dir.join(format!("{}.pad", pad.padstack_name));
                    if src.is_file() && !dst.is_file() {
                        let _ = fs::copy(&src, &dst);
                    }
                }
                for hole in &comp.footprint.holes {
                    let src = pcb_out_dir.join(format!("{}.pad", hole.padstack_name));
                    let dst = dir.join(format!("{}.pad", hole.padstack_name));
                    if src.is_file() && !dst.is_file() {
                        let _ = fs::copy(&src, &dst);
                    }
                }
            }
        }
        dir
    } else {
        pcb_out_dir.to_path_buf()
    };

    let exec_step_dir: Option<PathBuf> = match step_dir {
        Some(sd) if bind_step_3d && needs_allegro_ascii_staging(sd) => {
            let dir = work_dir.join("stage_step");
            let _ = fs::create_dir_all(&dir);
            for comp in &active_components {
                if let Some(step_name) = step_files_by_code.get(&comp.lcsc_code) {
                    let src = sd.join(step_name);
                    let dst = dir.join(step_name);
                    if src.is_file() && !dst.is_file() {
                        let _ = fs::copy(&src, &dst);
                    }
                }
            }
            Some(dir)
        }
        Some(sd) => Some(sd.to_path_buf()),
        None => None,
    };

    let skill_src = render_batch_skill(
        &exec_pcb_dir,
        exec_step_dir.as_deref(),
        work_dir,
        &shapes,
        &unique_pads,
        &unique_holes,
        &active_components,
        step_files_by_code,
        bind_step_3d,
        use_legacy_step_form,
        thermal_paste_windowing,
        &receipt_path,
    );
    let scr_src = render_runner_scr(
        &exec_pcb_dir,
        work_dir,
        &skill_path,
        &shapes,
        &active_components,
        step_files_by_code,
        bind_step_3d && use_legacy_step_form,
    );

    fs::write(&skill_path, skill_src).map_err(|e| {
        CommandError::new(
            "ALLEGRO_SKILL_WRITE_FAILED",
            "Failed to write Allegro SKILL batch script.",
            e.to_string(),
        )
    })?;
    let scr_bytes = crate::util::encode_allegro_text(&scr_src);
    fs::write(&scr_path, scr_bytes).map_err(|e| {
        CommandError::new(
            "ALLEGRO_SCR_WRITE_FAILED",
            "Failed to write Allegro runner script.",
            e.to_string(),
        )
    })?;

    // In encrypted-environment mode, also generate a self-contained helper .bat right next to
    // the scripts so if DLP still interferes, the user can double-click to run manually.
    let bat_path = work_dir.join("run_allegro_build.bat");
    if encrypted_env_mode {
        let bat_src = render_manual_bat(
            effective_cadence_root.as_deref(),
            allegro_exe,
            &exec_pcb_dir,
            &scr_path,
        );
        let _ = fs::write(&bat_path, bat_src);
    }

    let guard_pcbenv_dirs = candidate_pcbenv_dirs(effective_cadence_root.as_deref());
    let _ui_guard = AllegroUiStateGuard::capture(&guard_pcbenv_dirs);

    report(
        0.35,
        if encrypted_env_mode {
            format!(
                "正在启动 Allegro 可见窗口编译 {} 个封装 (.pad/.dra/.psm)...",
                active_components.len()
            )
        } else {
            format!(
                "正在后台运行 Allegro 编译 {} 个封装 (.pad/.dra/.psm)...",
                active_components.len()
            )
        },
    );

    let mut tried_launch_labels: Vec<String> = Vec::new();
    let output = if encrypted_env_mode {
        // Encrypted / DLP compatibility mode:
        // - Visible GUI Allegro window (NO `-nographic`, NO `CREATE_NO_WINDOW`) so DLP UI/Qt
        //   hooks initialize cleanly instead of crashing with 0xC0000005.
        // - Keep user's real `HOME` and omit `-safe` so `allegro.exe` (as a DLP-controlled
        //   process) transparently decrypts its own `pcbenv/allegro.ini` & license cache.
        // - Still apply strict single-version Cadence `CDSROOT`/`PATH` isolation to prevent
        //   cross-version 0xC000007B DLL conflicts.
        let pcbenv_dirs = candidate_pcbenv_dirs(effective_cadence_root.as_deref());
        let plan = build_visible_launch_plan(&pcbenv_dirs, target_version);
        execute_allegro_plan(
            &plan,
            &mut tried_launch_labels,
            |spec| {
                let _ = fs::remove_file(&jrl_path);
                let mut cmd = Command::new(allegro_exe);
                cmd.current_dir(&exec_pcb_dir);
                if let Some(root) = effective_cadence_root.as_deref() {
                    crate::system::apply_cadence_process_env(&mut cmd, root);
                } else {
                    crate::util::apply_ascii_temp_env(&mut cmd);
                }
                spec.apply_args(&mut cmd);
                cmd.arg("-j").arg(&jrl_path);
                cmd.arg("-s").arg(&scr_path);
                cmd.output().map_err(|e| {
                    CommandError::new(
                        "ALLEGRO_EXEC_FAILED",
                        "Failed to launch Allegro PCB Editor window process.",
                        format!("{}: {}", allegro_exe.display(), e),
                    )
                })
            },
        )?
    } else {
        // Standard silent headless mode:
        // Isolate Allegro's HOME/pcbenv, prefer `-safe -product <base_license>` matching the target
        // Cadence major.minor version (avoiding cross-version 17.2+ product names on SPB 16.6) so
        // Allegro itself NEVER reads/writes user UI layout (`allegro.ini`, `.geo`, `.mru`, or Qt
        // `dockState`/`windowState`), wrap with a recursive Windows Registry UI guard, and apply
        // strict single-version Cadence `CDSROOT`/`PATH` isolation.
        let isolated_home = work_dir.join("isolated_home");
        let isolated_pcbenv = isolated_home.join("pcbenv");
        let _ = fs::create_dir_all(&isolated_pcbenv);
        let pcbenv_dirs = candidate_pcbenv_dirs(effective_cadence_root.as_deref());
        let plan = seed_isolated_pcbenv_and_plan(&isolated_pcbenv, &pcbenv_dirs, target_version);

        execute_allegro_plan(
            &plan,
            &mut tried_launch_labels,
            |spec| {
                let _ = fs::remove_file(&jrl_path);
                let mut cmd = Command::new(allegro_exe);
                cmd.current_dir(&exec_pcb_dir);
                if let Some(root) = effective_cadence_root.as_deref() {
                    crate::system::apply_cadence_process_env(&mut cmd, root);
                } else {
                    crate::util::apply_ascii_temp_env(&mut cmd);
                }
                cmd.env("HOME", &isolated_home);
                spec.apply_args(&mut cmd);
                cmd.arg("-nographic")
                    .arg("-j")
                    .arg(&jrl_path)
                    .arg("-s")
                    .arg(&scr_path);
                #[cfg(windows)]
                cmd.creation_flags(CREATE_NO_WINDOW);
                cmd.output().map_err(|e| {
                    CommandError::new(
                        "ALLEGRO_EXEC_FAILED",
                        "Failed to launch Allegro PCB Editor batch process.",
                        format!("{}: {}", allegro_exe.display(), e),
                    )
                })
            },
        )?
    };
    drop(_ui_guard);

    if stage_pcb_needed {
        sync_staged_pcb_outputs(&exec_pcb_dir, pcb_out_dir)?;
    }

    report(
        0.92,
        format!(
            "Allegro 编译完成，正在校验 {} 个封装产物 (.dra/.psm)...",
            active_components.len()
        ),
    );

    let mut warnings = Vec::new();
    let receipt_map = parse_receipt(&receipt_path);
    let jrl_text = if bind_step_3d && use_legacy_step_form {
        crate::util::read_allegro_text_file(&jrl_path).unwrap_or_default()
    } else {
        String::new()
    };
    let mut had_failure = false;

    for (idx, comp) in active_components.iter().enumerate() {
        let dra = pcb_out_dir.join(format!("{}.dra", comp.footprint_name));
        let psm = pcb_out_dir.join(format!("{}.psm", comp.footprint_name));
        let step_bound = receipt_map
            .get(&format!("STEP:{}", comp.lcsc_code))
            .map(|v| v == "OK")
            .unwrap_or_else(|| {
                bind_step_3d
                    && use_legacy_step_form
                    && comp.step_model.is_some()
                    && step_files_by_code
                        .get(&comp.lcsc_code)
                        .map(|name| journal_confirms_legacy_step_map(&jrl_text, idx, name))
                        .unwrap_or(false)
            });

        if dra.is_file() && psm.is_file() {
            per_component.insert(
                comp.lcsc_code.clone(),
                AllegroComponentOutcome {
                    status: if step_bound {
                        "created_with_3d".to_string()
                    } else {
                        "created".to_string()
                    },
                    dra_path: Some(dra),
                    psm_path: Some(psm),
                    step_bound,
                    warning: None,
                },
            );
        } else if dra.is_file() {
            had_failure = true;
            let warn = format!("{} 生成了 .dra 但未生成 .psm", comp.footprint_name);
            warnings.push(warn.clone());
            per_component.insert(
                comp.lcsc_code.clone(),
                AllegroComponentOutcome {
                    status: "partial_dra_only".to_string(),
                    dra_path: Some(dra),
                    psm_path: None,
                    step_bound,
                    warning: Some(warn),
                },
            );
        } else {
            had_failure = true;
            let err_note = receipt_map
                .get(&format!("ERR:{}", comp.lcsc_code))
                .cloned()
                .unwrap_or_else(|| {
                    let jrl_errors = extract_journal_errors(&jrl_path);
                    format_allegro_failure_note_detailed(
                        output.status.code(),
                        String::from_utf8_lossy(&output.stdout).trim(),
                        String::from_utf8_lossy(&output.stderr).trim(),
                        &jrl_errors,
                        &tried_launch_labels,
                        encrypted_env_mode,
                    )
                });
            warnings.push(format!("{} 封装生成失败: {}", comp.footprint_name, err_note));
            per_component.insert(
                comp.lcsc_code.clone(),
                AllegroComponentOutcome {
                    status: "failed".to_string(),
                    dra_path: None,
                    psm_path: None,
                    step_bound: false,
                    warning: Some(err_note),
                },
            );
        }
    }

    let retained_script_path = if encrypted_env_mode {
        if !had_failure && warnings.is_empty() {
            let _ = fs::remove_dir_all(work_dir);
            None
        } else if bat_path.is_file() {
            warnings.push(format!(
                "已保留加密环境编译脚本，可手动双击运行: {}",
                bat_path.display()
            ));
            Some(bat_path)
        } else {
            None
        }
    } else {
        None
    };

    Ok(AllegroBatchOutcome {
        per_component,
        warnings,
        retained_script_path,
    })
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub(crate) struct AllegroScriptRun {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub failure_note: String,
    pub tried_labels: Vec<String>,
}

pub(crate) fn discover_pcbenv_dirs(cadence_root: Option<&Path>) -> Vec<PathBuf> {
    candidate_pcbenv_dirs(cadence_root)
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: std::time::Duration,
    err_code: &str,
    err_msg: &str,
    exe_display: &Path,
) -> CommandResult<(std::process::Output, bool)> {
    use std::io::Read;
    use std::process::Stdio;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| {
        CommandError::new(err_code, err_msg, format!("{}: {}", exe_display.display(), e))
    })?;
    let _internal_pid_guard = crate::system::track_internal_allegro_pid(child.id());
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let t_out = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let t_err = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let deadline = std::time::Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    break child.wait().map_err(|e| {
                        CommandError::new(
                            err_code,
                            err_msg,
                            format!("{}: {}", exe_display.display(), e),
                        )
                    })?;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                return Err(CommandError::new(
                    err_code,
                    err_msg,
                    format!("{}: {}", exe_display.display(), e),
                ));
            }
        }
    };
    let stdout = t_out.join().unwrap_or_default();
    let stderr = t_err.join().unwrap_or_default();
    Ok((
        std::process::Output {
            status,
            stdout,
            stderr,
        },
        timed_out,
    ))
}

/// Shared isolated Allegro script runner reusing multi-version PATH isolation,
/// license-plan retry, `HOME/pcbenv` isolation (`-safe -nographic`), DLP visible
/// fallback, RAII registry dock-layout guard, and a hard wall-clock timeout.
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_allegro_script_batch(
    allegro_exe: &Path,
    cadence_root: Option<&Path>,
    working_dir: &Path,
    scr_path: &Path,
    jrl_path: &Path,
    work_dir: &Path,
    encrypted_env_mode: bool,
    timeout: std::time::Duration,
) -> CommandResult<AllegroScriptRun> {
    fs::create_dir_all(work_dir).map_err(|e| {
        CommandError::new(
            "ALLEGRO_WORK_DIR_FAILED",
            "Failed to create Allegro work directory.",
            e.to_string(),
        )
    })?;
    let effective_cadence_root = cadence_root
        .map(Path::to_path_buf)
        .or_else(|| crate::system::infer_cadence_root_from_exe(allegro_exe));
    let target_version = detect_target_cadence_version(effective_cadence_root.as_deref(), allegro_exe);
    let pcbenv_dirs = candidate_pcbenv_dirs(effective_cadence_root.as_deref());
    let _ui_guard = AllegroUiStateGuard::capture(&pcbenv_dirs);
    let mut tried_labels: Vec<String> = Vec::new();
    let mut any_timed_out = false;

    let output = if encrypted_env_mode {
        let mut plan = build_visible_launch_plan(&pcbenv_dirs, target_version);
        let cache_key = format!("vis:{}", allegro_exe.to_string_lossy().to_ascii_lowercase());
        promote_cached_launch_spec(&cache_key, &mut plan);
        let mut winner: Option<AllegroLaunchSpec> = None;
        let out = execute_allegro_plan(&plan, &mut tried_labels, |spec| {
            let _ = fs::remove_file(jrl_path);
            let mut cmd = Command::new(allegro_exe);
            cmd.current_dir(working_dir);
            if let Some(root) = effective_cadence_root.as_deref() {
                crate::system::apply_cadence_process_env(&mut cmd, root);
            } else {
                crate::util::apply_ascii_temp_env(&mut cmd);
            }
            spec.apply_args(&mut cmd);
            cmd.arg("-j").arg(jrl_path).arg("-s").arg(scr_path);
            let (out, timed_out) = run_command_with_timeout(
                &mut cmd,
                timeout,
                "ALLEGRO_EXEC_FAILED",
                "Failed to launch Allegro PCB Editor window process.",
                allegro_exe,
            )?;
            if timed_out {
                any_timed_out = true;
            } else if !should_retry_allegro_license(&out) {
                winner = Some(spec.clone());
            }
            Ok(out)
        })?;
        if let Some(w) = winner {
            remember_cached_launch_spec(&cache_key, w);
        }
        out
    } else {
        let isolated_home = work_dir.join("isolated_home");
        let isolated_pcbenv = isolated_home.join("pcbenv");
        let _ = fs::create_dir_all(&isolated_pcbenv);
        let mut plan = seed_isolated_pcbenv_and_plan(&isolated_pcbenv, &pcbenv_dirs, target_version);
        let cache_key = format!("nogui:{}", allegro_exe.to_string_lossy().to_ascii_lowercase());
        promote_cached_launch_spec(&cache_key, &mut plan);
        let mut winner: Option<AllegroLaunchSpec> = None;
        let out = execute_allegro_plan(&plan, &mut tried_labels, |spec| {
            let _ = fs::remove_file(jrl_path);
            let mut cmd = Command::new(allegro_exe);
            cmd.current_dir(working_dir);
            if let Some(root) = effective_cadence_root.as_deref() {
                crate::system::apply_cadence_process_env(&mut cmd, root);
            } else {
                crate::util::apply_ascii_temp_env(&mut cmd);
            }
            cmd.env("HOME", &isolated_home);
            spec.apply_args(&mut cmd);
            cmd.arg("-nographic")
                .arg("-j")
                .arg(jrl_path)
                .arg("-s")
                .arg(scr_path);
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            let (out, timed_out) = run_command_with_timeout(
                &mut cmd,
                timeout,
                "ALLEGRO_EXEC_FAILED",
                "Failed to launch Allegro PCB Editor batch process.",
                allegro_exe,
            )?;
            if timed_out {
                any_timed_out = true;
            } else if !should_retry_allegro_license(&out) {
                winner = Some(spec.clone());
            }
            Ok(out)
        })?;
        if let Some(w) = winner {
            remember_cached_launch_spec(&cache_key, w);
        }
        out
    };
    drop(_ui_guard);

    let jrl_errors = extract_journal_errors(jrl_path);
    let failure_note = if any_timed_out {
        format!(
            "Allegro 批处理执行超时（>{}s）{}",
            timeout.as_secs(),
            if jrl_errors.is_empty() {
                String::new()
            } else {
                format!(": {jrl_errors}")
            }
        )
    } else {
        format_allegro_failure_note_detailed(
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).trim(),
            String::from_utf8_lossy(&output.stderr).trim(),
            &jrl_errors,
            &tried_labels,
            encrypted_env_mode,
        )
    };

    Ok(AllegroScriptRun {
        exit_code: output.status.code(),
        timed_out: any_timed_out,
        failure_note,
        tried_labels,
    })
}

pub fn write_device_txt(devices_dir: &Path, comp: &LcscComponentIr) -> CommandResult<PathBuf> {
    fs::create_dir_all(devices_dir).map_err(|e| {
        CommandError::new(
            "DEVICES_DIR_FAILED",
            "Failed to create devices output directory.",
            e.to_string(),
        )
    })?;
    let path = devices_dir.join(format!("{}.txt", comp.footprint_name.to_lowercase()));
    let mut content = String::new();
    let _ = writeln!(content, "(DEVICE FILE: {})", comp.footprint_name);
    let _ = writeln!(content, "PACKAGE '{}'", comp.footprint_name);
    let _ = writeln!(content, "CLASS IC");
    let _ = writeln!(content, "PINCOUNT {}", comp.footprint.pads.len());
    let _ = writeln!(content, "PACKAGEPROP VALUE '{}'", comp.mpn.replace('\'', ""));
    let _ = writeln!(content, "PACKAGEPROP LCSC '{}'", comp.lcsc_code);
    let _ = writeln!(content, "END");
    fs::write(&path, content).map_err(|e| {
        CommandError::new(
            "DEVICES_WRITE_FAILED",
            "Failed to write Allegro device txt file.",
            e.to_string(),
        )
    })?;
    Ok(path)
}

fn clean_script_zero(v: f64) -> f64 {
    if v.abs() < 1e-6 {
        0.0
    } else {
        v
    }
}

fn render_runner_scr(
    pcb_out_dir: &Path,
    work_dir: &Path,
    skill_path: &Path,
    shapes: &[ShapeDef],
    components: &[&LcscComponentIr],
    step_files_by_code: &BTreeMap<String, String>,
    use_legacy_step_form: bool,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "setwindow pcb");
    let _ = writeln!(s, "set noconfirm");
    // SPB 16.6 defaults long name size to 31 when `-safe` skips user pcbenv/env.
    let _ = writeln!(s, "set allegro_long_name_size = 255");
    let _ = writeln!(
        s,
        "skill load({})",
        crate::bridge::to_skill_path_literal(&skill_path.to_string_lossy())
    );

    // 1. Build irregular shape symbols (.ssm)
    for (idx, shape) in shapes.iter().enumerate() {
        let tmp_dra = work_dir.join(format!("{}.dra", shape.name));
        let _ = writeln!(s, "new");
        let _ = writeln!(
            s,
            "newdrawfillin \"{}\" \"Shape symbol\"",
            to_skill_path(&tmp_dra)
        );
        let _ = writeln!(s, "skill bf_lcsc_build_shape_{idx}()");
    }

    // 2. Build all padstacks (.pad) in a single scratch Package drawing
    let scratch_dra = work_dir.join("_bf_pad_scratch.dra");
    let _ = writeln!(s, "new");
    let _ = writeln!(
        s,
        "newdrawfillin \"{}\" \"Package symbol\"",
        to_skill_path(&scratch_dra)
    );
    let _ = writeln!(s, "skill bf_lcsc_build_all_padstacks()");

    // 3. Build each component package (.dra + .psm + STEP mapping)
    for (idx, comp) in components.iter().enumerate() {
        let dra_path = pcb_out_dir.join(format!("{}.dra", comp.footprint_name));
        let _ = writeln!(s, "new");
        let _ = writeln!(
            s,
            "newdrawfillin \"{}\" \"Package symbol\"",
            to_skill_path(&dra_path)
        );
        let _ = writeln!(s, "skill bf_lcsc_build_pkg_{idx}()");
        if use_legacy_step_form {
            if let (Some(step_name), Some(step_meta)) = (
                step_files_by_code.get(&comp.lcsc_code),
                comp.step_model.as_ref(),
            ) {
                let _ = writeln!(s, "step pkg map");
                let _ = writeln!(s, "setwindow form.pkgmap3d");
                let _ = writeln!(s, "FORM pkgmap3d stplist {step_name}");
                let _ = writeln!(
                    s,
                    "FORM pkgmap3d rotation_x {:.2}",
                    clean_script_zero(step_meta.rotation_x_deg)
                );
                let _ = writeln!(
                    s,
                    "FORM pkgmap3d rotation_y {:.2}",
                    clean_script_zero(step_meta.rotation_y_deg)
                );
                let _ = writeln!(
                    s,
                    "FORM pkgmap3d rotation_z {:.2}",
                    clean_script_zero(step_meta.rotation_z_deg)
                );
                let _ = writeln!(
                    s,
                    "FORM pkgmap3d offset_x {:.4}",
                    clean_script_zero(step_meta.offset_x_mm)
                );
                let _ = writeln!(
                    s,
                    "FORM pkgmap3d offset_y {:.4}",
                    clean_script_zero(step_meta.offset_y_mm)
                );
                let _ = writeln!(
                    s,
                    "FORM pkgmap3d offset_z {:.4}",
                    clean_script_zero(step_meta.offset_z_mm)
                );
                // Optional on earlier SPB 16.6 ISRs; Allegro ignores unknown form lines safely.
                let _ = writeln!(s, "FORM pkgmap3d use_step_color YES");
                let _ = writeln!(s, "FORM pkgmap3d save_current");
                let _ = writeln!(s, "FORM pkgmap3d done");
                let _ = writeln!(s, "setwindow pcb");
                let _ = writeln!(s, "skill bf_lcsc_finish_pkg_{idx}()");
            }
        }
    }

    let _ = writeln!(s, "exit");
    s
}

fn journal_confirms_legacy_step_map(jrl_text: &str, idx: usize, step_name: &str) -> bool {
    let start_marker = format!("bf_lcsc_build_pkg_{idx}()");
    let end_marker = format!("bf_lcsc_finish_pkg_{idx}()");
    let Some(start) = jrl_text.find(&start_marker) else {
        return false;
    };
    let slice = &jrl_text[start..];
    let slice = slice
        .find(&end_marker)
        .map(|end| &slice[..end])
        .unwrap_or(slice);
    let mut saw_step = false;
    let mut saw_save = false;
    for line in slice.lines() {
        let trimmed = line.trim();
        let body = trimmed
            .strip_prefix("\\e")
            .or_else(|| trimmed.strip_prefix("\\w"))
            .or_else(|| trimmed.strip_prefix("\\i"))
            .unwrap_or(trimmed)
            .trim();
        let body_no_ts = body
            .strip_prefix('(')
            .and_then(|rest| rest.split_once(')').map(|(_, tail)| tail.trim()))
            .unwrap_or(body);
        if body_no_ts.contains("Command not found")
            && body_no_ts.to_ascii_lowercase().contains("step")
        {
            return false;
        }
        if (trimmed.starts_with("\\e")
            || body_no_ts.starts_with("E-")
            || body_no_ts.starts_with("ERROR("))
            && !body_no_ts.contains("use_step_color")
        {
            return false;
        }
        if body_no_ts.contains("FORM pkgmap3d stplist") && body_no_ts.contains(step_name) {
            saw_step = true;
        }
        if body_no_ts.contains("FORM pkgmap3d save_current") {
            saw_save = true;
        }
    }
    saw_step && saw_save
}

#[allow(clippy::too_many_arguments)]
fn render_batch_skill(
    pcb_out_dir: &Path,
    step_dir: Option<&Path>,
    work_dir: &Path,
    shapes: &[ShapeDef],
    pads: &[&PadIr],
    holes: &[&HoleIr],
    components: &[&LcscComponentIr],
    step_files_by_code: &BTreeMap<String, String>,
    bind_step_3d: bool,
    use_legacy_step_form: bool,
    thermal_paste_windowing: bool,
    receipt_path: &Path,
) -> String {
    let pcb_lit = crate::bridge::to_skill_path_literal(&pcb_out_dir.to_string_lossy());
    let step_lit = step_dir
        .map(|d| crate::bridge::to_skill_path_literal(&d.to_string_lossy()))
        .unwrap_or_else(|| pcb_lit.clone());
    let receipt_lit = crate::bridge::to_skill_path_literal(&receipt_path.to_string_lossy());

    let mut il = String::with_capacity(16384);
    let _ = writeln!(il, "; BoomFlow LCSC Allegro Batch Builder (SPB 16.6+)");
    let _ = writeln!(
        il,
        "procedure( _bfLcscLog(line)\n\
           let((p)\n\
             p = outfile({receipt_lit} \"a\")\n\
             when(p fprintf(p \"%s\\n\" line) close(p))\n\
           )\n\
         )\n"
    );
    let _ = writeln!(
        il,
        "procedure( _bfLcscInitEnv()\n\
           let((padPath psmPath stepPath maxLen)\n\
             errset(axlSetVariable(\"allegro_long_name_size\" 255))\n\
             maxLen = car(errset(axlDBControl('maxNameLength)))\n\
             when(numberp(maxLen) && maxLen < 255\n\
               errset(axlDBControl('maxNameLength 255))\n\
             )\n\
             padPath = if(getd('axlGetVariableList) then axlGetVariableList(\"PADPATH\") else axlGetVariable(\"PADPATH\"))\n\
             padPath = cond((dtpr(padPath) padPath) (stringp(padPath) if(getd('axlGetVariableList) then list(padPath) else parseString(padPath \" \"))) (t nil))\n\
             axlSetVariable(\"PADPATH\" cons({pcb_lit} padPath))\n\
             psmPath = if(getd('axlGetVariableList) then axlGetVariableList(\"PSMPATH\") else axlGetVariable(\"PSMPATH\"))\n\
             psmPath = cond((dtpr(psmPath) psmPath) (stringp(psmPath) if(getd('axlGetVariableList) then list(psmPath) else parseString(psmPath \" \"))) (t nil))\n\
             axlSetVariable(\"PSMPATH\" cons({pcb_lit} psmPath))\n\
             stepPath = if(getd('axlGetVariableList) then axlGetVariableList(\"STEPPATH\") else axlGetVariable(\"STEPPATH\"))\n\
             stepPath = cond((dtpr(stepPath) stepPath) (stringp(stepPath) if(getd('axlGetVariableList) then list(stepPath) else parseString(stepPath \" \"))) (t nil))\n\
             axlSetVariable(\"STEPPATH\" cons({step_lit} stepPath))\n\
           )\n\
         )\n"
    );
    let _ = writeln!(
        il,
        "procedure( _bfLcscCompileSymbol(symName symType)\n\
           let((r)\n\
             r = errset(axlCompileSymbol(?symbol symName ?type symType ?silent t ?silentOnOverwrite t))\n\
             unless(r\n\
               r = errset(axlCompileSymbol(?symbol symName ?type symType ?silent t))\n\
             )\n\
             r\n\
           )\n\
         )\n"
    );
    let _ = writeln!(
        il,
        "procedure( _bfLcscSaveDesign(designPath)\n\
           let((r)\n\
             r = errset(axlSaveDesign(?design designPath ?noConfirm t ?noMru t))\n\
             unless(r\n\
               r = errset(axlSaveDesign(?design designPath ?noConfirm t))\n\
             )\n\
             r\n\
           )\n\
         )\n"
    );
    let _ = writeln!(
        il,
        "procedure( _bfLcscSetupMm(halfW halfH)\n\
           let((w h)\n\
             w = max(halfW 50.0)\n\
             h = max(halfH 50.0)\n\
             axlDBChangeDesignUnits(\"millimeters\" 4)\n\
             axlDBChangeDesignExtents(list(list(-w -h) list(w h)))\n\
           )\n\
         )\n"
    );
    let _ = writeln!(
        il,
        "procedure( _bfLcscBindStep(stepFile rx ry rz ox oy oz)\n\
           let((res g scale)\n\
             res = car(errset(axlStepSet('primary nil stepFile list('rotation_x rx 'rotation_y ry 'rotation_z rz 'offset_x ox 'offset_y oy 'offset_z oz))))\n\
             when(res && isCallable('axlStepGet)\n\
               g = car(errset(axlStepGet(nil 'primary nil)))\n\
               when(g\n\
                 scale = nil\n\
                 cond(\n\
                   (abs(ox) >= abs(oy) && abs(ox) >= abs(oz) && abs(ox) > 0.005 && numberp(g->offset_x) && abs(g->offset_x) > 1e-6\n\
                     scale = ox / g->offset_x)\n\
                   (abs(oy) >= abs(oz) && abs(oy) > 0.005 && numberp(g->offset_y) && abs(g->offset_y) > 1e-6\n\
                     scale = oy / g->offset_y)\n\
                   (abs(oz) > 0.005 && numberp(g->offset_z) && abs(g->offset_z) > 1e-6\n\
                     scale = oz / g->offset_z)\n\
                 )\n\
                 when(scale && abs(scale - 1.0) > 0.05 && scale > 0.01 && scale < 1000.0\n\
                   res = car(errset(axlStepSet('primary nil stepFile list('rotation_x rx 'rotation_y ry 'rotation_z rz 'offset_x (ox * scale) 'offset_y (oy * scale) 'offset_z (oz * scale)))))\n\
                 )\n\
               )\n\
             )\n\
             res\n\
           )\n\
         )\n"
    );

    // 1. Shape symbol builders
    for (idx, shape) in shapes.iter().enumerate() {
        let shape_dra_lit = crate::bridge::to_skill_path_literal(
            &work_dir.join(format!("{}.dra", shape.name)).to_string_lossy(),
        );
        let shape_name_lit = crate::bridge::to_skill_literal(&shape.name);
        let _ = writeln!(il, "procedure( bf_lcsc_build_shape_{idx}()");
        let _ = writeln!(il, "  let((path)");
        let _ = writeln!(il, "    _bfLcscInitEnv()");
        let _ = writeln!(il, "    _bfLcscSetupMm(25.0 25.0)");
        if let Some(first) = shape.points.first() {
            let _ = writeln!(
                il,
                "    path = axlPathStart(list({:.4}:{:.4}))",
                first[0], first[1]
            );
            for pt in shape.points.iter().skip(1) {
                let _ = writeln!(il, "    axlPathLine(path 0.0 {:.4}:{:.4})", pt[0], pt[1]);
            }
            let _ = writeln!(
                il,
                "    axlPathLine(path 0.0 {:.4}:{:.4})",
                first[0], first[1]
            );
            let _ = writeln!(il, "    axlDBCreateShape(path t \"ETCH/TOP\")");
            let _ = writeln!(
                il,
                "    _bfLcscCompileSymbol({shape_name_lit} \"shape\")"
            );
        }
        let _ = writeln!(il, "    _bfLcscSaveDesign({shape_dra_lit})");
        let _ = writeln!(il, "  )\n)\n");
    }

    // 2. Padstack builder
    let scratch_dra_lit = crate::bridge::to_skill_path_literal(
        &work_dir.join("_bf_pad_scratch.dra").to_string_lossy(),
    );
    let _ = writeln!(il, "procedure( bf_lcsc_build_all_padstacks()");
    let _ = writeln!(il, "  let((drillData padList)");
    let _ = writeln!(il, "    _bfLcscInitEnv()");
    let _ = writeln!(il, "    _bfLcscSetupMm(50.0 50.0)");

    for pad in pads {
        emit_padstack_skill(&mut il, pad, thermal_paste_windowing);
    }
    for hole in holes {
        emit_npth_padstack_skill(&mut il, hole);
    }

    let _ = writeln!(il, "    _bfLcscSaveDesign({scratch_dra_lit})");
    let _ = writeln!(il, "  )\n)\n");

    // 3. Package symbol builders
    for (idx, comp) in components.iter().enumerate() {
        let step_file = step_files_by_code.get(&comp.lcsc_code).map(|s| s.as_str());
        emit_package_skill(
            &mut il,
            idx,
            comp,
            step_file,
            bind_step_3d,
            use_legacy_step_form,
            thermal_paste_windowing,
            pcb_out_dir,
        );
    }

    il
}

fn emit_padstack_skill(il: &mut String, pad: &PadIr, thermal_paste_windowing: bool) {
    let w = pad.width_mm.max(0.05);
    let h = pad.height_mm.max(0.05);
    let sm = (pad.soldermask_expansion_mm * 2.0).max(0.0);

    let (fig_expr, sm_fig_expr, pm_fig_expr, fig_size_expr, sm_size_expr) =
        if let Some(ssm_name) = &pad.shape_symbol_name {
            let ssm_lit = crate::bridge::to_skill_literal(ssm_name);
            let sm_fig = pad
                .sm_shape_symbol_name
                .as_deref()
                .map(crate::bridge::to_skill_literal)
                .unwrap_or_else(|| ssm_lit.clone());
            // Irregular polygon pads always use 1:1 copper shape symbol for PASTEMASK
            let pm_fig = ssm_lit.clone();
            (
                ssm_lit,
                sm_fig,
                pm_fig,
                format!("list({:.4} {:.4})", w + 0.1, h + 0.1),
                format!("list({:.4} {:.4})", w + sm + 0.1, h + sm + 0.1),
            )
        } else {
            let fig = match pad.shape {
                PadShape::Circle => "'CIRCLE",
                PadShape::Oblong => {
                    if h > w {
                        "'OBLONG_Y"
                    } else {
                        "'OBLONG_X"
                    }
                }
                _ => {
                    if (w - h).abs() < 0.005 {
                        "'SQUARE"
                    } else {
                        "'RECTANGLE"
                    }
                }
            };
            (
                fig.to_string(),
                fig.to_string(),
                fig.to_string(),
                format!("list({:.4} {:.4})", w, h),
                format!("list({:.4} {:.4})", w + sm, h + sm),
            )
        };

    if let Some(drill) = &pad.drill {
        let plating = if drill.plated {
            "'PLATED"
        } else {
            "'NON_PLATED"
        };
        match drill.kind {
            DrillKind::OvalSlot | DrillKind::RectSlot => {
                let hole_type = if matches!(drill.kind, DrillKind::RectSlot) {
                    "'RECTANGLE_SLOT"
                } else {
                    "'OVAL_SLOT"
                };
                // Determine slot orientation (local X vs local Y)
                let vertical = (drill.slot_rotation_deg - 90.0).abs() < 45.0
                    || (drill.slot_rotation_deg - 270.0).abs() < 45.0;
                let (sx, sy, dfig) = if vertical {
                    (drill.diameter_mm, drill.slot_length_mm, "'OBLONG_Y")
                } else {
                    (drill.slot_length_mm, drill.diameter_mm, "'OBLONG_X")
                };
                let _ = writeln!(
                    il,
                    "    drillData = make_axlPadStackDrill(?holeType {hole_type} ?slotSize list({sx:.4} {sy:.4}) ?figure {dfig} ?figureSize list({sx:.4} {sy:.4}) ?plating {plating})"
                );
            }
            DrillKind::Circle => {
                let d = drill.diameter_mm.max(0.1);
                let _ = writeln!(
                    il,
                    "    drillData = make_axlPadStackDrill(?holeType 'CIRCLE_DRILL ?drillDiameter {d:.4} ?figure 'CIRCLE ?figureSize list({d:.4} {d:.4}) ?plating {plating})"
                );
            }
        }
        let _ = writeln!(il, "    padList = list(");
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"TOP\" ?type 'REGULAR ?figure {fig_expr} ?figureSize {fig_size_expr})"
        );
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"DEFAULT INTERNAL\" ?type 'REGULAR ?figure {fig_expr} ?figureSize {fig_size_expr})"
        );
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"BOTTOM\" ?type 'REGULAR ?figure {fig_expr} ?figureSize {fig_size_expr})"
        );
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"SOLDERMASK_TOP\" ?type 'REGULAR ?figure {sm_fig_expr} ?figureSize {sm_size_expr})"
        );
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"SOLDERMASK_BOTTOM\" ?type 'REGULAR ?figure {sm_fig_expr} ?figureSize {sm_size_expr})"
        );
        let _ = writeln!(il, "    )");
        let ps_lit = crate::bridge::to_skill_literal(&pad.padstack_name);
        let _ = writeln!(
            il,
            "    errset(axlDBCreatePadStack({ps_lit} drillData padList t))"
        );
        let _ = writeln!(il, "    errset(axlPadstackToDisk({ps_lit}))");
    } else {
        let (etch, sm_layer, pm_layer) = match pad.layer {
            PadLayer::Bottom => ("BOTTOM", "SOLDERMASK_BOTTOM", "PASTEMASK_BOTTOM"),
            _ => ("TOP", "SOLDERMASK_TOP", "PASTEMASK_TOP"),
        };
        // Convex thermal pads with valid IPC-7525 windows place segmented apertures on
        // PACKAGE GEOMETRY/PASTEMASK_* and omit solid padstack paste; all other pads
        // (including concave polygons) keep exact 1:1 padstack paste.
        let use_segmented_pkg_paste = thermal_paste_windowing
            && pad.is_thermal_pad
            && !fixer::compute_convex_thermal_paste_windows(pad).is_empty();

        let _ = writeln!(il, "    padList = list(");
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"{etch}\" ?type 'REGULAR ?figure {fig_expr} ?figureSize {fig_size_expr})"
        );
        let _ = writeln!(
            il,
            "      make_axlPadStackPad(?layer \"{sm_layer}\" ?type 'REGULAR ?figure {sm_fig_expr} ?figureSize {sm_size_expr})"
        );
        if !use_segmented_pkg_paste {
            let _ = writeln!(
                il,
                "      make_axlPadStackPad(?layer \"{pm_layer}\" ?type 'REGULAR ?figure {pm_fig_expr} ?figureSize {fig_size_expr})"
            );
        }
        let _ = writeln!(il, "    )");
        let ps_lit = crate::bridge::to_skill_literal(&pad.padstack_name);
        let _ = writeln!(
            il,
            "    errset(axlDBCreatePadStack({ps_lit} nil padList t))"
        );
        let _ = writeln!(il, "    errset(axlPadstackToDisk({ps_lit}))");
    }
}

fn emit_npth_padstack_skill(il: &mut String, hole: &HoleIr) {
    let d = hole.diameter_mm.max(0.2);
    let sm = d + 0.1;
    let _ = writeln!(
        il,
        "    drillData = make_axlPadStackDrill(?holeType 'CIRCLE_DRILL ?drillDiameter {d:.4} ?figure 'CIRCLE ?figureSize list({d:.4} {d:.4}) ?plating 'NON_PLATED)"
    );
    let _ = writeln!(
        il,
        "    padList = list(\n\
           make_axlPadStackPad(?layer \"SOLDERMASK_TOP\" ?type 'REGULAR ?figure 'CIRCLE ?figureSize list({sm:.4} {sm:.4}))\n\
           make_axlPadStackPad(?layer \"SOLDERMASK_BOTTOM\" ?type 'REGULAR ?figure 'CIRCLE ?figureSize list({sm:.4} {sm:.4}))\n\
         )"
    );
    let hole_ps_lit = crate::bridge::to_skill_literal(&hole.padstack_name);
    let _ = writeln!(
        il,
        "    errset(axlDBCreatePadStack({hole_ps_lit} drillData padList t))"
    );
    let _ = writeln!(il, "    errset(axlPadstackToDisk({hole_ps_lit}))");
}

#[allow(clippy::too_many_arguments)]
fn emit_package_skill(
    il: &mut String,
    idx: usize,
    comp: &LcscComponentIr,
    step_file: Option<&str>,
    bind_step_3d: bool,
    use_legacy_step_form: bool,
    thermal_paste_windowing: bool,
    pcb_out_dir: &Path,
) {
    let dra_path_lit = crate::bridge::to_skill_path_literal(
        &pcb_out_dir
            .join(format!("{}.dra", comp.footprint_name))
            .to_string_lossy(),
    );
    let fp_name_lit = crate::bridge::to_skill_literal(&comp.footprint_name);
    let half_w = (comp.footprint.dimensions.total_width_mm + 25.0).max(50.0);
    let half_h = (comp.footprint.dimensions.total_height_mm + 25.0).max(50.0);

    let _ = writeln!(il, "procedure( bf_lcsc_build_pkg_{idx}()");
    let _ = writeln!(
        il,
        "  let((pinTextOrient pinText refOrient path shp stepRes)"
    );
    let _ = writeln!(il, "    _bfLcscInitEnv()");
    let _ = writeln!(il, "    _bfLcscSetupMm({half_w:.2} {half_h:.2})");
    let _ = writeln!(
        il,
        "    pinTextOrient = make_axlTextOrientation(?textBlock \"1\" ?rotation 0.0 ?mirrored nil ?justify \"center\")"
    );

    // Electrical pins
    for pad in &comp.footprint.pads {
        let pin_num_lit = crate::bridge::to_skill_literal(&pad.number);
        let ps_lit = crate::bridge::to_skill_literal(&pad.padstack_name);
        let _ = writeln!(
            il,
            "    pinText = make_axlPinText(?number {pin_num_lit} ?offset 0:0 ?text pinTextOrient)"
        );
        let _ = writeln!(
            il,
            "    errset(axlDBCreatePin({ps_lit} {:.4}:{:.4} pinText {:.2}))",
            pad.x_mm, pad.y_mm, pad.rotation_deg
        );

        // Emit IPC-7525 segmented paste mask windows on PACKAGE GEOMETRY/PASTEMASK_*
        // for any convex thermal pad (Rect, Circle, Oblong, or convex Polygon)
        if thermal_paste_windowing && pad.is_thermal_pad && pad.drill.is_none() {
            let windows = fixer::compute_convex_thermal_paste_windows(pad);
            if !windows.is_empty() {
                emit_thermal_paste_windows_skill(il, pad, &windows);
            }
        }
    }

    // NPTH mechanical holes
    for hole in &comp.footprint.holes {
        let hole_ps_lit = crate::bridge::to_skill_literal(&hole.padstack_name);
        let _ = writeln!(
            il,
            "    errset(axlDBCreatePin({hole_ps_lit} {:.4}:{:.4} nil 0.0))",
            hole.x_mm, hole.y_mm
        );
    }

    // Footprint graphics (silkscreen / assembly / place_bound)
    let pkg_height_mm = comp
        .step_model
        .as_ref()
        .map(|m| {
            m.model_height_mm
                .filter(|h| *h > 0.1)
                .unwrap_or_else(|| m.offset_z_mm.abs().max(1.0))
        })
        .unwrap_or(1.5);

    for g in &comp.footprint.graphics {
        match g {
            FootprintGraphic::Polyline {
                layer,
                width_mm,
                points,
            } => {
                let Some(allegro_layer) = allegro_line_layer(layer) else {
                    continue;
                };
                if points.len() < 2 {
                    continue;
                }
                let _ = writeln!(
                    il,
                    "    path = axlPathStart(list({:.4}:{:.4}) {:.4})",
                    points[0][0], points[0][1], width_mm
                );
                for pt in points.iter().skip(1) {
                    let _ = writeln!(
                        il,
                        "    axlPathLine(path {:.4} {:.4}:{:.4})",
                        width_mm, pt[0], pt[1]
                    );
                }
                let _ = writeln!(il, "    errset(axlDBCreatePath(path \"{allegro_layer}\"))");
            }
            FootprintGraphic::Circle {
                layer,
                cx_mm,
                cy_mm,
                radius_mm,
                width_mm,
            } => {
                let Some(allegro_layer) = allegro_line_layer(layer) else {
                    continue;
                };
                let _ = writeln!(
                    il,
                    "    errset(axlDBCreateCircle(list({cx_mm:.4}:{cy_mm:.4} {radius_mm:.4}) {width_mm:.4} \"{allegro_layer}\"))"
                );
            }
            FootprintGraphic::Polygon {
                layer,
                points,
                filled,
            } => {
                let cleaned = clean_closed_polygon(points);
                if cleaned.len() < 3 {
                    continue;
                }
                if *layer == FootprintLayer::PlaceBoundTop {
                    let _ = writeln!(
                        il,
                        "    path = axlPathStart(list({:.4}:{:.4}))",
                        cleaned[0][0], cleaned[0][1]
                    );
                    for pt in cleaned.iter().skip(1) {
                        let _ = writeln!(il, "    axlPathLine(path 0.0 {:.4}:{:.4})", pt[0], pt[1]);
                    }
                    let _ = writeln!(
                        il,
                        "    axlPathLine(path 0.0 {:.4}:{:.4})",
                        cleaned[0][0], cleaned[0][1]
                    );
                    let _ = writeln!(
                        il,
                        "    shp = car(errset(axlDBCreateShape(path t \"PACKAGE GEOMETRY/PLACE_BOUND_TOP\")))"
                    );
                    let _ = writeln!(
                        il,
                        "    when(shp && car(shp) errset(axlDBAddProp(car(shp) list(\"PACKAGE_HEIGHT_MAX\" \"{pkg_height_mm:.2} MM\"))))"
                    );
                } else if let Some(allegro_layer) = allegro_line_layer(layer) {
                    if *layer == FootprintLayer::AssemblyTop || *filled {
                        // Emit filled Allegro Shape (e.g. pin assembly regions on PACKAGE GEOMETRY/ASSEMBLY_TOP)
                        let _ = writeln!(
                            il,
                            "    path = axlPathStart(list({:.4}:{:.4}))",
                            cleaned[0][0], cleaned[0][1]
                        );
                        for pt in cleaned.iter().skip(1) {
                            let _ = writeln!(
                                il,
                                "    axlPathLine(path 0.0 {:.4}:{:.4})",
                                pt[0], pt[1]
                            );
                        }
                        let _ = writeln!(
                            il,
                            "    axlPathLine(path 0.0 {:.4}:{:.4})",
                            cleaned[0][0], cleaned[0][1]
                        );
                        let _ = writeln!(
                            il,
                            "    errset(axlDBCreateShape(path t \"{allegro_layer}\"))"
                        );
                    } else {
                        let _ = writeln!(
                            il,
                            "    path = axlPathStart(list({:.4}:{:.4}) 0.12)",
                            cleaned[0][0], cleaned[0][1]
                        );
                        for pt in cleaned.iter().skip(1) {
                            let _ =
                                writeln!(il, "    axlPathLine(path 0.12 {:.4}:{:.4})", pt[0], pt[1]);
                        }
                        let _ = writeln!(
                            il,
                            "    axlPathLine(path 0.12 {:.4}:{:.4})",
                            cleaned[0][0], cleaned[0][1]
                        );
                        let _ = writeln!(il, "    errset(axlDBCreatePath(path \"{allegro_layer}\"))");
                    }
                }
            }
        }
    }

    // RefDes labels (Silkscreen Top & Assembly Top), centered on footprint bounding box
    let ref_x =
        (comp.footprint.dimensions.bbox_min_x_mm + comp.footprint.dimensions.bbox_max_x_mm) * 0.5;
    let asm_y =
        (comp.footprint.dimensions.bbox_min_y_mm + comp.footprint.dimensions.bbox_max_y_mm) * 0.5;
    let ref_y = comp.footprint.dimensions.bbox_max_y_mm + 1.0;
    let ref_text_lit = crate::bridge::to_skill_literal(&format!("{}*", comp.refdes_prefix));
    let _ = writeln!(
        il,
        "    refOrient = make_axlTextOrientation(?textBlock \"2\" ?rotation 0.0 ?mirrored nil ?justify \"center\")"
    );
    let _ = writeln!(
        il,
        "    errset(axlDBCreateText({ref_text_lit} {ref_x:.4}:{ref_y:.4} refOrient \"REF DES/SILKSCREEN_TOP\"))"
    );
    let _ = writeln!(
        il,
        "    errset(axlDBCreateText({ref_text_lit} {ref_x:.4}:{asm_y:.4} refOrient \"REF DES/ASSEMBLY_TOP\"))"
    );

    let deferred_legacy_step =
        bind_step_3d && use_legacy_step_form && step_file.is_some() && comp.step_model.is_some();

    if deferred_legacy_step {
        // Save the drawing cleanly before `runner.scr` runs `step pkg map` so Allegro 16.6
        // does not pause on an unsaved-design confirmation dialog; `bf_lcsc_finish_pkg_{idx}`
        // compiles the `.psm` and re-saves `.dra` immediately after `FORM pkgmap3d done`.
        let _ = writeln!(il, "    _bfLcscSaveDesign({dra_path_lit})");
        let _ = writeln!(il, "  )\n)\n");
        let _ = writeln!(il, "procedure( bf_lcsc_finish_pkg_{idx}()");
        let _ = writeln!(il, "  let((g)");
        let step_ok_lit = crate::bridge::to_skill_literal(&format!("STEP:{}=OK", comp.lcsc_code));
        let step_fail_lit = crate::bridge::to_skill_literal(&format!("STEP:{}=FAIL", comp.lcsc_code));
        let pkg_done_lit = crate::bridge::to_skill_literal(&format!("PKG:{}=DONE", comp.lcsc_code));
        let _ = writeln!(
            il,
            "    when(isCallable('axlStepGet)\n\
               g = car(errset(axlStepGet(nil 'primary nil)))\n\
               if(g then _bfLcscLog({step_ok_lit}) else _bfLcscLog({step_fail_lit}))\n\
             )"
        );
        let _ = writeln!(
            il,
            "    _bfLcscCompileSymbol({fp_name_lit} \"package\")"
        );
        let _ = writeln!(il, "    _bfLcscSaveDesign({dra_path_lit})");
        let _ = writeln!(il, "    _bfLcscLog({pkg_done_lit})");
        let _ = writeln!(il, "  )\n)\n");
    } else {
        // Optional native SPB 17.2+ 3D STEP binding via self-calibrating _bfLcscBindStep
        if bind_step_3d {
            if let (Some(step_name), Some(step_meta)) = (step_file, comp.step_model.as_ref()) {
                let step_name_lit = crate::bridge::to_skill_literal(step_name);
                let step_ok_lit =
                    crate::bridge::to_skill_literal(&format!("STEP:{}=OK", comp.lcsc_code));
                let step_fail_lit =
                    crate::bridge::to_skill_literal(&format!("STEP:{}=FAIL", comp.lcsc_code));
                let _ = writeln!(
                    il,
                    "    when(isCallable('axlStepSet)\n\
                       stepRes = _bfLcscBindStep({step_name_lit} {rx:.2} {ry:.2} {rz:.2} {ox:.4} {oy:.4} {oz:.4})\n\
                       if(stepRes then _bfLcscLog({step_ok_lit}) else _bfLcscLog({step_fail_lit}))\n\
                     )",
                    rx = step_meta.rotation_x_deg,
                    ry = step_meta.rotation_y_deg,
                    rz = step_meta.rotation_z_deg,
                    ox = step_meta.offset_x_mm,
                    oy = step_meta.offset_y_mm,
                    oz = step_meta.offset_z_mm,
                );
            }
        }

        // Compile .psm and save .dra
        let pkg_done_lit = crate::bridge::to_skill_literal(&format!("PKG:{}=DONE", comp.lcsc_code));
        let _ = writeln!(
            il,
            "    _bfLcscCompileSymbol({fp_name_lit} \"package\")"
        );
        let _ = writeln!(il, "    _bfLcscSaveDesign({dra_path_lit})");
        let _ = writeln!(il, "    _bfLcscLog({pkg_done_lit})");
        let _ = writeln!(il, "  )\n)\n");
    }
}

fn emit_thermal_paste_windows_skill(
    il: &mut String,
    pad: &PadIr,
    windows: &[Vec<[f64; 2]>],
) {
    let pm_layer = match pad.layer {
        PadLayer::Bottom => "PACKAGE GEOMETRY/PASTEMASK_BOTTOM",
        _ => "PACKAGE GEOMETRY/PASTEMASK_TOP",
    };

    for poly in windows {
        let Some(first) = poly.first() else {
            continue;
        };
        if poly.len() < 3 {
            continue;
        }
        let _ = writeln!(
            il,
            "    path = axlPathStart(list({:.4}:{:.4}))",
            first[0], first[1]
        );
        for pt in poly.iter().skip(1) {
            let _ = writeln!(il, "    axlPathLine(path 0.0 {:.4}:{:.4})", pt[0], pt[1]);
        }
        let _ = writeln!(
            il,
            "    axlPathLine(path 0.0 {:.4}:{:.4})",
            first[0], first[1]
        );
        let _ = writeln!(il, "    errset(axlDBCreateShape(path t \"{pm_layer}\"))");
    }
}

fn clean_closed_polygon(points: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let mut cleaned: Vec<[f64; 2]> = Vec::with_capacity(points.len());
    for &pt in points {
        if !pt[0].is_finite() || !pt[1].is_finite() {
            continue;
        }
        if let Some(&prev) = cleaned.last() {
            if (pt[0] - prev[0]).hypot(pt[1] - prev[1]) < 1e-4 {
                continue;
            }
        }
        cleaned.push(pt);
    }
    while cleaned.len() > 1 {
        let first = cleaned[0];
        let last = *cleaned.last().unwrap();
        if (first[0] - last[0]).hypot(first[1] - last[1]) < 1e-4 {
            cleaned.pop();
        } else {
            break;
        }
    }
    fixer::ensure_ccw(cleaned)
}

fn allegro_line_layer(layer: &FootprintLayer) -> Option<&'static str> {
    match layer {
        FootprintLayer::SilkTop => Some("PACKAGE GEOMETRY/SILKSCREEN_TOP"),
        FootprintLayer::AssemblyTop => Some("PACKAGE GEOMETRY/ASSEMBLY_TOP"),
        FootprintLayer::BoardOutline => Some("PACKAGE GEOMETRY/ASSEMBLY_TOP"),
        FootprintLayer::PlaceBoundTop | FootprintLayer::Other => None,
    }
}

fn parse_receipt(path: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let Ok(text) = crate::util::read_allegro_text_file(path) else {
        return map;
    };
    for line in text.lines() {
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

fn to_skill_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn render_manual_bat(
    cadence_root: Option<&Path>,
    allegro_exe: &Path,
    pcb_out_dir: &Path,
    scr_path: &Path,
) -> String {
    let mut lines = vec![
        "@echo off".to_string(),
        "setlocal".to_string(),
        "chcp 65001 >nul".to_string(),
    ];
    if let Some(root) = cadence_root {
        lines.extend(crate::system::build_cadence_env_bat_lines(root));
    }
    lines.push(format!("cd /d \"{}\"", pcb_out_dir.display()));
    lines.push(format!(
        "\"{}\" -s \"{}\"",
        allegro_exe.display(),
        scr_path.display()
    ));
    lines.push("endlocal".to_string());
    lines.join("\r\n") + "\r\n"
}

fn compact_diagnostic_snippet(raw: &str, max_chars: usize) -> String {
    let collapsed = raw
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    if collapsed.chars().count() <= max_chars {
        collapsed
    } else {
        let mut s: String = collapsed.chars().take(max_chars).collect();
        s.push_str("...");
        s
    }
}

fn extract_journal_errors(jrl_path: &Path) -> String {
    let Ok(text) = crate::util::read_allegro_text_file(jrl_path) else {
        return String::new();
    };
    let errs: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| l.starts_with("E-") || l.starts_with("E (") || l.starts_with("ERROR("))
        .collect();
    if errs.is_empty() {
        return String::new();
    }
    let tail_start = errs.len().saturating_sub(2);
    compact_diagnostic_snippet(&errs[tail_start..].join("\n"), 240)
}

#[cfg(test)]
fn format_allegro_failure_note(
    exit_code: Option<i32>,
    stderr: &str,
    encrypted_env_mode: bool,
) -> String {
    format_allegro_failure_note_detailed(exit_code, "", stderr, "", &[], encrypted_env_mode)
}

fn format_allegro_failure_note_detailed(
    exit_code: Option<i32>,
    stdout: &str,
    stderr: &str,
    jrl_errors: &str,
    tried: &[String],
    encrypted_env_mode: bool,
) -> String {
    let stderr_compact = compact_diagnostic_snippet(stderr, 240);
    let stdout_compact = compact_diagnostic_snippet(stdout, 240);
    let mut base = format!("Allegro exit={exit_code:?}");
    if !stdout_compact.is_empty() {
        let _ = write!(base, " stdout={stdout_compact}");
    }
    let _ = write!(base, " stderr={stderr_compact}");
    if !jrl_errors.is_empty() {
        let _ = write!(base, " jrl={jrl_errors}");
    }
    if exit_code == Some(2) && !tried.is_empty() {
        let _ = write!(base, " tried=[{}]", tried.join(", "));
    }
    match exit_code {
        Some(2) if !stderr_compact.to_ascii_lowercase().contains("copyright") => {
            format!(
                "{base}（提示：exit=2 通常表示未能检出当前 Cadence 版本可用的 Allegro 产品 License；多版本共存时请确认当前版本的 License 已配置且可正常手动打开 Allegro PCB Editor）"
            )
        }
        // 0xC0000005 (STATUS_ACCESS_VIOLATION)
        Some(-1073741819) => {
            if encrypted_env_mode {
                format!(
                    "{base}（提示：加密环境窗口模式仍异常退出 0xC0000005，可尝试双击保留的 run_allegro_build.bat 手动编译）"
                )
            } else {
                format!(
                    "{base}（提示：0xC0000005 常见于电脑透明加密软件拦截无头模式，请勾选「加密环境兼容模式」后重试）"
                )
            }
        }
        // 0xC000007B (STATUS_INVALID_IMAGE_FORMAT)
        Some(-1073741701) => {
            format!(
                "{base}（提示：0xC000007B 通常为多版本 Cadence 的 32/64 位 DLL 冲突，请切换至目标 Cadence 版本后重试）"
            )
        }
        _ => base,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProductSelector {
    Product(String),
    LegacyFlag(&'static str),
    Default,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AllegroLaunchSpec {
    safe: bool,
    selector: ProductSelector,
}

impl AllegroLaunchSpec {
    fn apply_args(&self, cmd: &mut Command) {
        if self.safe {
            cmd.arg("-safe");
        }
        match &self.selector {
            ProductSelector::Product(prod) => {
                cmd.arg("-product").arg(prod);
            }
            ProductSelector::LegacyFlag(flag) => {
                cmd.arg(flag);
            }
            ProductSelector::Default => {}
        }
    }

    fn label(&self) -> String {
        let core = match &self.selector {
            ProductSelector::Product(prod) => prod.clone(),
            ProductSelector::LegacyFlag(flag) => (*flag).to_string(),
            ProductSelector::Default => "default".to_string(),
        };
        if self.safe {
            core
        } else {
            format!("{core}(no-safe)")
        }
    }
}

const PREFERRED_LEGACY_16X: &[&str] = &[
    "Allegro_performance",
    "Allegro_PCB_Design_GXL",
    "PCB_design_expert",
    "PCB_design_studio",
    "Allegro_PCB_Design_XL",
    "Allegro_PCB_Design_L",
    "OrCAD_PCB_Designer",
    "orcad_pcb_expert_suite",
    "OrCAD_PCB_Designer_PSpice",
    "OrCAD_PCB_Editor_Basics",
    "OrCAD_PCB_Designer_Basics",
    "orcad_ee_expert_suite",
    "PCB_librarian_expert",
];

const PREFERRED_MODERN: &[&str] = &[
    "Allegro_Venture_PCB_Designer",
    "Allegro_Enterprise_PCB_Designe",
    "Allegro_performance",
    "OrCAD_PCB_Designer",
    "orcad_pcb_expert_suite",
    "OrCAD_PCB_Designer_PSpice",
    "OrCAD_PCB_Editor_Basics",
    "PCB_design_expert",
    "PCB_design_studio",
    "Allegro_PCB_Design_GXL",
    "OrCAD_PCB_Designer_Basics",
    "orcad_ee_expert_suite",
    "PCB_librarian_expert",
];

const FALLBACK_PROBES_LEGACY_16X: &[&str] = &[
    "Allegro_performance",
    "Allegro_PCB_Design_GXL",
    "PCB_design_expert",
    "PCB_design_studio",
    "OrCAD_PCB_Designer",
    "OrCAD_PCB_Editor_Basics",
];

const FALLBACK_PROBES_MODERN: &[&str] = &[
    "Allegro_Venture_PCB_Designer",
    "Allegro_Enterprise_PCB_Designe",
    "Allegro_performance",
    "OrCAD_PCB_Designer",
    "OrCAD_PCB_Editor_Basics",
];

const LEGACY_TIER_FLAGS: &[&str] = &["-designer", "-expert", "-gxl", "-pcb"];

fn is_legacy_16x_version(target_version: Option<(u32, u32)>) -> bool {
    target_version.map(|v| v < (17, 2)).unwrap_or(false)
}

fn is_modern_only_product(name: &str) -> bool {
    name.eq_ignore_ascii_case("Allegro_Venture_PCB_Designer")
        || name.eq_ignore_ascii_case("Allegro_Enterprise_PCB_Designe")
}

fn parse_major_minor_in_str(text: &str) -> Option<(u32, u32)> {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let maj_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i < bytes.len()
                && bytes[i] == b'.'
                && i + 1 < bytes.len()
                && bytes[i + 1].is_ascii_digit()
            {
                let min_start = i + 1;
                let mut j = min_start;
                while j < bytes.len() && bytes[j].is_ascii_digit() {
                    j += 1;
                }
                if let (Ok(maj), Ok(min)) = (
                    text[maj_start..i].parse::<u32>(),
                    text[min_start..j].parse::<u32>(),
                ) {
                    if (10..=99).contains(&maj) {
                        return Some((maj, min));
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    None
}

fn detect_target_cadence_version(
    cadence_root: Option<&Path>,
    allegro_exe: &Path,
) -> Option<(u32, u32)> {
    if let Some(root) = cadence_root {
        let ver_str = crate::system::cadence_version_from_path(&root.to_string_lossy());
        if let Some(v) = parse_major_minor_in_str(&ver_str) {
            return Some(v);
        }
    }
    let ver_str = crate::system::cadence_version_from_path(&allegro_exe.to_string_lossy());
    parse_major_minor_in_str(&ver_str)
}

fn should_retry_allegro_license(output: &std::process::Output) -> bool {
    if output.status.code() != Some(2) {
        return false;
    }
    let stderr_l = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
    // Once Allegro prints its copyright banner, license checkout has already succeeded.
    if stderr_l.contains("copyright") {
        return false;
    }
    let stdout_l = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
    for fatal in [
        "cannot connect to license server",
        "license server machine is down",
        "license file does not exist",
    ] {
        if stdout_l.contains(fatal) || stderr_l.contains(fatal) {
            return false;
        }
    }
    true
}

static LAST_GOOD_LAUNCH_SPECS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, AllegroLaunchSpec>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashMap::new()));

fn promote_cached_launch_spec(key: &str, plan: &mut Vec<AllegroLaunchSpec>) {
    if let Ok(map) = LAST_GOOD_LAUNCH_SPECS.lock() {
        if let Some(cached) = map.get(key) {
            plan.insert(0, cached.clone());
        }
    }
}

fn remember_cached_launch_spec(key: &str, spec: AllegroLaunchSpec) {
    if let Ok(mut map) = LAST_GOOD_LAUNCH_SPECS.lock() {
        map.insert(key.to_string(), spec);
    }
}

fn execute_allegro_plan<F>(
    plan: &[AllegroLaunchSpec],
    tried_labels: &mut Vec<String>,
    mut runner: F,
) -> CommandResult<std::process::Output>
where
    F: FnMut(&AllegroLaunchSpec) -> CommandResult<std::process::Output>,
{
    let default_spec = AllegroLaunchSpec {
        safe: false,
        selector: ProductSelector::Default,
    };
    let specs = if plan.is_empty() {
        std::slice::from_ref(&default_spec)
    } else {
        plan
    };
    let mut last_out: Option<std::process::Output> = None;
    let mut safe_rejected = false;
    for spec in specs {
        let mut effective = spec.clone();
        if safe_rejected && effective.safe {
            effective.safe = false;
        }
        let label = effective.label();
        if tried_labels.iter().any(|t| t.eq_ignore_ascii_case(&label)) {
            continue;
        }
        tried_labels.push(label);
        let out = runner(&effective)?;
        if !should_retry_allegro_license(&out) {
            return Ok(out);
        }
        if effective.safe {
            let combined = format!(
                "{} {}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
            .to_ascii_lowercase();
            if combined.contains("-safe")
                && (combined.contains("unknown")
                    || combined.contains("invalid")
                    || combined.contains("illegal")
                    || combined.contains("unrecognized"))
            {
                safe_rejected = true;
                let retry_no_safe = AllegroLaunchSpec {
                    safe: false,
                    selector: effective.selector.clone(),
                };
                tried_labels.push(retry_no_safe.label());
                let retry_out = runner(&retry_no_safe)?;
                if !should_retry_allegro_license(&retry_out) {
                    return Ok(retry_out);
                }
                last_out = Some(retry_out);
                continue;
            }
        }
        last_out = Some(out);
    }
    Ok(last_out.expect("allegro launch plan always contains at least one spec"))
}

fn candidate_pcbenv_dirs(cadence_root: Option<&Path>) -> Vec<PathBuf> {
    let mut candidate_homes: Vec<PathBuf> = Vec::new();
    for env_key in ["HOME", "CDSHOME"] {
        if let Some(h) = std::env::var_os(env_key) {
            if !h.is_empty() {
                candidate_homes.push(PathBuf::from(h));
            }
        }
    }
    if let Some(root) = cadence_root {
        if let Some(parent) = root.parent() {
            candidate_homes.push(parent.join("SPB_Data"));
        }
        // SPB 16.6 Windows installer defaults HOME to `<drive>:\SPB_Data` (e.g. `C:\SPB_Data`).
        if let Some(drive_root) = root.ancestors().last() {
            candidate_homes.push(drive_root.join("SPB_Data"));
        }
    }
    if let Some(up) = std::env::var_os("USERPROFILE") {
        if !up.is_empty() {
            candidate_homes.push(PathBuf::from(up));
        }
    }
    if let (Some(hd), Some(hp)) = (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH")) {
        let mut p = PathBuf::from(hd);
        p.push(hp);
        candidate_homes.push(p);
    }

    let mut dirs = Vec::new();
    let mut seen = BTreeSet::new();
    for home in candidate_homes {
        let src_pcbenv = home.join("pcbenv");
        let key = src_pcbenv.to_string_lossy().to_lowercase();
        if src_pcbenv.is_dir() && seen.insert(key) {
            dirs.push(src_pcbenv);
        }
    }
    dirs
}

#[derive(Debug, Default)]
struct ParsedAllegroIni {
    version: Option<(u32, u32)>,
    base_license: Option<String>,
}

fn parse_allegro_ini(ini_text: &str) -> ParsedAllegroIni {
    let mut out = ParsedAllegroIni::default();
    let mut in_allegro_section = true;
    for line in ini_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with(';') || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let section = trimmed[1..trimmed.len() - 1].trim();
            in_allegro_section = section.eq_ignore_ascii_case("allegro");
            continue;
        }
        if !in_allegro_section {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("version") && out.version.is_none() {
                out.version = parse_major_minor_in_str(val);
            } else if key.eq_ignore_ascii_case("base_license")
                && out.base_license.is_none()
                && is_valid_allegro_product_name(val)
            {
                out.base_license = Some(val.to_string());
            }
        }
    }
    out
}

fn push_unique_product(target: &mut Vec<String>, seen: &mut BTreeSet<String>, prod: &str) {
    let key = prod.to_ascii_lowercase();
    if !key.is_empty() && seen.insert(key) {
        target.push(prod.to_string());
    }
}

struct DiscoveredLicenseHints {
    matching_ini_path: Option<PathBuf>,
    matching_cache_files: Vec<(String, PathBuf)>,
    ordered_products: Vec<String>,
    version_denied: BTreeSet<String>,
}

fn discover_license_hints(
    pcbenv_dirs: &[PathBuf],
    target_version: Option<(u32, u32)>,
) -> DiscoveredLicenseHints {
    let legacy_16x = is_legacy_16x_version(target_version);
    let mut matching_ini_path: Option<PathBuf> = None;
    let mut ordered_products: Vec<String> = Vec::new();
    let mut seen_products: BTreeSet<String> = BTreeSet::new();
    let mut version_denied: BTreeSet<String> = BTreeSet::new();

    struct CacheEntry {
        version_matches: bool,
        version_untagged: bool,
        is_allegro: bool,
        name: String,
        path: PathBuf,
    }
    let mut caches: Vec<CacheEntry> = Vec::new();

    for src_pcbenv in pcbenv_dirs {
        let ini_src = src_pcbenv.join("allegro.ini");
        if ini_src.is_file() {
            if let Ok(text) = fs::read_to_string(&ini_src) {
                let parsed = parse_allegro_ini(&text);
                let version_compatible = match (target_version, parsed.version) {
                    (Some(t), Some(iv)) => t == iv,
                    _ => true,
                };
                let prod_compatible = parsed
                    .base_license
                    .as_deref()
                    .map(|p| !(legacy_16x && parsed.version.is_none() && is_modern_only_product(p)))
                    .unwrap_or(true);
                if version_compatible && prod_compatible {
                    if matching_ini_path.is_none() {
                        matching_ini_path = Some(ini_src.clone());
                    }
                    if let Some(prod) = parsed.base_license {
                        push_unique_product(&mut ordered_products, &mut seen_products, &prod);
                    }
                }
            }
        }
        if let Ok(entries) = fs::read_dir(src_pcbenv) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let lower = name.to_ascii_lowercase();
                if lower.starts_with("license_cache") && lower.ends_with(".txt") {
                    let cache_ver = parse_major_minor_in_str(&lower);
                    let version_matches = target_version.is_some() && cache_ver == target_version;
                    let version_untagged = cache_ver.is_none();
                    let is_allegro = lower.starts_with("license_cache_allegro");
                    caches.push(CacheEntry {
                        version_matches,
                        version_untagged,
                        is_allegro,
                        name,
                        path,
                    });
                }
            }
        }
    }

    caches.sort_by(|a, b| {
        b.version_matches
            .cmp(&a.version_matches)
            .then_with(|| b.is_allegro.cmp(&a.is_allegro))
            .then_with(|| b.version_untagged.cmp(&a.version_untagged))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    let mut matching_cache_files: Vec<(String, PathBuf)> = Vec::new();
    let mut seen_cache_names: BTreeSet<String> = BTreeSet::new();
    for cache in caches {
        let copy_to_isolated =
            target_version.is_none() || cache.version_matches || cache.version_untagged;
        if copy_to_isolated && seen_cache_names.insert(cache.name.to_ascii_lowercase()) {
            matching_cache_files.push((cache.name.clone(), cache.path.clone()));
        }
        let Ok(text) = fs::read_to_string(&cache.path) else {
            continue;
        };
        let (yes_products, no_products) = parse_license_cache_entries(&text, legacy_16x);
        if cache.version_matches && cache.is_allegro {
            for denied in no_products {
                version_denied.insert(denied.to_ascii_lowercase());
            }
        }
        for prod in yes_products {
            if !cache.version_matches
                && (version_denied.contains(&prod.to_ascii_lowercase())
                    || (legacy_16x && is_modern_only_product(&prod)))
            {
                continue;
            }
            push_unique_product(&mut ordered_products, &mut seen_products, &prod);
        }
    }

    DiscoveredLicenseHints {
        matching_ini_path,
        matching_cache_files,
        ordered_products,
        version_denied,
    }
}

fn build_visible_launch_plan(
    pcbenv_dirs: &[PathBuf],
    target_version: Option<(u32, u32)>,
) -> Vec<AllegroLaunchSpec> {
    let hints = discover_license_hints(pcbenv_dirs, target_version);
    let mut plan: Vec<AllegroLaunchSpec> = hints
        .ordered_products
        .into_iter()
        .map(|prod| AllegroLaunchSpec {
            safe: false,
            selector: ProductSelector::Product(prod),
        })
        .collect();
    plan.push(AllegroLaunchSpec {
        safe: false,
        selector: ProductSelector::Default,
    });
    plan
}

/// Seeds an isolated `pcbenv` directory with version-compatible copies of the user's
/// `allegro.ini` and `license_cache*.txt`, then returns an ordered headless launch plan
/// so multi-version installs (e.g. SPB 16.6 alongside SPB 17.2+) never abort on a foreign
/// version's `base_license` or a missing `-product` in `-nographic` mode.
fn seed_isolated_pcbenv_and_plan(
    isolated_pcbenv: &Path,
    pcbenv_dirs: &[PathBuf],
    target_version: Option<(u32, u32)>,
) -> Vec<AllegroLaunchSpec> {
    let legacy_16x = is_legacy_16x_version(target_version);
    let hints = discover_license_hints(pcbenv_dirs, target_version);

    if let Some(ini_src) = &hints.matching_ini_path {
        let _ = fs::copy(ini_src, isolated_pcbenv.join("allegro.ini"));
    }
    for (name, path) in &hints.matching_cache_files {
        let _ = fs::copy(path, isolated_pcbenv.join(name));
    }

    let mut plan: Vec<AllegroLaunchSpec> = Vec::new();
    let mut seen_products: BTreeSet<String> = BTreeSet::new();
    let first_product = hints.ordered_products.first().cloned();

    for prod in hints.ordered_products {
        if seen_products.insert(prod.to_ascii_lowercase()) {
            plan.push(AllegroLaunchSpec {
                safe: true,
                selector: ProductSelector::Product(prod),
            });
        }
    }

    let fallback_probes = if legacy_16x {
        FALLBACK_PROBES_LEGACY_16X
    } else {
        FALLBACK_PROBES_MODERN
    };
    for &prod in fallback_probes {
        let key = prod.to_ascii_lowercase();
        if !hints.version_denied.contains(&key) && seen_products.insert(key) {
            plan.push(AllegroLaunchSpec {
                safe: true,
                selector: ProductSelector::Product(prod.to_string()),
            });
        }
    }

    for &flag in LEGACY_TIER_FLAGS {
        plan.push(AllegroLaunchSpec {
            safe: true,
            selector: ProductSelector::LegacyFlag(flag),
        });
    }

    if let Some(prod) = first_product {
        plan.push(AllegroLaunchSpec {
            safe: false,
            selector: ProductSelector::Product(prod),
        });
    }
    plan.push(AllegroLaunchSpec {
        safe: false,
        selector: ProductSelector::Default,
    });
    plan
}

fn is_valid_allegro_product_name(val: &str) -> bool {
    let bytes = val.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_alphabetic()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

fn parse_license_cache_entries(cache_text: &str, legacy_16x: bool) -> (Vec<String>, Vec<String>) {
    let preferred = if legacy_16x {
        PREFERRED_LEGACY_16X
    } else {
        PREFERRED_MODERN
    };
    let mut available: Vec<String> = Vec::new();
    let mut denied: Vec<String> = Vec::new();
    for line in cache_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        if let (Some(prod), Some(flag)) = (parts.next(), parts.next()) {
            if flag.eq_ignore_ascii_case("YES") {
                available.push(prod.to_string());
            } else if flag.eq_ignore_ascii_case("NO") {
                denied.push(prod.to_string());
            }
        }
    }
    let mut ordered_yes = Vec::new();
    for pref in preferred {
        if let Some(found) = available.iter().find(|p| p.eq_ignore_ascii_case(pref)) {
            ordered_yes.push(found.clone());
        }
    }
    (ordered_yes, denied)
}

static ALLEGRO_UI_GUARD_LOCK: std::sync::LazyLock<std::sync::Mutex<()>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(()));

const UI_GUARD_REG_ROOT: &str = "Software\\Cadence Design Systems";
const UI_GUARD_MAX_DEPTH: usize = 8;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct SavedRegValue {
    name: String,
    vtype: u32,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct SavedRegKey {
    path: String,
    values: Vec<SavedRegValue>,
    subkeys: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct SavedUiFile {
    path: String,
    bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
struct PersistedAllegroUiSnapshot {
    root_existed: bool,
    root_path: String,
    keys: Vec<SavedRegKey>,
    files: Vec<SavedUiFile>,
}

fn pending_ui_guard_path() -> PathBuf {
    std::env::temp_dir().join("boomflow_allegro_ui_guard_pending.json")
}

#[cfg(windows)]
fn reg_type_to_u32(rt: &winreg::enums::RegType) -> u32 {
    use winreg::enums::RegType::*;
    match rt {
        REG_NONE => 0,
        REG_SZ => 1,
        REG_EXPAND_SZ => 2,
        REG_BINARY => 3,
        REG_DWORD => 4,
        REG_DWORD_BIG_ENDIAN => 5,
        REG_LINK => 6,
        REG_MULTI_SZ => 7,
        REG_RESOURCE_LIST => 8,
        REG_FULL_RESOURCE_DESCRIPTOR => 9,
        REG_RESOURCE_REQUIREMENTS_LIST => 10,
        REG_QWORD => 11,
    }
}

#[cfg(windows)]
fn u32_to_reg_type(code: u32) -> winreg::enums::RegType {
    use winreg::enums::RegType::*;
    match code {
        0 => REG_NONE,
        1 => REG_SZ,
        2 => REG_EXPAND_SZ,
        3 => REG_BINARY,
        4 => REG_DWORD,
        5 => REG_DWORD_BIG_ENDIAN,
        6 => REG_LINK,
        7 => REG_MULTI_SZ,
        8 => REG_RESOURCE_LIST,
        9 => REG_FULL_RESOURCE_DESCRIPTOR,
        10 => REG_RESOURCE_REQUIREMENTS_LIST,
        11 => REG_QWORD,
        _ => REG_BINARY,
    }
}

#[cfg(windows)]
fn should_skip_ui_guard_subkey(sub_name: &str) -> bool {
    sub_name.eq_ignore_ascii_case("Cadence Switch Release")
        || sub_name.eq_ignore_ascii_case("File Associations")
}

#[cfg(windows)]
fn capture_ui_snapshot_for_root(
    root_path: &str,
    pcbenv_dirs: &[PathBuf],
) -> PersistedAllegroUiSnapshot {
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_READ},
        RegKey,
    };

    fn collect_recursive(hkcu: &RegKey, path: &str, depth: usize, out: &mut Vec<SavedRegKey>) {
        if depth > UI_GUARD_MAX_DEPTH {
            return;
        }
        let Ok(key) = hkcu.open_subkey_with_flags(path, KEY_READ) else {
            return;
        };
        let values: Vec<SavedRegValue> = key
            .enum_values()
            .flatten()
            .map(|(name, rv)| SavedRegValue {
                name,
                vtype: reg_type_to_u32(&rv.vtype),
                bytes: rv.bytes,
            })
            .collect();
        let mut subkeys = Vec::new();
        for sub_name in key.enum_keys().flatten() {
            if should_skip_ui_guard_subkey(&sub_name) {
                continue;
            }
            subkeys.push(sub_name);
        }
        let children_to_walk = subkeys.clone();
        out.push(SavedRegKey {
            path: path.to_string(),
            values,
            subkeys,
        });
        for sub_name in children_to_walk {
            let child = format!("{path}\\{sub_name}");
            collect_recursive(hkcu, &child, depth + 1, out);
        }
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let root_existed = hkcu.open_subkey_with_flags(root_path, KEY_READ).is_ok();
    let mut keys = Vec::new();
    if root_existed {
        collect_recursive(&hkcu, root_path, 0, &mut keys);
    }

    let mut files = Vec::new();
    let mut seen = BTreeSet::new();
    for dir in pcbenv_dirs {
        for fname in ["allegro.ini", "allegro.geo"] {
            let p = dir.join(fname);
            let norm = crate::system::normalize_windows_path(p.to_string_lossy());
            if seen.insert(norm.to_ascii_lowercase()) && p.is_file() {
                files.push(SavedUiFile {
                    path: norm,
                    bytes: fs::read(&p).ok(),
                });
            }
        }
    }

    PersistedAllegroUiSnapshot {
        root_existed,
        root_path: root_path.to_string(),
        keys,
        files,
    }
}

#[cfg(windows)]
fn restore_ui_snapshot(snap: &PersistedAllegroUiSnapshot) {
    use winreg::{
        enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, KEY_WRITE},
        RegKey, RegValue,
    };

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if !snap.root_existed {
        let _ = hkcu.delete_subkey_all(&snap.root_path);
    } else {
        for saved in &snap.keys {
            let Ok((sub_key, _)) = hkcu.create_subkey_with_flags(&saved.path, KEY_READ | KEY_WRITE)
            else {
                continue;
            };
            let orig_val_names: BTreeSet<String> = saved
                .values
                .iter()
                .map(|v| v.name.to_ascii_lowercase())
                .collect();
            let cur_val_names: Vec<String> = sub_key
                .enum_values()
                .flatten()
                .map(|(n, _)| n)
                .collect();
            for cur_name in cur_val_names {
                if !orig_val_names.contains(&cur_name.to_ascii_lowercase()) {
                    let _ = sub_key.delete_value(&cur_name);
                }
            }
            for orig in &saved.values {
                let target_type = u32_to_reg_type(orig.vtype);
                let unchanged = sub_key
                    .get_raw_value(&orig.name)
                    .map(|cur| cur.vtype == target_type && cur.bytes == orig.bytes)
                    .unwrap_or(false);
                if !unchanged {
                    let rv = RegValue {
                        bytes: orig.bytes.clone(),
                        vtype: target_type,
                    };
                    if let Ok(wk) = hkcu.open_subkey_with_flags(&saved.path, KEY_SET_VALUE) {
                        let _ = wk.set_raw_value(&orig.name, &rv);
                    }
                }
            }

            let orig_subs: BTreeSet<String> = saved
                .subkeys
                .iter()
                .map(|s| s.to_ascii_lowercase())
                .collect();
            let cur_subs: Vec<String> = sub_key.enum_keys().flatten().collect();
            for cur_sub in cur_subs {
                if !should_skip_ui_guard_subkey(&cur_sub)
                    && !orig_subs.contains(&cur_sub.to_ascii_lowercase())
                {
                    let _ = sub_key.delete_subkey_all(&cur_sub);
                }
            }
        }
    }

    for f in &snap.files {
        let p = Path::new(&f.path);
        if let Some(orig_bytes) = &f.bytes {
            let unchanged = fs::read(p).map(|cur| cur == *orig_bytes).unwrap_or(false);
            if !unchanged {
                let _ = fs::write(p, orig_bytes);
            }
        }
    }
}

fn recover_pending_ui_state_locked() {
    let pending = pending_ui_guard_path();
    if !pending.is_file() {
        return;
    }
    if let Ok(raw) = fs::read_to_string(&pending) {
        if let Ok(snap) = serde_json::from_str::<PersistedAllegroUiSnapshot>(&raw) {
            #[cfg(windows)]
            restore_ui_snapshot(&snap);
            #[cfg(not(windows))]
            let _ = snap;
        }
    }
    let _ = fs::remove_file(&pending);
}

/// Restores any pending Cadence Allegro UI snapshot left behind if BoomFlow exited abruptly
/// while a headless Allegro batch process was running.
pub(crate) fn recover_pending_allegro_ui_state() {
    let _lock = ALLEGRO_UI_GUARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    recover_pending_ui_state_locked();
}

/// Waits until no guarded headless Allegro batch process holds the registry UI snapshot,
/// ensuring interactive Allegro launches never read transient `-nographic` dock state.
pub(crate) fn wait_for_allegro_ui_guard() {
    let _lock = ALLEGRO_UI_GUARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    recover_pending_ui_state_locked();
}

/// Process-wide, crash-safe RAII guard that snapshots Cadence Allegro/Symbol Qt dock/window
/// registry state (including child-key lists so newly created keys/values are also removed)
/// plus `pcbenv/allegro.ini` and `allegro.geo`, persists a pending recovery file before launch,
/// and restores everything cleanly before releasing the global guard lock.
struct AllegroUiStateGuard {
    #[cfg(windows)]
    snapshot: PersistedAllegroUiSnapshot,
    _lock: std::sync::MutexGuard<'static, ()>,
}

impl AllegroUiStateGuard {
    fn from_lock(lock: std::sync::MutexGuard<'static, ()>, pcbenv_dirs: &[PathBuf]) -> Self {
        // If an earlier run crashed before Drop executed, heal the registry BEFORE snapshotting
        // so we never treat transient `-nographic` dock state as the baseline.
        recover_pending_ui_state_locked();
        #[cfg(windows)]
        {
            let snapshot = capture_ui_snapshot_for_root(UI_GUARD_REG_ROOT, pcbenv_dirs);
            let pending = pending_ui_guard_path();
            let tmp = pending.with_extension("json.tmp");
            if let Ok(json) = serde_json::to_string(&snapshot) {
                if fs::write(&tmp, json).is_ok() {
                    let _ = fs::rename(&tmp, &pending);
                }
            }
            Self {
                snapshot,
                _lock: lock,
            }
        }
        #[cfg(not(windows))]
        {
            let _ = pcbenv_dirs;
            Self { _lock: lock }
        }
    }

    fn capture(pcbenv_dirs: &[PathBuf]) -> Self {
        let lock = ALLEGRO_UI_GUARD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        Self::from_lock(lock, pcbenv_dirs)
    }

    fn try_capture(pcbenv_dirs: &[PathBuf]) -> Option<Self> {
        let lock = ALLEGRO_UI_GUARD_LOCK.try_lock().ok()?;
        Some(Self::from_lock(lock, pcbenv_dirs))
    }
}

impl Drop for AllegroUiStateGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        restore_ui_snapshot(&self.snapshot);
        let _ = fs::remove_file(pending_ui_guard_path());
    }
}

/// Tiny loopback stdio<->TCP relay invoked via `boomflow.exe --bfh-worker-relay <addr> <token>`.
/// Lets a persistent headless Allegro SKILL worker wait synchronously with `ipcReadProcess`
/// (sub-millisecond wakeup, 0% idle CPU) without external binaries or console windows.
pub fn run_worker_relay(addr: &str, token: &str) {
    use std::{
        io::{BufRead, BufReader, Write},
        net::{Shutdown, SocketAddr, TcpStream},
    };

    let Ok(sock_addr) = addr.parse::<SocketAddr>() else {
        return;
    };
    let Ok(stream) = TcpStream::connect_timeout(&sock_addr, std::time::Duration::from_secs(10))
    else {
        return;
    };
    let _ = stream.set_nodelay(true);
    let Ok(mut writer) = stream.try_clone() else {
        return;
    };
    if writeln!(writer, "AUTH {token}").is_err() || writer.flush().is_err() {
        return;
    }

    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut locked = stdin.lock();
        let mut line = String::new();
        loop {
            line.clear();
            match locked.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if writer.write_all(line.as_bytes()).is_err() || writer.flush().is_err() {
                        break;
                    }
                }
            }
        }
        let _ = writer.shutdown(Shutdown::Both);
        std::process::exit(0);
    });

    let mut reader = BufReader::new(stream);
    let stdout = std::io::stdout();
    let mut out_lock = stdout.lock();
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                if out_lock.write_all(line.as_bytes()).is_err() || out_lock.flush().is_err() {
                    break;
                }
            }
        }
    }
    std::process::exit(0);
}

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;

    type Handle = *mut c_void;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    pub(super) struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    extern "system" {
        fn CreateJobObjectW(security_attributes: *mut c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            info_class: u32,
            info: *const c_void,
            info_len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    pub(super) struct KillOnCloseJob(Handle);

    // Win32 job object handles are kernel objects safe to move across threads when guarded by a mutex.
    unsafe impl Send for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub(super) fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self(handle))
            }
        }

        pub(super) fn assign(&self, child: &std::process::Child) {
            unsafe {
                let _ = AssignProcessToJobObject(self.0, child.as_raw_handle());
            }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            unsafe {
                if !self.0.is_null() {
                    CloseHandle(self.0);
                    self.0 = std::ptr::null_mut();
                }
            }
        }
    }
}

enum WarmWorkerTransport {
    Relay {
        writer: std::io::BufWriter<std::net::TcpStream>,
        reader: std::io::BufReader<std::net::TcpStream>,
    },
    Poll {
        req_file: PathBuf,
        quit_file: PathBuf,
        alive_file: PathBuf,
    },
}

/// Persistent background headless Allegro (`-nographic`) worker kept warm across footprint reads.
/// Wraps startup, each dispatched job, and shutdown in fresh `AllegroUiStateGuard` snapshots so
/// `HKCU\Software\Cadence Design Systems` stays clean while idle and preserves live GUI changes.
pub(crate) struct WarmAllegroWorker {
    allegro_exe_key: String,
    pcbenv_dirs: Vec<PathBuf>,
    work_dir: PathBuf,
    child: std::process::Child,
    _pid_guard: crate::system::InternalAllegroPidGuard,
    #[cfg(windows)]
    _job: Option<win_job::KillOnCloseJob>,
    transport: WarmWorkerTransport,
    next_job_id: u64,
}

fn render_warm_worker_boot_skill(
    common_lib_path: &Path,
    blank_brd_path: &Path,
    relay_cmd: Option<&str>,
    ready_poll_path: &Path,
    req_file_path: &Path,
    quit_file_path: &Path,
    alive_file_path: &Path,
    work_dir: &Path,
) -> String {
    let lib_lit = crate::bridge::to_skill_path_literal(&common_lib_path.to_string_lossy());
    let blank_lit = crate::bridge::to_skill_path_literal(&blank_brd_path.to_string_lossy());
    let relay_lit = crate::bridge::to_skill_literal(relay_cmd.unwrap_or(""));
    let ready_poll_lit = crate::bridge::to_skill_path_literal(&ready_poll_path.to_string_lossy());
    let req_lit = crate::bridge::to_skill_path_literal(&req_file_path.to_string_lossy());
    let quit_lit = crate::bridge::to_skill_path_literal(&quit_file_path.to_string_lossy());
    let alive_lit = crate::bridge::to_skill_path_literal(&alive_file_path.to_string_lossy());
    let work_lit = crate::bridge::to_skill_path_literal(&work_dir.to_string_lossy());

    format!(
        r#"; BoomFlow persistent headless Footprint Hub worker
load({lib_lit})

bfh_blankBrd = {blank_lit}
bfh_psmSinceReset = 0
bfh_lastPadKey = ""
bfh_lastPsmKey = ""

procedure(bfh_ensureLayoutBoard()
    let((dtype needReset)
        dtype = upperCase(or(axlDesignType(nil) ""))
        needReset = or(!equal(dtype "LAYOUT") bfh_psmSinceReset >= 200)
        when(needReset
            if(isFile(bfh_blankBrd) then
                or(
                    car(errset(axlOpenDesignForBatch(bfh_blankBrd "wfl") nil))
                    car(errset(axlOpenDesignForBatch(bfh_blankBrd "wf") nil))
                )
            else
                errset(axlKillDesign() nil)
            )
            unless(car(errset(axlDBChangeDesignUnits("millimeters" 3) nil))
                errset(axlDBChangeDesignUnits(list("millimeters" 3)) nil)
            )
            bfh_psmSinceReset = 0
        )
        equal(upperCase(or(axlDesignType(nil) "")) "LAYOUT")
    )
)

procedure(bfh_applyPaths(padKey padList psmKey psmList)
    when(!equal(bfh_lastPadKey padKey)
        axlSetVariable("padpath" padList)
        bfh_lastPadKey = padKey
    )
    when(!equal(bfh_lastPsmKey psmKey)
        axlSetVariable("psmpath" psmList)
        bfh_lastPsmKey = psmKey
    )
    t
)

procedure(bfh_workerWriteFlag(path text)
    let((p)
        p = outfile(path "w")
        when(p
            fprintf(p "%s\n" text)
            close(p)
        )
    )
)

procedure(bfh_workerStripCr(s)
    let((n)
        n = strlen(s)
        if(n > 0 && equal(substring(s n 1) "\r") then
            if(n > 1 then substring(s 1 n - 1) else "")
        else
            s
        )
    )
)

procedure(bfh_workerMain()
    let((relayCmd cid useRelay rxBuf running chunk nlIdx line parts cmd jobId ilPath donePath p)
        unless(car(errset(axlDBChangeDesignUnits("millimeters" 3) nil))
            errset(axlDBChangeDesignUnits(list("millimeters" 3)) nil)
        )
        errset(axlSaveDesign(?design bfh_blankBrd ?noMru t ?noConfirm t) nil)
        relayCmd = {relay_lit}
        cid = nil
        useRelay = nil
        when(!equal(relayCmd "")
            when(and(getd('ipcBeginProcess) getd('ipcIsAliveProcess) getd('ipcReadProcess) getd('ipcWriteProcess))
                let((r)
                    r = errset(ipcBeginProcess(relayCmd) nil)
                    when(listp(r)
                        cid = car(r)
                    )
                )
                when(cid
                    let((w)
                        w = errset(ipcWriteProcess(cid "READY\n") nil)
                        if(listp(w) && car(w) then
                            useRelay = t
                        else
                            when(getd('ipcKillProcess) errset(ipcKillProcess(cid) nil))
                            cid = nil
                        )
                    )
                )
            )
        )
        if(useRelay then
            rxBuf = ""
            running = t
            while(running
                chunk = errset(ipcReadProcess(cid 2) nil)
                chunk = when(listp(chunk) car(chunk))
                when(stringp(chunk)
                    rxBuf = strcat(rxBuf chunk)
                    while(and(running setq(nlIdx nindex(rxBuf "\n")))
                        line = if(nlIdx > 1 then substring(rxBuf 1 nlIdx - 1) else "")
                        rxBuf = if(nlIdx < strlen(rxBuf) then substring(rxBuf nlIdx + 1) else "")
                        line = bfh_workerStripCr(line)
                        parts = parseString(line "\t")
                        cmd = car(parts)
                        cond(
                            (equal(cmd "QUIT")
                                running = nil
                            )
                            (and(equal(cmd "JOB") cadr(parts) caddr(parts))
                                jobId = cadr(parts)
                                ilPath = caddr(parts)
                                errset(load(ilPath) t)
                                errset(ipcWriteProcess(cid sprintf(nil "DONE\t%s\n" jobId)) nil)
                            )
                        )
                    )
                )
                when(running
                    let((alive)
                        alive = errset(ipcIsAliveProcess(cid) nil)
                        unless(listp(alive) && car(alive)
                            running = nil
                        )
                    )
                )
            )
            when(getd('ipcKillProcess) errset(ipcKillProcess(cid) nil))
        else
            bfh_workerWriteFlag({ready_poll_lit} "READY")
            running = t
            while(running
                cond(
                    (or(isFile({quit_lit}) !isFile({alive_lit}))
                        running = nil
                    )
                    (isFile({req_lit})
                        line = nil
                        p = infile({req_lit})
                        when(p
                            gets(line p)
                            close(p)
                        )
                        errset(deleteFile({req_lit}) nil)
                        when(stringp(line)
                            line = rexReplace(line "[\r\n]+$" "" 0)
                            parts = parseString(line "\t")
                            when(and(car(parts) cadr(parts))
                                jobId = car(parts)
                                ilPath = cadr(parts)
                                errset(load(ilPath) t)
                                donePath = sprintf(nil "%s/done_%s.flag" {work_lit} jobId)
                                bfh_workerWriteFlag(donePath "OK")
                            )
                        )
                    )
                    (t
                        if(getd('axlSleep) then
                            axlSleep(1)
                        else
                            sleep(1)
                        )
                    )
                )
            )
        )
        t
    )
)

errset(bfh_workerMain() t)
"#
    )
}

impl WarmAllegroWorker {
    pub(crate) fn is_alive_for(&mut self, allegro_exe: &Path) -> bool {
        let key = allegro_exe.to_string_lossy().to_ascii_lowercase();
        self.allegro_exe_key == key && matches!(self.child.try_wait(), Ok(None))
    }

    pub(crate) fn start(
        allegro_exe: &Path,
        cadence_root: Option<&Path>,
        preload_skill_lib: &str,
        cancel: &dyn Fn() -> bool,
        startup_timeout: std::time::Duration,
    ) -> CommandResult<Self> {
        use std::{
            io::{BufRead, BufReader, BufWriter, ErrorKind},
            net::{Ipv4Addr, TcpListener},
            process::Stdio,
            time::{Duration, Instant},
        };

        let effective_cadence_root = cadence_root
            .map(Path::to_path_buf)
            .or_else(|| crate::system::infer_cadence_root_from_exe(allegro_exe));
        let target_version =
            detect_target_cadence_version(effective_cadence_root.as_deref(), allegro_exe);
        let pcbenv_dirs = candidate_pcbenv_dirs(effective_cadence_root.as_deref());

        let work_dir = crate::util::ascii_temp_dir()
            .join(format!("boomflow_bfh_worker_{}", uuid::Uuid::new_v4().simple()));
        let isolated_home = work_dir.join("isolated_home");
        let isolated_pcbenv = isolated_home.join("pcbenv");
        fs::create_dir_all(&isolated_pcbenv).map_err(|e| {
            CommandError::new(
                "WORKER_DIR_FAILED",
                "Failed to create warm Allegro worker directory.",
                e.to_string(),
            )
        })?;

        let common_lib_path = work_dir.join("common_lib.il");
        let blank_brd_path = work_dir.join("blank.brd");
        let boot_il_path = work_dir.join("worker_boot.il");
        let scr_path = work_dir.join("worker.scr");
        let jrl_path = work_dir.join("worker.jrl");
        let ready_poll_path = work_dir.join("ready_poll.flag");
        let req_file_path = work_dir.join("next_job.txt");
        let quit_file_path = work_dir.join("quit.flag");
        let alive_file_path = work_dir.join("alive.flag");
        let stdout_log_path = work_dir.join("stdout.log");
        let stderr_log_path = work_dir.join("stderr.log");

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok();
        let token = uuid::Uuid::new_v4().simple().to_string();
        let relay_cmd = listener.as_ref().and_then(|l| {
            let _ = l.set_nonblocking(true);
            let addr = l.local_addr().ok()?;
            let exe = std::env::current_exe().ok()?;
            let exe_slash = exe.to_string_lossy().replace('\\', "/");
            Some(format!("\"{exe_slash}\" --bfh-worker-relay {addr} {token}"))
        });

        let boot_skill = render_warm_worker_boot_skill(
            &common_lib_path,
            &blank_brd_path,
            relay_cmd.as_deref(),
            &ready_poll_path,
            &req_file_path,
            &quit_file_path,
            &alive_file_path,
            &work_dir,
        );
        let scr_body = format!(
            "setwindow pcb\nskill load({})\nskill axlKillDesign()\nexit\n",
            crate::bridge::to_skill_path_literal(&boot_il_path.to_string_lossy())
        );

        let write_res = fs::write(&common_lib_path, preload_skill_lib)
            .and_then(|_| fs::write(&boot_il_path, boot_skill))
            .and_then(|_| fs::write(&scr_path, scr_body))
            .and_then(|_| fs::write(&alive_file_path, "1\n"));
        if let Err(e) = write_res {
            let _ = fs::remove_dir_all(&work_dir);
            return Err(CommandError::new(
                "WORKER_SCRIPT_FAILED",
                "Failed to write warm Allegro worker scripts.",
                e.to_string(),
            ));
        }

        let mut plan =
            seed_isolated_pcbenv_and_plan(&isolated_pcbenv, &pcbenv_dirs, target_version);
        let exe_key = allegro_exe.to_string_lossy().to_ascii_lowercase();
        let cache_key = format!("nogui:{exe_key}");
        promote_cached_launch_spec(&cache_key, &mut plan);
        if plan.is_empty() {
            plan.push(AllegroLaunchSpec {
                safe: false,
                selector: ProductSelector::Default,
            });
        }

        let _ui_guard = AllegroUiStateGuard::capture(&pcbenv_dirs);
        let mut tried_labels: Vec<String> = Vec::new();
        let mut safe_rejected = false;
        let mut last_note = String::from("Warm Allegro worker exited before becoming ready.");

        let mut i = 0usize;
        while i < plan.len() {
            if cancel() {
                let _ = fs::remove_dir_all(&work_dir);
                return Err(CommandError::new(
                    "WORKER_CANCELLED",
                    "Warm Allegro worker startup cancelled.",
                    "",
                ));
            }
            let mut spec = plan[i].clone();
            i += 1;
            if safe_rejected && spec.safe {
                spec.safe = false;
            }
            let label = spec.label();
            if tried_labels.iter().any(|t| t.eq_ignore_ascii_case(&label)) {
                continue;
            }
            tried_labels.push(label.clone());

            let _ = fs::remove_file(&jrl_path);
            let _ = fs::remove_file(&ready_poll_path);
            let _ = fs::remove_file(&quit_file_path);
            let stdout_file = fs::File::create(&stdout_log_path)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());
            let stderr_file = fs::File::create(&stderr_log_path)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null());

            let mut cmd = Command::new(allegro_exe);
            cmd.current_dir(&work_dir);
            if let Some(root) = effective_cadence_root.as_deref() {
                crate::system::apply_cadence_process_env(&mut cmd, root);
            } else {
                crate::util::apply_ascii_temp_env(&mut cmd);
            }
            cmd.env("HOME", &isolated_home);
            spec.apply_args(&mut cmd);
            cmd.arg("-nographic")
                .arg("-j")
                .arg(&jrl_path)
                .arg("-s")
                .arg(&scr_path)
                .stdin(Stdio::null())
                .stdout(stdout_file)
                .stderr(stderr_file);
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(e) => {
                    let _ = fs::remove_dir_all(&work_dir);
                    return Err(CommandError::new(
                        "ALLEGRO_EXEC_FAILED",
                        "Failed to launch warm headless Allegro worker.",
                        e.to_string(),
                    ));
                }
            };
            let pid_guard = crate::system::track_internal_allegro_pid(child.id());
            #[cfg(windows)]
            let job = win_job::KillOnCloseJob::new().inspect(|j| j.assign(&child));

            let deadline = Instant::now() + startup_timeout;
            let expected_auth = format!("AUTH {token}");
            let mut authed_relay: Option<(BufWriter<std::net::TcpStream>, BufReader<std::net::TcpStream>)> =
                None;
            let mut ready_transport: Option<WarmWorkerTransport> = None;
            let mut early_status: Option<std::process::ExitStatus> = None;

            while Instant::now() < deadline {
                if cancel() {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = fs::remove_dir_all(&work_dir);
                    return Err(CommandError::new(
                        "WORKER_CANCELLED",
                        "Warm Allegro worker startup cancelled.",
                        "",
                    ));
                }

                if authed_relay.is_none() {
                    if let Some(ref l) = listener {
                        if let Ok((stream, _)) = l.accept() {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_nodelay(true);
                            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                            if let Ok(writer_stream) = stream.try_clone() {
                                let mut reader = BufReader::new(stream);
                                let mut first = String::new();
                                if reader.read_line(&mut first).is_ok()
                                    && first.trim() == expected_auth
                                {
                                    let _ = reader
                                        .get_ref()
                                        .set_read_timeout(Some(Duration::from_millis(25)));
                                    authed_relay = Some((BufWriter::new(writer_stream), reader));
                                }
                            }
                        }
                    }
                }

                if let Some((writer, mut reader)) = authed_relay.take() {
                    let mut line = String::new();
                    match reader.read_line(&mut line) {
                        Ok(0) => {
                            // Relay disconnected unexpectedly; allow poll fallback or early exit handling.
                        }
                        Ok(_) if line.trim() == "READY" => {
                            ready_transport = Some(WarmWorkerTransport::Relay { writer, reader });
                            break;
                        }
                        Ok(_) => {
                            authed_relay = Some((writer, reader));
                        }
                        Err(e)
                            if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                        {
                            authed_relay = Some((writer, reader));
                        }
                        Err(_) => {}
                    }
                }

                if ready_poll_path.is_file() {
                    ready_transport = Some(WarmWorkerTransport::Poll {
                        req_file: req_file_path.clone(),
                        quit_file: quit_file_path.clone(),
                        alive_file: alive_file_path.clone(),
                    });
                    break;
                }

                if let Ok(Some(status)) = child.try_wait() {
                    early_status = Some(status);
                    break;
                }

                if authed_relay.is_none() {
                    std::thread::sleep(Duration::from_millis(20));
                }
            }

            if let Some(transport) = ready_transport {
                remember_cached_launch_spec(&cache_key, spec);
                return Ok(Self {
                    allegro_exe_key: exe_key,
                    pcbenv_dirs,
                    work_dir,
                    child,
                    _pid_guard: pid_guard,
                    #[cfg(windows)]
                    _job: job,
                    transport,
                    next_job_id: 0,
                });
            }

            let status = match early_status {
                Some(s) => s,
                None => {
                    let _ = child.kill();
                    let _ = child.wait();
                    last_note = format!("Warm Allegro worker timed out on launch spec [{label}].");
                    break;
                }
            };
            let stdout = fs::read(&stdout_log_path).unwrap_or_default();
            let stderr = fs::read(&stderr_log_path).unwrap_or_default();
            let synthetic = std::process::Output {
                status,
                stdout,
                stderr,
            };
            if should_retry_allegro_license(&synthetic) {
                if spec.safe {
                    let combined = format!(
                        "{} {}",
                        String::from_utf8_lossy(&synthetic.stdout),
                        String::from_utf8_lossy(&synthetic.stderr)
                    )
                    .to_ascii_lowercase();
                    if combined.contains("-safe")
                        && (combined.contains("unknown")
                            || combined.contains("invalid")
                            || combined.contains("illegal")
                            || combined.contains("unrecognized"))
                    {
                        safe_rejected = true;
                        plan.insert(
                            i,
                            AllegroLaunchSpec {
                                safe: false,
                                selector: spec.selector.clone(),
                            },
                        );
                    }
                }
                last_note = format!("License retry needed for [{label}] (exit={status}).");
                continue;
            }
            last_note = format!(
                "Warm Allegro worker exited on [{label}] with status {status}."
            );
            break;
        }

        let _ = fs::remove_dir_all(&work_dir);
        Err(CommandError::new(
            "WORKER_START_FAILED",
            "Failed to initialize warm headless Allegro worker.",
            last_note,
        ))
    }

    pub(crate) fn run_job_skill(
        &mut self,
        job_il_path: &Path,
        timeout: std::time::Duration,
    ) -> CommandResult<()> {
        use std::{
            io::{BufRead, ErrorKind, Write},
            time::{Duration, Instant},
        };

        if !matches!(self.child.try_wait(), Ok(None)) {
            return Err(CommandError::new(
                "WORKER_EXITED",
                "Warm Allegro worker is no longer running.",
                "",
            ));
        }

        let _ui_guard = AllegroUiStateGuard::capture(&self.pcbenv_dirs);
        self.next_job_id += 1;
        let job_id = self.next_job_id.to_string();
        let il_slash = job_il_path.to_string_lossy().replace('\\', "/");
        let deadline = Instant::now() + timeout;

        match &mut self.transport {
            WarmWorkerTransport::Relay { writer, reader } => {
                writeln!(writer, "JOB\t{job_id}\t{il_slash}")
                    .and_then(|_| writer.flush())
                    .map_err(|e| {
                        CommandError::new("WORKER_IO_ERROR", "Worker relay write failed.", e.to_string())
                    })?;
                let _ = reader
                    .get_ref()
                    .set_read_timeout(Some(Duration::from_millis(200)));
                let expected = format!("DONE\t{job_id}");
                let mut line = String::new();
                while Instant::now() < deadline {
                    line.clear();
                    match reader.read_line(&mut line) {
                        Ok(0) => {
                            return Err(CommandError::new(
                                "WORKER_EXITED",
                                "Warm Allegro worker relay closed.",
                                "",
                            ));
                        }
                        Ok(_) if line.trim() == expected => return Ok(()),
                        Ok(_) => {}
                        Err(e)
                            if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                        {
                            if !matches!(self.child.try_wait(), Ok(None)) {
                                return Err(CommandError::new(
                                    "WORKER_EXITED",
                                    "Warm Allegro worker terminated during job.",
                                    "",
                                ));
                            }
                        }
                        Err(e) => {
                            return Err(CommandError::new(
                                "WORKER_IO_ERROR",
                                "Worker relay read failed.",
                                e.to_string(),
                            ));
                        }
                    }
                }
                Err(CommandError::new(
                    "WORKER_TIMEOUT",
                    "Warm Allegro worker timed out executing job.",
                    il_slash,
                ))
            }
            WarmWorkerTransport::Poll { req_file, .. } => {
                let done_file = self.work_dir.join(format!("done_{job_id}.flag"));
                let req_tmp = self.work_dir.join("next_job.tmp");
                let _ = fs::remove_file(&done_file);
                fs::write(&req_tmp, format!("{job_id}\t{il_slash}\n"))
                    .and_then(|_| fs::rename(&req_tmp, &req_file))
                    .map_err(|e| {
                        CommandError::new("WORKER_IO_ERROR", "Worker request write failed.", e.to_string())
                    })?;
                while Instant::now() < deadline {
                    if done_file.is_file() {
                        if let Ok(txt) = fs::read_to_string(&done_file) {
                            if txt.contains("OK") {
                                let _ = fs::remove_file(&done_file);
                                return Ok(());
                            }
                        }
                    }
                    if !matches!(self.child.try_wait(), Ok(None)) {
                        return Err(CommandError::new(
                            "WORKER_EXITED",
                            "Warm Allegro worker terminated during job.",
                            "",
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(CommandError::new(
                    "WORKER_TIMEOUT",
                    "Warm Allegro worker timed out executing job.",
                    il_slash,
                ))
            }
        }
    }

    pub(crate) fn shutdown(self) {
        self.shutdown_internal(std::time::Duration::from_millis(1500), false);
    }

    pub(crate) fn shutdown_for_exit(self, wait_budget: std::time::Duration) {
        self.shutdown_internal(wait_budget, true);
    }

    fn shutdown_internal(mut self, wait_budget: std::time::Duration, non_blocking_exit: bool) {
        use std::{
            io::Write,
            time::{Duration, Instant},
        };

        let _ui_guard = if non_blocking_exit {
            AllegroUiStateGuard::try_capture(&self.pcbenv_dirs)
        } else {
            Some(AllegroUiStateGuard::capture(&self.pcbenv_dirs))
        };
        match &mut self.transport {
            WarmWorkerTransport::Relay { writer, .. } => {
                let _ = writeln!(writer, "QUIT");
                let _ = writer.flush();
                let _ = writer.get_ref().shutdown(std::net::Shutdown::Both);
            }
            WarmWorkerTransport::Poll {
                quit_file,
                alive_file,
                ..
            } => {
                let _ = fs::write(&quit_file, "1\n");
                let _ = fs::remove_file(&alive_file);
            }
        }
        let deadline = Instant::now() + wait_budget;
        while Instant::now() < deadline {
            if !matches!(self.child.try_wait(), Ok(None)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            if non_blocking_exit {
                let kill_deadline = Instant::now() + Duration::from_millis(200);
                while Instant::now() < kill_deadline {
                    if !matches!(self.child.try_wait(), Ok(None)) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            } else {
                let _ = self.child.wait();
            }
        }
        let _ = fs::remove_dir_all(&self.work_dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(windows, target_pointer_width = "64"))]
    #[test]
    fn kill_on_close_job_layout_and_create() {
        assert_eq!(
            std::mem::size_of::<win_job::JobObjectExtendedLimitInformation>(),
            144
        );
        assert!(win_job::KillOnCloseJob::new().is_some());
    }

    #[test]
    fn warm_worker_boot_skill_parens_balanced() {
        let code = render_warm_worker_boot_skill(
            Path::new("C:/tmp/lib.il"),
            Path::new("C:/tmp/blank.brd"),
            Some("\"C:/tmp/boomflow.exe\" --bfh-worker-relay 127.0.0.1:12345 tok"),
            Path::new("C:/tmp/ready.flag"),
            Path::new("C:/tmp/req.txt"),
            Path::new("C:/tmp/quit.flag"),
            Path::new("C:/tmp/alive.flag"),
            Path::new("C:/tmp"),
        );
        assert!(
            code.is_ascii(),
            "warm worker boot SKILL must be pure ASCII for Allegro SPB 16.6 compatibility"
        );
        let mut depth = 0i32;
        let mut in_str = false;
        let mut esc = false;
        for line in code.lines() {
            for ch in line.chars() {
                if in_str {
                    if esc {
                        esc = false;
                    } else if ch == '\\' {
                        esc = true;
                    } else if ch == '"' {
                        in_str = false;
                    }
                } else if ch == ';' {
                    break;
                } else if ch == '"' {
                    in_str = true;
                } else if ch == '(' {
                    depth += 1;
                } else if ch == ')' {
                    depth -= 1;
                    assert!(depth >= 0, "negative paren depth at line: {line}");
                }
            }
        }
        assert!(!in_str, "unclosed string literal in warm worker boot SKILL");
        assert_eq!(depth, 0, "unbalanced parentheses in warm worker boot SKILL");
    }

    #[cfg(windows)]
    #[test]
    fn ui_snapshot_restores_modified_deleted_and_extra_registry_and_files() {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey, RegValue, enums::RegType};

        let root = format!("Software\\BoomFlowUiGuardTest_{}", uuid::Uuid::new_v4().simple());
        let sym = format!("{root}\\17.2\\symbol");
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (sym_key, _) = hkcu.create_subkey(&sym).unwrap();
        let orig_bytes = vec![0u8, 1, 0, 0, 0, 42];
        sym_key
            .set_raw_value(
                "dockState",
                &RegValue {
                    vtype: RegType::REG_BINARY,
                    bytes: orig_bytes.clone(),
                },
            )
            .unwrap();

        let tmp_dir = std::env::temp_dir().join(format!("bf_uiguard_test_{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp_dir).unwrap();
        let ini_path = tmp_dir.join("allegro.ini");
        fs::write(&ini_path, b"control_dock=1\n").unwrap();

        let snap = capture_ui_snapshot_for_root(&root, std::slice::from_ref(&tmp_dir));

        // Simulate headless Allegro clobbering dockState, creating stray value/subkey, and editing allegro.ini
        sym_key
            .set_raw_value(
                "dockState",
                &RegValue {
                    vtype: RegType::REG_BINARY,
                    bytes: vec![2u8, 2, 2, 2, 2, 2],
                },
            )
            .unwrap();
        sym_key.set_value("strayVal", &"bad").unwrap();
        let _ = sym_key.create_subkey("StrayChild");
        fs::write(&ini_path, b"control_dock=-1\n").unwrap();

        let roundtrip: PersistedAllegroUiSnapshot =
            serde_json::from_str(&serde_json::to_string(&snap).unwrap()).unwrap();
        restore_ui_snapshot(&roundtrip);

        let restored = sym_key.get_raw_value("dockState").unwrap();
        assert_eq!(restored.bytes, orig_bytes);
        assert!(sym_key.get_raw_value("strayVal").is_err());
        assert!(sym_key.open_subkey("StrayChild").is_err());
        assert_eq!(fs::read(&ini_path).unwrap(), b"control_dock=1\n");

        let _ = hkcu.delete_subkey_all(&root);
        let _ = fs::remove_dir_all(&tmp_dir);
    }
    use crate::lcsc::{client, fixer, parser_std};

    #[test]
    fn emits_assembly_polygons_as_allegro_shapes_not_lines() {
        let Ok(appdata) = std::env::var("APPDATA") else {
            return;
        };
        let bundle_path =
            Path::new(&appdata).join(r"com.boomflow.desktop\lcsc-cache\C2913202\bundle.json");
        let Ok(text) = fs::read_to_string(bundle_path) else {
            return;
        };
        let bundle: client::RawComponentBundle = serde_json::from_str(&text).unwrap();
        let mut ir = parser_std::parse_standard_component("C2913202", &bundle).unwrap();
        fixer::normalize_and_repair(&mut ir);

        let mut il = String::new();
        let active: Vec<&LcscComponentIr> = vec![&ir];
        let step_map = BTreeMap::new();
        il.push_str(&render_batch_skill(
            Path::new("C:/tmp/pcb"),
            None,
            Path::new("C:/tmp/work"),
            &[],
            &[],
            &[],
            &active,
            &step_map,
            false,
            false,
            true,
            Path::new("C:/tmp/work/receipt.txt"),
        ));

        let shape_count = il
            .matches("axlDBCreateShape(path t \"PACKAGE GEOMETRY/ASSEMBLY_TOP\")")
            .count();
        let asm_line_count = il
            .matches("axlDBCreatePath(path \"PACKAGE GEOMETRY/ASSEMBLY_TOP\")")
            .count();
        let silk_line_count = il
            .matches("axlDBCreatePath(path \"PACKAGE GEOMETRY/SILKSCREEN_TOP\")")
            .count();
        println!(
            "C2913202 ASSEMBLY_TOP: shapes={shape_count}, asm_lines={asm_line_count}, silk_lines={silk_line_count}"
        );
        assert!(
            shape_count >= 49,
            "Expected >= 49 pin assembly shapes, got {shape_count}"
        );
        assert_eq!(
            asm_line_count, silk_line_count,
            "SilkTop outer frame lines must be mirrored onto ASSEMBLY_TOP as Line"
        );
        assert!(silk_line_count > 0, "C2913202 should have silkscreen frame lines");
    }

    #[test]
    fn product_name_validation_rejects_encrypted_garbage() {
        assert!(is_valid_allegro_product_name("Allegro_performance"));
        assert!(is_valid_allegro_product_name("OrCAD_PCB_Designer"));
        assert!(!is_valid_allegro_product_name(""));
        assert!(!is_valid_allegro_product_name("Allegro with spaces"));
        assert!(!is_valid_allegro_product_name("enc\0binary"));
        assert!(!is_valid_allegro_product_name("123invalid"));
    }

    #[test]
    fn failure_note_explains_encrypted_and_multiversion_exit_codes() {
        let av = format_allegro_failure_note(Some(-1073741819), "QFSFileEngine", false);
        assert!(av.contains("加密环境兼容模式"));
        let av_enc = format_allegro_failure_note(Some(-1073741819), "QFSFileEngine", true);
        assert!(av_enc.contains("run_allegro_build.bat"));
        let dll = format_allegro_failure_note(Some(-1073741701), "", false);
        assert!(dll.contains("0xC000007B"));
        let lic = format_allegro_failure_note_detailed(
            Some(2),
            "No licenses available, exiting program.",
            "",
            "",
            &["Allegro_performance".to_string(), "-designer".to_string()],
            false,
        );
        assert!(lic.contains("stdout=No licenses available, exiting program."));
        assert!(lic.contains("tried=[Allegro_performance, -designer]"));
        assert!(lic.contains("License"));
    }

    #[test]
    fn spb_166_skips_172_base_license_and_prioritizes_166_products() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("bf-alg-plan-166-{stamp}"));
        let src_pcbenv = root.join("src_pcbenv");
        let iso_pcbenv = root.join("iso_pcbenv");
        fs::create_dir_all(&src_pcbenv).unwrap();
        fs::create_dir_all(&iso_pcbenv).unwrap();

        fs::write(
            src_pcbenv.join("allegro.ini"),
            "[allegro]\nversion=17.2\nbase_license=Allegro_Venture_PCB_Designer\n",
        )
        .unwrap();
        fs::write(
            src_pcbenv.join("license_cache_allegro_17.2-2016.txt"),
            "Allegro_Venture_PCB_Designer YES\nAllegro_Enterprise_PCB_Designe YES\nAllegro_performance YES\n",
        )
        .unwrap();
        fs::write(
            src_pcbenv.join("license_cache_allegro_16.6-2015.txt"),
            "Allegro_performance NO\nPCB_design_studio YES\nOrCAD_PCB_Designer YES\nAllegro_Viewer_Plus YES\n",
        )
        .unwrap();

        let plan = seed_isolated_pcbenv_and_plan(&iso_pcbenv, &[src_pcbenv], Some((16, 6)));
        // Foreign 17.2 allegro.ini and license cache must not be copied into isolated SPB 16.6 HOME.
        assert!(!iso_pcbenv.join("allegro.ini").exists());
        assert!(!iso_pcbenv
            .join("license_cache_allegro_17.2-2016.txt")
            .exists());
        assert!(iso_pcbenv
            .join("license_cache_allegro_16.6-2015.txt")
            .is_file());

        assert_eq!(
            plan[0],
            AllegroLaunchSpec {
                safe: true,
                selector: ProductSelector::Product("PCB_design_studio".to_string()),
            }
        );
        assert_eq!(
            plan[1],
            AllegroLaunchSpec {
                safe: true,
                selector: ProductSelector::Product("OrCAD_PCB_Designer".to_string()),
            }
        );
        assert!(
            !plan.iter().any(|s| matches!(
                &s.selector,
                ProductSelector::Product(p)
                    if p.eq_ignore_ascii_case("Allegro_Venture_PCB_Designer")
                        || p.eq_ignore_ascii_case("Allegro_Enterprise_PCB_Designe")
                        || p.eq_ignore_ascii_case("Allegro_Viewer_Plus")
                        || p.eq_ignore_ascii_case("Allegro_performance")
            )),
            "SPB 16.6 plan must exclude 17.2-only products, Viewer, and 16.6-denied features: {plan:?}"
        );
        assert!(
            plan.iter()
                .any(|s| matches!(s.selector, ProductSelector::LegacyFlag("-designer"))),
            "SPB 16.6 plan should include legacy tier flag fallback"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn spb_166_filters_cross_version_172_cache_when_no_166_cache_exists() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("bf-alg-plan-xver-{stamp}"));
        let src_pcbenv = root.join("src_pcbenv");
        let iso_pcbenv = root.join("iso_pcbenv");
        fs::create_dir_all(&src_pcbenv).unwrap();
        fs::create_dir_all(&iso_pcbenv).unwrap();

        fs::write(
            src_pcbenv.join("allegro.ini"),
            "[allegro]\nversion=17.2\nbase_license=Allegro_Venture_PCB_Designer\n",
        )
        .unwrap();
        fs::write(
            src_pcbenv.join("license_cache_allegro_17.2-2016.txt"),
            "Allegro_Venture_PCB_Designer YES\nAllegro_performance YES\n",
        )
        .unwrap();

        let plan = seed_isolated_pcbenv_and_plan(&iso_pcbenv, &[src_pcbenv], Some((16, 6)));
        assert_eq!(
            plan[0],
            AllegroLaunchSpec {
                safe: true,
                selector: ProductSelector::Product("Allegro_performance".to_string()),
            }
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn spb_172_keeps_matching_allegro_ini_base_license_first() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("bf-alg-plan-172-{stamp}"));
        let src_pcbenv = root.join("src_pcbenv");
        let iso_pcbenv = root.join("iso_pcbenv");
        fs::create_dir_all(&src_pcbenv).unwrap();
        fs::create_dir_all(&iso_pcbenv).unwrap();

        fs::write(
            src_pcbenv.join("allegro.ini"),
            "[allegro]\nversion=17.2\nbase_license=Allegro_Venture_PCB_Designer\n",
        )
        .unwrap();
        let plan = seed_isolated_pcbenv_and_plan(&iso_pcbenv, &[src_pcbenv], Some((17, 2)));
        assert!(iso_pcbenv.join("allegro.ini").is_file());
        assert_eq!(
            plan[0],
            AllegroLaunchSpec {
                safe: true,
                selector: ProductSelector::Product("Allegro_Venture_PCB_Designer".to_string()),
            }
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn runner_scr_enables_long_names_for_spb_166() {
        let step_map = BTreeMap::new();
        let scr = render_runner_scr(
            Path::new("C:/tmp/pcb"),
            Path::new("C:/tmp/work"),
            Path::new("C:/tmp/work/build_all.il"),
            &[],
            &[],
            &step_map,
            false,
        );
        assert!(scr.contains("set allegro_long_name_size = 255"));
    }

    #[test]
    fn legacy_spb_166_emits_step_pkg_map_sequence_and_finish_hook() {
        use super::super::ir::{FootprintIr, StepModelIr, SymbolIr};
        let comp = LcscComponentIr {
            lcsc_code: "C891005".to_string(),
            mpn: "FDMF5820DC".to_string(),
            manufacturer: "onsemi".to_string(),
            description: String::new(),
            package_raw: "PQFN-31".to_string(),
            footprint_name: "PQFN-31".to_string(),
            symbol_name: "FDMF5820DC".to_string(),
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
            step_model: Some(StepModelIr {
                uuid: "abc".to_string(),
                title: "FDMF5820DC".to_string(),
                file_name: "FDMF5820DC.step".to_string(),
                width_mm: 5.0,
                height_mm: 5.0,
                offset_x_mm: -0.0,
                offset_y_mm: 0.25,
                offset_z_mm: 0.05,
                rotation_x_deg: 0.0,
                rotation_y_deg: 0.0,
                rotation_z_deg: 90.0,
                model_height_mm: Some(0.8),
                offset_calibrated: true,
            }),
            repairs: Vec::new(),
            source_attribution: String::new(),
        };
        let mut step_map = BTreeMap::new();
        step_map.insert("C891005".to_string(), "FDMF5820DC.step".to_string());
        let active = vec![&comp];

        let scr = render_runner_scr(
            Path::new("C:/tmp/pcb"),
            Path::new("C:/tmp/work"),
            Path::new("C:/tmp/work/build_all.il"),
            &[],
            &active,
            &step_map,
            true,
        );
        assert!(scr.contains("skill bf_lcsc_build_pkg_0()"));
        assert!(scr.contains("step pkg map\nsetwindow form.pkgmap3d\nFORM pkgmap3d stplist FDMF5820DC.step"));
        assert!(scr.contains("FORM pkgmap3d rotation_z 90.00"));
        assert!(scr.contains("FORM pkgmap3d offset_x 0.0000"));
        assert!(scr.contains("FORM pkgmap3d use_step_color YES"));
        assert!(scr.contains("FORM pkgmap3d save_current\nFORM pkgmap3d done"));
        assert!(scr.contains("skill bf_lcsc_finish_pkg_0()"));

        let il = render_batch_skill(
            Path::new("C:/tmp/pcb"),
            Some(Path::new("C:/tmp/3d")),
            Path::new("C:/tmp/work"),
            &[],
            &[],
            &[],
            &active,
            &step_map,
            true,
            true,
            true,
            Path::new("C:/tmp/work/receipt.txt"),
        );
        assert!(il.contains("procedure( bf_lcsc_finish_pkg_0()"));
        assert!(!il.contains("_bfLcscBindStep(\"FDMF5820DC.step\""));

        let ok_jrl = "\\i (00:00:04) skill bf_lcsc_build_pkg_0()\n\
                      \\i (00:00:04) step pkg map\n\
                      \\i (00:00:04) FORM pkgmap3d stplist FDMF5820DC.step\n\
                      \\e (00:00:04) E- Field 'use_step_color' not found\n\
                      \\i (00:00:04) FORM pkgmap3d save_current\n\
                      \\i (00:00:04) FORM pkgmap3d done\n\
                      \\i (00:00:05) skill bf_lcsc_finish_pkg_0()\n";
        assert!(journal_confirms_legacy_step_map(ok_jrl, 0, "FDMF5820DC.step"));

        let missing_cmd_jrl = "\\i (00:00:04) skill bf_lcsc_build_pkg_0()\n\
                               \\e (00:00:04) E- Command not found: step pkg map\n\
                               \\i (00:00:05) skill bf_lcsc_finish_pkg_0()\n";
        assert!(!journal_confirms_legacy_step_map(missing_cmd_jrl, 0, "FDMF5820DC.step"));
    }

    #[test]
    fn detects_cadence_major_minor_ignoring_parent_dir_digits() {
        assert_eq!(
            detect_target_cadence_version(
                Some(Path::new(r"D:\Tools_20.1\Cadence\SPB_16.6")),
                Path::new(r"D:\Tools_20.1\Cadence\SPB_16.6\tools\bin\allegro.exe")
            ),
            Some((16, 6))
        );
        assert_eq!(
            detect_target_cadence_version(
                Some(Path::new(r"C:\OrCAD\OrCAD_16.6_Lite")),
                Path::new(r"C:\OrCAD\OrCAD_16.6_Lite\tools\bin\allegro.exe")
            ),
            Some((16, 6))
        );
    }

    #[test]
    fn polygon_pad_pastemask_matches_exact_copper_ssm_even_when_windowing_enabled() {
        let pad = PadIr {
            number: "1".to_string(),
            original_number: None,
            layer: PadLayer::Top,
            x_mm: 0.0,
            y_mm: 0.0,
            rotation_deg: 0.0,
            shape: PadShape::Polygon {
                points: vec![
                    [-4.73, 4.12],
                    [-4.73, -4.12],
                    [2.18, -4.12],
                    [2.18, -0.94],
                    [4.73, -0.94],
                    [4.73, 4.12],
                ],
            },
            width_mm: 9.46,
            height_mm: 8.24,
            drill: None,
            soldermask_expansion_mm: 0.05,
            pastemask_expansion_mm: 0.0,
            padstack_name: "smd_s_deadbeef".to_string(),
            shape_symbol_name: Some("ssm_deadbeef".to_string()),
            sm_shape_symbol_name: Some("ssm_deadbeef_sm".to_string()),
            pm_shape_symbol_name: Some("ssm_deadbeef_pm".to_string()),
            is_thermal_pad: false,
        };

        let mut il = String::new();
        emit_padstack_skill(&mut il, &pad, true);

        assert!(
            il.contains("?layer \"TOP\" ?type 'REGULAR ?figure \"ssm_deadbeef\""),
            "TOP layer should reference exact copper ssm:\n{il}"
        );
        assert!(
            il.contains("?layer \"SOLDERMASK_TOP\" ?type 'REGULAR ?figure \"ssm_deadbeef_sm\""),
            "SOLDERMASK_TOP should reference expanded _sm ssm:\n{il}"
        );
        assert!(
            il.contains("?layer \"PASTEMASK_TOP\" ?type 'REGULAR ?figure \"ssm_deadbeef\""),
            "PASTEMASK_TOP must reference exact 1:1 copper ssm, never scaled _pm:\n{il}"
        );
        assert!(
            !il.contains("ssm_deadbeef_pm"),
            "PASTEMASK_TOP must not reference scaled _pm shape:\n{il}"
        );

        // Convex chamfered QFN EP must omit padstack PASTEMASK_TOP when thermal_paste_windowing=true
        // (using clipped PACKAGE GEOMETRY/PASTEMASK_TOP windows) and restore exact 1:1 ssm when false.
        let chamfer_pad = PadIr {
            number: "EP".to_string(),
            original_number: None,
            layer: PadLayer::Top,
            x_mm: 0.0,
            y_mm: 0.0,
            rotation_deg: 0.0,
            shape: PadShape::Polygon {
                points: vec![
                    [-1.7, -2.5],
                    [2.5, -2.5],
                    [2.5, 2.5],
                    [-2.5, 2.5],
                    [-2.5, -1.7],
                ],
            },
            width_mm: 5.0,
            height_mm: 5.0,
            drill: None,
            soldermask_expansion_mm: 0.05,
            pastemask_expansion_mm: 0.0,
            padstack_name: "smd_s_cafe1234_ep".to_string(),
            shape_symbol_name: Some("ssm_cafe1234".to_string()),
            sm_shape_symbol_name: Some("ssm_cafe1234_sm".to_string()),
            pm_shape_symbol_name: None,
            is_thermal_pad: true,
        };

        let mut il_win = String::new();
        emit_padstack_skill(&mut il_win, &chamfer_pad, true);
        assert!(
            !il_win.contains("PASTEMASK_TOP"),
            "Convex thermal pad should move paste to segmented PACKAGE GEOMETRY windows when windowing=true:\n{il_win}"
        );

        let mut il_solid = String::new();
        emit_padstack_skill(&mut il_solid, &chamfer_pad, false);
        assert!(
            il_solid.contains("?layer \"PASTEMASK_TOP\" ?type 'REGULAR ?figure \"ssm_cafe1234\""),
            "Convex thermal pad should use exact 1:1 copper ssm when windowing=false:\n{il_solid}"
        );
    }

    #[test]
    fn batch_skill_and_staging_handle_unicode_output_dirs_safely() {
        assert!(!needs_allegro_ascii_staging(Path::new(r"D:\Cadence\MyLib\pcb")));
        assert!(needs_allegro_ascii_staging(Path::new(r"D:\封装库\测试工程\pcb")));
        assert!(needs_allegro_ascii_staging(Path::new(r"D:\Lib\bad%dir\pcb")));

        let step_map = BTreeMap::new();
        let il = render_batch_skill(
            Path::new(r"D:\封装库\廫\pcb"),
            Some(Path::new(r"D:\封装库\3D模型")),
            Path::new(r"C:\tmp\work"),
            &[],
            &[],
            &[],
            &[],
            &step_map,
            true,
            false,
            true,
            Path::new(r"C:\tmp\work\receipt.txt"),
        );
        assert!(
            il.is_ascii(),
            "generated build_all.il must remain strictly pure 7-bit ASCII even for Chinese dirs"
        );

        let root = std::env::temp_dir().join(format!(
            "bf_lcsc_stage_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let staged = root.join("stage_pcb");
        let final_dir = root.join("输出封装库").join("pcb");
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("R0603.dra"), b"DRA").unwrap();
        fs::write(staged.join("R0603.psm"), b"PSM").unwrap();
        fs::write(staged.join("pad1.pad"), b"PAD").unwrap();
        fs::write(staged.join("shape1.ssm"), b"SSM").unwrap();
        fs::write(staged.join("ignore.jrl"), b"JRL").unwrap();

        sync_staged_pcb_outputs(&staged, &final_dir).unwrap();
        assert!(final_dir.join("R0603.dra").is_file());
        assert!(final_dir.join("R0603.psm").is_file());
        assert!(final_dir.join("pad1.pad").is_file());
        assert!(final_dir.join("shape1.ssm").is_file());
        assert!(!final_dir.join("ignore.jrl").exists());

        let _ = fs::remove_dir_all(&root);
    }
}
