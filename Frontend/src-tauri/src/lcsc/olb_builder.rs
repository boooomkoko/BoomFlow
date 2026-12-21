use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Command,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::error::{CommandError, CommandResult};

use super::{
    ir::{LcscComponentIr, SymbolGraphic},
    olb_xml,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone)]
pub struct CaptureTclToolchain {
    pub cadence_root: PathBuf,
    pub tclsh_exe: PathBuf,
    pub db_dll: PathBuf,
    pub xsd_path: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct OlbBuildOutcome {
    pub olb_path: PathBuf,
    pub per_component_status: BTreeMap<String, String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PeArch {
    X86,
    X64,
}

fn detect_pe_arch(path: &Path) -> Option<PeArch> {
    let mut file = fs::File::open(path).ok()?;
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).ok()?;
    if &dos[0..2] != b"MZ" {
        return None;
    }
    let pe_offset = u32::from_le_bytes([dos[60], dos[61], dos[62], dos[63]]) as u64;
    file.seek(SeekFrom::Start(pe_offset)).ok()?;
    let mut pe_hdr = [0u8; 6];
    file.read_exact(&mut pe_hdr).ok()?;
    if &pe_hdr[0..4] != b"PE\0\0" {
        return None;
    }
    match u16::from_le_bytes([pe_hdr[4], pe_hdr[5]]) {
        0x8664 => Some(PeArch::X64),
        0x014c => Some(PeArch::X86),
        _ => None,
    }
}

fn pick_compatible_tcl_pair(
    tclsh_files: &[PathBuf],
    dll_files: &[PathBuf],
) -> Option<(PathBuf, PathBuf)> {
    let tclsh_with_arch: Vec<(&PathBuf, Option<PeArch>)> = tclsh_files
        .iter()
        .map(|p| (p, detect_pe_arch(p)))
        .collect();
    let dll_with_arch: Vec<(&PathBuf, Option<PeArch>)> =
        dll_files.iter().map(|p| (p, detect_pe_arch(p))).collect();

    // Pass 1: strict PE bitness match (x64+x64 for SPB 17.2+, x86+x86 for SPB 16.6)
    for (dll, dll_arch) in &dll_with_arch {
        let Some(da) = dll_arch else {
            continue;
        };
        if let Some((tclsh, _)) = tclsh_with_arch
            .iter()
            .find(|(_, ta)| ta.as_ref() == Some(da))
        {
            return Some(((*tclsh).clone(), (*dll).clone()));
        }
    }

    // Pass 2: fallback when PE headers are absent (e.g. non-PE stubs in unit tests),
    // still avoiding explicit bitness conflicts and preferring filename-consistent pairs.
    for (dll, dll_arch) in &dll_with_arch {
        let dll_is_64 = dll
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.to_ascii_lowercase().contains("64"))
            .unwrap_or(false);
        if let Some((tclsh, _)) = tclsh_with_arch.iter().find(|(tclsh, ta)| {
            if let (Some(da), Some(ta)) = (dll_arch, ta) {
                if da != ta {
                    return false;
                }
            }
            let tcl_is_84 = tclsh
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.to_ascii_lowercase().contains("84"))
                .unwrap_or(false);
            !(dll_is_64 && tcl_is_84)
        }) {
            return Some(((*tclsh).clone(), (*dll).clone()));
        }
    }

    None
}

pub fn locate_capture_tcl_toolchain(cadence_root: &Path) -> Option<CaptureTclToolchain> {
    // Ordered to support both SPB 17.2+ (64-bit Tcl 8.6) and SPB 16.6 (32-bit Tcl 8.4).
    // Deliberately excludes ancient tclsh80.exe bundled in tools/tcltk/tcl/bin.
    let tclsh_candidates = [
        cadence_root.join("tools").join("bin").join("tclsh.exe"),
        cadence_root.join("tools").join("bin").join("tclsh86.exe"),
        cadence_root.join("tools").join("bin").join("tclsh84.exe"),
        cadence_root
            .join("tools")
            .join("tcltk")
            .join("8.4")
            .join("bin")
            .join("tclsh84.exe"),
        cadence_root
            .join("tools")
            .join("tcltk")
            .join("8.4")
            .join("bin")
            .join("tclsh.exe"),
        cadence_root
            .join("tools")
            .join("tcltk")
            .join("bin")
            .join("tclsh84.exe"),
        cadence_root
            .join("tools")
            .join("tcltk")
            .join("bin")
            .join("tclsh.exe"),
        cadence_root
            .join("tools")
            .join("tcltk")
            .join("tcl")
            .join("bin")
            .join("tclsh.exe"),
        cadence_root
            .join("tools")
            .join("tcltk")
            .join("tcl")
            .join("bin")
            .join("tclsh84.exe"),
        cadence_root.join("tcltk").join("bin").join("tclsh.exe"),
        cadence_root.join("tcltk").join("bin").join("tclsh84.exe"),
    ];
    let existing_tclsh: Vec<PathBuf> = tclsh_candidates
        .into_iter()
        .filter(|p| p.is_file())
        .collect();
    if existing_tclsh.is_empty() {
        return None;
    }

    let dll_candidates = [
        cadence_root
            .join("tools")
            .join("bin")
            .join("orDb_Dll_Tcl64.dll"),
        cadence_root
            .join("tools")
            .join("capture")
            .join("orDb_Dll_Tcl64.dll"),
        cadence_root
            .join("tools")
            .join("capture")
            .join("orDb_Dll_Tcl.dll"),
        cadence_root
            .join("tools")
            .join("bin")
            .join("orDb_Dll_Tcl.dll"),
    ];
    let existing_dlls: Vec<PathBuf> = dll_candidates
        .into_iter()
        .filter(|p| p.is_file())
        .collect();
    if existing_dlls.is_empty() {
        return None;
    }

    let (tclsh_exe, db_dll) = pick_compatible_tcl_pair(&existing_tclsh, &existing_dlls)?;

    let xsd_candidates = [
        cadence_root
            .join("tools")
            .join("capture")
            .join("tclscripts")
            .join("capDB")
            .join("olb.xsd"),
        cadence_root.join("tools").join("capture").join("olb.xsd"),
    ];
    let xsd_path = xsd_candidates.into_iter().find(|p| p.is_file());

    Some(CaptureTclToolchain {
        cadence_root: cadence_root.to_path_buf(),
        tclsh_exe,
        db_dll,
        xsd_path,
    })
}

pub fn build_or_append_olb(
    toolchain: &CaptureTclToolchain,
    target_olb: &Path,
    components: &[LcscComponentIr],
    append_mode: bool,
    duplicate_policy: &str,
    work_dir: &Path,
) -> CommandResult<OlbBuildOutcome> {
    if let Some(parent) = target_olb.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            CommandError::new(
                "OLB_DIR_CREATE_FAILED",
                "Failed to create target OLB directory.",
                e.to_string(),
            )
        })?;
    }
    fs::create_dir_all(work_dir).map_err(|e| {
        CommandError::new(
            "OLB_WORK_DIR_FAILED",
            "Failed to create OLB temp directory.",
            e.to_string(),
        )
    })?;

    let mut per_component_status: BTreeMap<String, String> = BTreeMap::new();
    let mut warnings: Vec<String> = Vec::new();
    // Whenever target_olb already exists and is non-empty (even in "new" mode when
    // exporting multiple batches to the same library name), open it for append/merge
    // instead of deleting and replacing previously exported symbols.
    let _ = append_mode;
    let is_existing_append = should_append_existing_olb(target_olb);

    // Stage into an ASCII temp .olb inside work_dir when possible so:
    // 1) non-ASCII / Chinese target paths never trip Cadence ORDBDLL-1005, and
    // 2) target_olb is never touched until XMATIC_XML2OLB and DboSession verification succeed.
    let use_staging = is_tcl_safe_ascii_path(work_dir);
    let working_olb: PathBuf = if use_staging {
        let staged = work_dir.join("working.olb");
        let _ = fs::remove_file(&staged);
        if is_existing_append {
            fs::copy(target_olb, &staged).map_err(|e| {
                CommandError::new(
                    "OLB_STAGE_FAILED",
                    "准备已有 .olb 临时副本失败，已中止以避免影响原库。",
                    format!("{}: {}", target_olb.display(), e),
                )
            })?;
        }
        staged
    } else {
        target_olb.to_path_buf()
    };

    let mut existing_names: BTreeSet<String> = BTreeSet::new();
    let mut existing_list_verified = false;
    if is_existing_append {
        match list_existing_olb_packages(toolchain, &working_olb, work_dir) {
            Ok(names) => {
                existing_names = names;
                existing_list_verified = true;
            }
            Err(err) => {
                warnings.push(format!(
                    "读取已有 .olb 器件列表失败，将直接尝试合并: {}",
                    err.detail
                ));
            }
        }
    }

    let mut to_emit: Vec<&LcscComponentIr> = Vec::new();
    let mut seen_in_batch: BTreeSet<String> = BTreeSet::new();
    let overwrite = duplicate_policy.eq_ignore_ascii_case("overwrite");

    // Auto-repair legacy multi-part packages in an existing .olb whose devices have empty
    // designators (written before the alphabeticNumbering fix), even under "skip" policy.
    let repairable_multipart_names: BTreeSet<String> = if is_existing_append && !overwrite {
        let candidates: Vec<&str> = components
            .iter()
            .filter(|c| c.symbol.units.len() > 1 && existing_names.contains(&c.symbol_name.to_uppercase()))
            .map(|c| c.symbol_name.as_str())
            .collect();
        if candidates.is_empty() {
            BTreeSet::new()
        } else {
            find_broken_multipart_packages(toolchain, &working_olb, &candidates, work_dir)
                .unwrap_or_default()
        }
    } else {
        BTreeSet::new()
    };

    for comp in components {
        let key = comp.symbol_name.to_uppercase();
        if seen_in_batch.contains(&key) {
            per_component_status.insert(comp.lcsc_code.clone(), "skipped_duplicate".to_string());
            continue;
        }
        if is_existing_append
            && existing_names.contains(&key)
            && !overwrite
            && !repairable_multipart_names.contains(&key)
        {
            per_component_status.insert(comp.lcsc_code.clone(), "skipped_exists".to_string());
            continue;
        }
        seen_in_batch.insert(key);
        to_emit.push(comp);
    }

    if to_emit.is_empty() {
        return Ok(OlbBuildOutcome {
            olb_path: target_olb.to_path_buf(),
            per_component_status,
            warnings,
        });
    }

    // Pre-flight check only when we actually need to mutate target_olb
    if target_olb.is_file() {
        ensure_olb_writable(target_olb)?;
        if !is_existing_append {
            // Remove empty/0-byte leftover file cleanly before fresh creation
            let _ = fs::remove_file(target_olb);
        }
    }

    let xsd_str = toolchain
        .xsd_path
        .as_ref()
        .map(|p| to_tcl_path(p))
        .unwrap_or_default();
    let xml_content = olb_xml::generate_olb_xml(&to_tcl_path(&working_olb), &xsd_str, &to_emit);
    let xml_path = work_dir.join("boomflow_symbols.xml");
    fs::write(&xml_path, xml_content).map_err(|e| {
        CommandError::new(
            "OLB_XML_WRITE_FAILED",
            "Failed to write intermediate OrCAD XML.",
            e.to_string(),
        )
    })?;

    // When mutating target_olb directly (non-ASCII work_dir fallback), create rollback
    // backup before invoking XMATIC_XML2OLB.
    let direct_backup_path = if !use_staging && is_existing_append {
        Some(create_olb_backups(target_olb, work_dir)?)
    } else {
        None
    };

    let log_path = work_dir.join("xml2olb.log");
    let script_path = work_dir.join("build_olb.tcl");
    // Empirical SPB 17.2 behavior: flag=0 creates a new library (or numbered copy if file exists);
    // flag=1 opens an existing .olb for append/update. Duplicates were already filtered above when policy=="skip".
    let append_flag = if is_existing_append { 1 } else { 0 };

    let script = format!(
        "set rc [catch {{load \"{dll}\" DboTclWriteBasic}} loadErr]\n\
         if {{$rc != 0}} {{ puts stderr \"LOAD_ERR: $loadErr\"; exit 2 }}\n\
         if {{[llength [info commands XMATIC_XML2OLB]] == 0}} {{ puts stderr \"XML2OLB_UNAVAILABLE\"; exit 5 }}\n\
         set xrc [catch {{XMATIC_XML2OLB \"{xml}\" \"{olb}\" {ow} \"{log}\" \"\"}} xres]\n\
         if {{$xrc != 0 && [regexp -nocase {{(no matching function|wrong # args|overload)}} $xres]}} {{\n\
             set xrc [catch {{XMATIC_XML2OLB \"{xml}\" \"{olb}\" {ow} \"{log}\"}} xres]\n\
         }}\n\
         if {{$xrc != 0 && [regexp -nocase {{(no matching function|wrong # args|overload)}} $xres]}} {{\n\
             set xrc [catch {{XMATIC_XML2OLB \"{xml}\" \"{olb}\" {ow}}} xres]\n\
         }}\n\
         if {{$xrc != 0 && {ow} == 0 && [regexp -nocase {{(no matching function|wrong # args|overload)}} $xres]}} {{\n\
             set xrc [catch {{XMATIC_XML2OLB \"{xml}\" \"{olb}\"}} xres]\n\
         }}\n\
         puts \"XMATIC_RC=$xrc RES=$xres\"\n\
         if {{$xrc != 0}} {{ puts stderr \"XML2OLB_ERR: $xres\"; exit 3 }}\n\
         set dboFailed 0\n\
         if {{$xres ne \"\" && $xres ne \"NULL\"}} {{\n\
             if {{[catch {{set dboFailed [$xres Failed]}}] != 0}} {{\n\
                 set dboFailed 0\n\
             }}\n\
         }}\n\
         if {{$dboFailed == 1}} {{ puts stderr \"XML2OLB_DBO_FAILED: $xres\"; exit 4 }}\n\
         exit 0\n",
        dll = to_tcl_path(&toolchain.db_dll),
        xml = to_tcl_path(&xml_path),
        olb = to_tcl_path(&working_olb),
        ow = append_flag,
        log = to_tcl_path(&log_path),
    );
    fs::write(&script_path, script).map_err(|e| {
        CommandError::new(
            "OLB_TCL_WRITE_FAILED",
            "Failed to write OrCAD Tcl build script.",
            e.to_string(),
        )
    })?;

    let output = run_cadence_tclsh(toolchain, &script_path)?;
    let log_text = fs::read_to_string(&log_path).unwrap_or_default();
    let stdout_text = String::from_utf8_lossy(&output.stdout);
    let stderr_text = String::from_utf8_lossy(&output.stderr);
    let has_xml_parse_error = stdout_text.contains("ERROR(SPSMI-")
        || stderr_text.contains("ERROR(SPSMI-")
        || log_text.contains("ERROR(SPSMI-")
        || stdout_text.contains("ERROR(ORDBDLL-")
        || stderr_text.contains("ERROR(ORDBDLL-")
        || log_text.contains("ERROR(ORDBDLL-");

    let mut used_dbo_fallback = false;
    if !output.status.success() || !working_olb.is_file() || has_xml_parse_error {
        let xml2olb_detail = format!(
            "exit={:?}; stdout={}; stderr={}; log={}",
            output.status.code(),
            stdout_text.trim(),
            stderr_text.trim(),
            log_text.trim()
        );

        // Reset working_olb cleanly before retrying via direct DboTclWriteBasic API.
        // This rescues SPB 16.6 crashes (e.g. 0xC0000005 / -1073741819 in XMATIC_XML2OLB)
        // without degrading to EDIF.
        if use_staging {
            let _ = fs::remove_file(&working_olb);
            if is_existing_append {
                fs::copy(target_olb, &working_olb).map_err(|e| {
                    CommandError::new(
                        "OLB_STAGE_FAILED",
                        "回退直写 .olb 前重置临时副本失败，已保持原库不变。",
                        format!("{}: {}", target_olb.display(), e),
                    )
                })?;
            }
        } else if is_existing_append {
            rollback_olb_backup(direct_backup_path.as_deref(), target_olb);
        } else {
            let _ = fs::remove_file(&working_olb);
        }

        match build_olb_via_dbo_tcl(
            toolchain,
            &working_olb,
            &to_emit,
            is_existing_append,
            work_dir,
        ) {
            Ok(()) if working_olb.is_file() => {
    // Post-DboTclWriteBasic fresh-build integrity check (pure-Rust CFBF/Package parser first,
    // falling back to DboSession via tclsh only for unsupported/encrypted legacy .olb formats).
                if !is_existing_append {
                    let emitted_names: Vec<&str> =
                        to_emit.iter().map(|c| c.symbol_name.as_str()).collect();
                    match verify_olb_after_write(toolchain, &working_olb, &emitted_names, work_dir)
                    {
                        Ok(created_names) => {
                            let missing: Vec<String> = to_emit
                                .iter()
                                .map(|c| c.symbol_name.to_uppercase())
                                .filter(|n| !created_names.contains(n))
                                .collect();
                            if !missing.is_empty() {
                                let _ = fs::remove_file(&working_olb);
                                return Err(CommandError::new(
                                    "OLB_XML2OLB_FAILED",
                                    "Failed to compile OrCAD .olb library via XMATIC_XML2OLB.",
                                    format!(
                                        "{xml2olb_detail}; dbo_tcl_fallback_verify_missing={}",
                                        missing.join(", ")
                                    ),
                                ));
                            }
                        }
                        Err(verify_err) => {
                            let _ = fs::remove_file(&working_olb);
                            return Err(CommandError::new(
                                "OLB_XML2OLB_FAILED",
                                "Failed to compile OrCAD .olb library via XMATIC_XML2OLB.",
                                format!(
                                    "{xml2olb_detail}; dbo_tcl_fallback_verify_err={}",
                                    verify_err.detail
                                ),
                            ));
                        }
                    }
                }
                used_dbo_fallback = true;
            }
            Ok(()) => {
                rollback_olb_backup(direct_backup_path.as_deref(), target_olb);
                return Err(CommandError::new(
                    "OLB_XML2OLB_FAILED",
                    "Failed to compile OrCAD .olb library via XMATIC_XML2OLB.",
                    format!("{xml2olb_detail}; dbo_tcl_fallback=missing_output_olb"),
                ));
            }
            Err(dbo_err) => {
                rollback_olb_backup(direct_backup_path.as_deref(), target_olb);
                return Err(CommandError::new(
                    "OLB_XML2OLB_FAILED",
                    "Failed to compile OrCAD .olb library via XMATIC_XML2OLB.",
                    format!("{xml2olb_detail}; dbo_tcl_fallback={}", dbo_err.detail),
                ));
            }
        }
    }

    // Post-append integrity check (pure-Rust CFBF + Library + Packages Directory + newly written
    // Packages/* stream decode; falls back to DboSession via tclsh only if native parse fails).
    if is_existing_append {
        let emitted_names: Vec<&str> = to_emit.iter().map(|c| c.symbol_name.as_str()).collect();
        match verify_olb_after_write(toolchain, &working_olb, &emitted_names, work_dir) {
            Ok(after_names) => {
                let lost_existing: Vec<String> = if existing_list_verified {
                    existing_names
                        .iter()
                        .filter(|n| !after_names.contains(*n))
                        .cloned()
                        .collect()
                } else {
                    Vec::new()
                };
                if !lost_existing.is_empty() {
                    rollback_olb_backup(direct_backup_path.as_deref(), target_olb);
                    return Err(CommandError::new(
                        "OLB_APPEND_VERIFY_FAILED",
                        "追加后校验发现原库器件缺失，已自动回滚恢复原 .olb 文件。",
                        format!("Missing packages after append: {}", lost_existing.join(", ")),
                    ));
                }
                let missing_new: Vec<String> = to_emit
                    .iter()
                    .map(|c| c.symbol_name.to_uppercase())
                    .filter(|n| !after_names.contains(n))
                    .collect();
                if !missing_new.is_empty() {
                    warnings.push(format!(
                        "追加后未在目标 .olb 中检测到以下新器件（请检查 xml2olb.log）: {}",
                        missing_new.join(", ")
                    ));
                }
            }
            Err(verify_err) => {
                rollback_olb_backup(direct_backup_path.as_deref(), target_olb);
                return Err(CommandError::new(
                    "OLB_APPEND_VERIFY_FAILED",
                    "追加后的 .olb 无法通过 DboSession 校验，已自动回滚恢复原 .olb 文件。",
                    verify_err.detail,
                ));
            }
        }
    }

    // Commit verified staged .olb back to target_olb
    if use_staging {
        if target_olb.is_file() {
            ensure_olb_writable(target_olb)?;
        }
        let commit_backup = if is_existing_append {
            Some(create_olb_backups(target_olb, work_dir)?)
        } else {
            None
        };
        if let Err(err) = fs::copy(&working_olb, target_olb) {
            rollback_olb_backup(commit_backup.as_deref(), target_olb);
            return Err(CommandError::new(
                "OLB_WRITE_FAILED",
                "写入目标 .olb 文件失败，已保持原库不变。",
                format!("{}: {}", target_olb.display(), err),
            ));
        }
    }

    if !used_dbo_fallback && (log_text.contains("ERROR") || log_text.contains("Error")) {
        warnings.push(format!(
            "XMATIC_XML2OLB 日志包含提示，请检查生成结果: {}",
            log_text.lines().take(5).collect::<Vec<_>>().join(" | ")
        ));
    }

    for comp in to_emit {
        per_component_status.insert(
            comp.lcsc_code.clone(),
            if is_existing_append {
                "appended".to_string()
            } else {
                "created".to_string()
            },
        );
    }

    Ok(OlbBuildOutcome {
        olb_path: target_olb.to_path_buf(),
        per_component_status,
        warnings,
    })
}

fn create_olb_backups(target_olb: &Path, work_dir: &Path) -> CommandResult<PathBuf> {
    let rollback_bak = work_dir.join("rollback.olb.bak");
    fs::copy(target_olb, &rollback_bak).map_err(|e| {
        CommandError::new(
            "OLB_BACKUP_FAILED",
            "追加前备份已有 .olb 失败，已中止以避免破坏原库。",
            e.to_string(),
        )
    })?;
    let latest_bak = target_olb.with_extension("olb.bak");
    let _ = fs::copy(target_olb, &latest_bak);
    Ok(rollback_bak)
}

fn should_append_existing_olb(target_olb: &Path) -> bool {
    target_olb.is_file()
        && fs::metadata(target_olb)
            .map(|m| m.len() > 0)
            .unwrap_or(false)
}

fn is_tcl_safe_ascii_path(path: &Path) -> bool {
    let s = to_tcl_path(path);
    !s.is_empty()
        && s.is_ascii()
        && !s.bytes()
            .any(|b| matches!(b, b'"' | b'$' | b'[' | b']' | b';' | b'\r' | b'\n'))
}

// Note: OrCAD Capture isolates its working copy in `<stem>.OLBlck` even after a normal
// `PlaceNew` call (without any GUI library window open), leaving `<stem>.olb` writable on disk.
// Do NOT block on `.OLBlck` here; `library_place.tcl` safely syncs newly written packages into
// Capture's already-open `DboLib` via `DboLib::CopyPackageAll` without calling `RemoveLib`.
fn ensure_olb_writable(target_olb: &Path) -> CommandResult<()> {
    match OpenOptions::new().read(true).write(true).open(target_olb) {
        Ok(_) => Ok(()),
        Err(err) => {
            let is_locked = err.raw_os_error() == Some(32) || err.raw_os_error() == Some(33);
            if is_locked {
                Err(CommandError::new(
                    "OLB_FILE_LOCKED",
                    "目标 .olb 文件正被其他程序占用，请关闭占用进程或更换库名称。",
                    format!("{}: {}", target_olb.display(), err),
                ))
            } else {
                Err(CommandError::new(
                    "OLB_NOT_WRITABLE",
                    "目标 .olb 文件不可写，请检查文件权限或只读属性。",
                    format!("{}: {}", target_olb.display(), err),
                ))
            }
        }
    }
}

fn rollback_olb_backup(backup_path: Option<&Path>, target_olb: &Path) {
    if let Some(bak) = backup_path {
        if bak.is_file() {
            let _ = fs::copy(bak, target_olb);
        }
    }
}

pub(crate) fn list_existing_olb_packages(
    toolchain: &CaptureTclToolchain,
    target_olb: &Path,
    work_dir: &Path,
) -> CommandResult<BTreeSet<String>> {
    // Fast path (~1 ms, zero subprocess, Unicode-path safe): pure-Rust CFBF/OLB parser.
    if let Ok(names) = crate::sch_diff::olb::list_olb_package_names(target_olb) {
        return Ok(names);
    }
    // Safety fallback for exotic/encrypted/v1.x .olb formats: query via Cadence DboSession.
    list_existing_olb_packages_via_tcl(toolchain, target_olb, work_dir)
}

fn verify_olb_after_write(
    toolchain: &CaptureTclToolchain,
    target_olb: &Path,
    required_packages: &[&str],
    work_dir: &Path,
) -> CommandResult<BTreeSet<String>> {
    // Fast path (~1-5 ms, zero subprocess): validates CFBF, Library EOF, Packages Directory EOF,
    // and decodes each newly written Packages/* binary record (PartCell + LibraryPart + Package + Device).
    if let Ok(names) = crate::sch_diff::olb::verify_olb_integrity(target_olb, required_packages) {
        return Ok(names);
    }
    // Fallback to DboSession: if the file is truly corrupt, DboSession will also fail and trigger rollback.
    list_existing_olb_packages_via_tcl(toolchain, target_olb, work_dir)
}

fn list_existing_olb_packages_via_tcl(
    toolchain: &CaptureTclToolchain,
    target_olb: &Path,
    work_dir: &Path,
) -> CommandResult<BTreeSet<String>> {
    fs::create_dir_all(work_dir).map_err(|e| {
        CommandError::new(
            "OLB_LIST_SCRIPT_FAILED",
            "Failed to create OLB inspection work directory.",
            e.to_string(),
        )
    })?;
    let script_path = work_dir.join("list_olb_pkgs.tcl");
    let script = format!(
        "load \"{dll}\" DboTclWriteBasic\n\
         set lSession [DboTclHelper_sCreateSession]\n\
         set lLibName [DboTclHelper_sMakeCString \"{olb}\"]\n\
         set lStatus [DboState]\n\
         set lLib [$lSession GetLib $lLibName $lStatus]\n\
         if {{$lLib == \"NULL\" || $lLib == \"\"}} {{ puts stderr \"OPEN_LIB_FAILED\"; exit 2 }}\n\
         set iter [$lLib NewPackageNamesIter $lStatus]\n\
         set pName [DboTclHelper_sMakeCString]\n\
         set lStatus [$iter NextName $pName]\n\
         while {{[$lStatus Failed] != 1}} {{\n\
             puts \"PKG:[DboTclHelper_sGetConstCharPtr $pName]\"\n\
             set lStatus [$iter NextName $pName]\n\
         }}\n\
         delete_DboLibPackageNamesIter $iter\n\
         $lSession RemoveLib $lLib\n\
         DboTclHelper_sDeleteSession $lSession\n\
         exit 0\n",
        dll = to_tcl_path(&toolchain.db_dll),
        olb = to_tcl_path(target_olb),
    );
    fs::write(&script_path, script).map_err(|e| {
        CommandError::new(
            "OLB_LIST_SCRIPT_FAILED",
            "Failed to write OLB inspection script.",
            e.to_string(),
        )
    })?;

    let output = run_cadence_tclsh(toolchain, &script_path)?;
    if !output.status.success() {
        return Err(CommandError::new(
            "OLB_LIST_FAILED",
            "Failed to read existing OLB packages.",
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }

    let mut names = BTreeSet::new();
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        if let Some(pkg) = line.strip_prefix("PKG:") {
            let trimmed = pkg.trim();
            if !trimmed.is_empty() {
                names.insert(trimmed.to_uppercase());
            }
        }
    }
    Ok(names)
}

/// Checks whether any of the named multi-part packages in an existing `.olb` have
/// missing/empty device designators (e.g. legacy exports created with `alphabeticNumbering="2"`),
/// which breaks Capture's multi-part auto-advance placement.
fn find_broken_multipart_packages(
    toolchain: &CaptureTclToolchain,
    target_olb: &Path,
    candidate_names: &[&str],
    work_dir: &Path,
) -> CommandResult<BTreeSet<String>> {
    if candidate_names.is_empty() {
        return Ok(BTreeSet::new());
    }
    // Fast path (~1-3 ms, zero subprocess, Unicode-path safe): pure-Rust Package/Device decoder.
    if let Ok(broken) =
        crate::sch_diff::olb::find_broken_multipart_packages(target_olb, candidate_names)
    {
        return Ok(broken);
    }
    // Safety fallback for v2.0 / encrypted / exotic .olb libraries.
    find_broken_multipart_packages_via_tcl(toolchain, target_olb, candidate_names, work_dir)
}

fn find_broken_multipart_packages_via_tcl(
    toolchain: &CaptureTclToolchain,
    target_olb: &Path,
    candidate_names: &[&str],
    work_dir: &Path,
) -> CommandResult<BTreeSet<String>> {
    if candidate_names.is_empty() {
        return Ok(BTreeSet::new());
    }
    fs::create_dir_all(work_dir).map_err(|e| {
        CommandError::new(
            "OLB_INSPECT_SCRIPT_FAILED",
            "Failed to create OLB inspection work directory.",
            e.to_string(),
        )
    })?;

    let mut script = String::new();
    let _ = writeln!(
        script,
        "load \"{}\" DboTclWriteBasic",
        escape_tcl_quoted(&to_tcl_path(&toolchain.db_dll))
    );
    let _ = writeln!(script, "set lSession [DboTclHelper_sCreateSession]");
    let _ = writeln!(
        script,
        "set lLibName [DboTclHelper_sMakeCString \"{}\"]",
        escape_tcl_quoted(&to_tcl_path(target_olb))
    );
    let _ = writeln!(script, "set lStatus [DboState]");
    let _ = writeln!(script, "set lLib [$lSession GetLib $lLibName $lStatus]");
    let _ = writeln!(
        script,
        "if {{$lLib eq \"NULL\" || $lLib eq \"\"}} {{ exit 2 }}"
    );
    for name in candidate_names {
        let esc = escape_tcl_quoted(name);
        let _ = writeln!(
            script,
            "set pPkg [$lLib GetPackage [DboTclHelper_sMakeCString \"{esc}\"] $lStatus]"
        );
        let _ = writeln!(script, "if {{$pPkg ne \"NULL\" && $pPkg ne \"\"}} {{");
        let _ = writeln!(script, "    set iter [$pPkg NewDevicesIter $lStatus]");
        let _ = writeln!(script, "    set dev [$iter NextDevice $lStatus]");
        let _ = writeln!(script, "    set count 0; set emptyCount 0");
        let _ = writeln!(script, "    while {{$dev ne \"NULL\" && $dev ne \"\"}} {{");
        let _ = writeln!(script, "        incr count");
        let _ = writeln!(script, "        set cs [DboTclHelper_sMakeCString]");
        let _ = writeln!(script, "        $dev GetDesignator $cs");
        let _ = writeln!(
            script,
            "        if {{[string trim [DboTclHelper_sGetConstCharPtr $cs]] eq \"\"}} {{ incr emptyCount }}"
        );
        let _ = writeln!(script, "        set dev [$iter NextDevice $lStatus]");
        let _ = writeln!(script, "    }}");
        let _ = writeln!(script, "    delete_DboPackageDevicesIter $iter");
        let _ = writeln!(
            script,
            "    if {{$count > 1 && $emptyCount > 0}} {{ puts \"BROKEN:{esc}\" }}"
        );
        let _ = writeln!(script, "}}");
    }
    let _ = writeln!(script, "$lSession RemoveLib $lLib");
    let _ = writeln!(script, "DboTclHelper_sDeleteSession $lSession");
    let _ = writeln!(script, "exit 0");

    let script_path = work_dir.join("check_multipart_olb.tcl");
    fs::write(&script_path, script).map_err(|e| {
        CommandError::new(
            "OLB_INSPECT_SCRIPT_FAILED",
            "Failed to write multi-part inspection script.",
            e.to_string(),
        )
    })?;

    let output = run_cadence_tclsh(toolchain, &script_path)?;
    if !output.status.success() {
        return Ok(BTreeSet::new());
    }

    let mut broken = BTreeSet::new();
    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        if let Some(pkg) = line.strip_prefix("BROKEN:") {
            let trimmed = pkg.trim();
            if !trimmed.is_empty() {
                broken.insert(trimmed.to_uppercase());
            }
        }
    }
    Ok(broken)
}

fn run_cadence_tclsh(
    toolchain: &CaptureTclToolchain,
    script_path: &Path,
) -> CommandResult<std::process::Output> {
    let mut cmd = Command::new(&toolchain.tclsh_exe);
    cmd.arg(script_path);
    crate::system::apply_cadence_process_env(&mut cmd, &toolchain.cadence_root);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.output().map_err(|e| {
        CommandError::new(
            "OLB_TCLSH_EXEC_FAILED",
            "Failed to execute Cadence tclsh.",
            format!("{}: {}", toolchain.tclsh_exe.display(), e),
        )
    })
}

fn build_olb_via_dbo_tcl(
    toolchain: &CaptureTclToolchain,
    working_olb: &Path,
    components: &[&LcscComponentIr],
    is_existing_append: bool,
    work_dir: &Path,
) -> CommandResult<()> {
    fs::create_dir_all(work_dir).map_err(|e| {
        CommandError::new(
            "OLB_DBO_TCL_WRITE_FAILED",
            "Failed to create direct DboTclWriteBasic work directory.",
            e.to_string(),
        )
    })?;
    let script = generate_dbo_tcl_script(
        &toolchain.db_dll,
        working_olb,
        components,
        is_existing_append,
    );
    let script_path = work_dir.join("build_olb_dbo.tcl");
    fs::write(&script_path, script).map_err(|e| {
        CommandError::new(
            "OLB_DBO_TCL_WRITE_FAILED",
            "Failed to write direct DboTclWriteBasic script.",
            e.to_string(),
        )
    })?;

    let output = run_cadence_tclsh(toolchain, &script_path)?;
    let stdout_text = String::from_utf8_lossy(&output.stdout);
    let stderr_text = String::from_utf8_lossy(&output.stderr);
    if !output.status.success() {
        return Err(CommandError::new(
            "OLB_DBO_TCL_FAILED",
            "Direct DboTclWriteBasic OLB build failed.",
            format!(
                "exit={:?}; stdout={}; stderr={}",
                output.status.code(),
                stdout_text.trim(),
                stderr_text.trim()
            ),
        ));
    }
    Ok(())
}

/// Generates a pure Tcl 8.4-compatible `DboTclWriteBasic` script that writes OrCAD `.olb`
/// packages directly without invoking `XMATIC_XML2OLB`. All strings are ASCII-escaped via
/// `\uXXXX` so Chinese Windows codepages and Tcl 8.4 (SPB 16.6) never corrupt Unicode text.
pub(crate) fn generate_dbo_tcl_script(
    db_dll: &Path,
    working_olb: &Path,
    components: &[&LcscComponentIr],
    is_existing_append: bool,
) -> String {
    let mut s = String::with_capacity(components.len() * 4096 + 2048);

    let _ = writeln!(
        s,
        "set rc [catch {{load \"{}\" DboTclWriteBasic}} loadErr]",
        escape_tcl_quoted(&to_tcl_path(db_dll))
    );
    let _ = writeln!(
        s,
        "if {{$rc != 0}} {{ puts stderr \"LOAD_ERR: $loadErr\"; exit 2 }}"
    );
    s.push_str(
        r#"
proc bf_check {st ctx} {
    if {$st ne "" && $st ne "NULL"} {
        set failed 0
        catch {set failed [$st Failed]}
        if {$failed == 1} {
            set msg ""
            catch {set msg [DboTclHelper_sGetConstCharPtr [$st AsString]]}
            puts stderr "DBO_ERR($ctx): $msg"
            exit 6
        }
    }
}
proc bf_add_display_prop {sym st name x y dispType font} {
    set pName [DboTclHelper_sMakeCString $name]
    set pLoc [DboTclHelper_sMakeCPoint $x $y]
    set prop [$sym NewDisplayProp $st $pName $pLoc 0 $font 48]
    bf_check $st "NewDisplayProp:$name"
    catch {$prop SetHorizontalTextJustification 0}
    catch {$prop SetFont $font}
    catch {$prop SetColor 48}
    catch {$prop SetDisplayType $dispType}
}
proc bf_add_user_prop {sym st name val} {
    if {$val eq ""} { return }
    set pName [DboTclHelper_sMakeCString $name]
    set pVal [DboTclHelper_sMakeCString $val]
    $sym NewUserProp $pName $pVal $st
    bf_check $st "NewUserProp:$name"
}
proc bf_add_box {sym st x1 y1 x2 y2 fillStyle} {
    set pUL [DboTclHelper_sMakeCPoint $x1 $y1]
    set pLR [DboTclHelper_sMakeCPoint $x2 $y2]
    $sym NewBox $st $pUL $pLR 0 0 $fillStyle 0
    bf_check $st "NewBox"
}
proc bf_add_line {sym st x1 y1 x2 y2} {
    set pS [DboTclHelper_sMakeCPoint $x1 $y1]
    set pE [DboTclHelper_sMakeCPoint $x2 $y2]
    $sym NewLine $st $pS $pE 0 0
    bf_check $st "NewLine"
}
proc bf_add_ellipse {sym st x1 y1 x2 y2 fillStyle} {
    set pBBox [DboTclHelper_sMakeCRect $x1 $y1 $x2 $y2]
    $sym NewEllipse $st $pBBox 0 0 $fillStyle 0
    bf_check $st "NewEllipse"
}
proc bf_add_arc {sym st x1 y1 x2 y2 sx sy ex ey} {
    set pBBox [DboTclHelper_sMakeCRect $x1 $y1 $x2 $y2]
    set pS [DboTclHelper_sMakeCPoint $sx $sy]
    set pE [DboTclHelper_sMakeCPoint $ex $ey]
    $sym NewArc $st $pBBox $pS $pE 0 0
    bf_check $st "NewArc"
}
proc bf_add_text {sym st text x y x2 y1 font} {
    set pTxt [DboTclHelper_sMakeCString $text]
    set pBBox [DboTclHelper_sMakeCRect $x $y1 $x2 $y]
    set pLoc [DboTclHelper_sMakeCPoint $x $y]
    set ct [$sym NewCommentText $st $pTxt $pBBox $pLoc $font]
    bf_check $st "NewCommentText"
    catch {$ct SetHorizontalTextJustification 0}
    catch {$ct SetFont $font}
}
proc bf_add_pin {sym st name elecType sx sy hx hy vis pos isLong isClk isDot numVis} {
    set pName [DboTclHelper_sMakeCString $name]
    set pStart [DboTclHelper_sMakeCPoint $sx $sy]
    set pHot [DboTclHelper_sMakeCPoint $hx $hy]
    set pin [$sym NewSymbolPinScalar $st $pName $elecType $pStart $pHot $vis $pos]
    bf_check $st "NewSymbolPinScalar:$name"
    set st2 [$pin SetIsLong $isLong]
    bf_check $st2 "SetIsLong"
    set st2 [$pin SetIsClock $isClk]
    bf_check $st2 "SetIsClock"
    set st2 [$pin SetIsDot $isDot]
    bf_check $st2 "SetIsDot"
    catch {$pin SetIsLeftPointing 0}
    catch {$pin SetIsRightPointing 0}
    catch {$pin SetIsNetStyle 0}
    catch {$pin SetIsNoConnect 0}
    catch {$pin SetIsGlobal 0}
    catch {$pin SetIsNumberVisible $numVis}
    set pOrdName [DboTclHelper_sMakeCString "Order"]
    set pOrdVal [DboTclHelper_sMakeCString "$pos"]
    catch {$pin NewUserProp $pOrdName $pOrdVal $st}
}
proc bf_add_pin_num {dev pinNum pos} {
    set pNum [DboTclHelper_sMakeCString $pinNum]
    set pPos [DboTclHelper_sMakeInt $pos]
    set st [$dev NewPinNumber $pNum $pPos]
    bf_check $st "NewPinNumber:$pinNum"
}

set mSession [DboTclHelper_sCreateSession]
set mStatus [DboState]
set probeSt [DboState]
set pDefaultFont [DboTclHelper_sMakeLOGFONT "Arial" -9 4 0 0 400 0 0 0 0 7 0 1 16]
"#,
    );

    let _ = writeln!(
        s,
        "set lLibPath [DboTclHelper_sMakeCString \"{}\"]",
        escape_tcl_quoted(&to_tcl_path(working_olb))
    );
    if is_existing_append {
        let _ = writeln!(s, "set mLib [$mSession GetLib $lLibPath $mStatus]");
        let _ = writeln!(
            s,
            "if {{$mLib eq \"\" || $mLib eq \"NULL\"}} {{ puts stderr \"DBO_ERR(GetLib): failed to open existing library\"; exit 6 }}"
        );
    } else {
        let _ = writeln!(s, "set mLib [$mSession CreateLib $lLibPath $mStatus]");
        let _ = writeln!(s, "bf_check $mStatus \"CreateLib\"");
        let _ = writeln!(
            s,
            "if {{$mLib eq \"\" || $mLib eq \"NULL\"}} {{ puts stderr \"DBO_ERR(CreateLib): null library handle\"; exit 6 }}"
        );
    }

    for comp in components {
        let unit_count = comp.symbol.units.len();
        let pkg_name = escape_tcl_quoted(&comp.symbol_name);
        let refdes = escape_tcl_quoted(&comp.refdes_prefix);
        let footprint = escape_tcl_quoted(&comp.footprint_name);
        let part_val = escape_tcl_quoted(&comp.mpn);

        let _ = writeln!(
            s,
            "set lPackageName [DboTclHelper_sMakeCString \"{pkg_name}\"]"
        );
        let _ = writeln!(s, "set oldPkg [$mLib GetPackage $lPackageName $probeSt]");
        let _ = writeln!(
            s,
            "if {{$oldPkg ne \"\" && $oldPkg ne \"NULL\"}} {{ catch {{$mLib DeletePackageAll $oldPkg}}; catch {{$mLib MarkModified}} }}"
        );
        let _ = writeln!(
            s,
            "set mPackage [$mLib NewPackage $lPackageName $mStatus]"
        );
        let _ = writeln!(s, "bf_check $mStatus \"NewPackage:{pkg_name}\"");
        let _ = writeln!(
            s,
            "set lRefDesPrefix [DboTclHelper_sMakeCString \"{refdes}\"]"
        );
        let _ = writeln!(
            s,
            "set mStatus [$mPackage SetReferenceTemplate $lRefDesPrefix]"
        );
        let _ = writeln!(s, "bf_check $mStatus \"SetReferenceTemplate\"");
        let _ = writeln!(s, "set lPCBLib [DboTclHelper_sMakeCString \"\"]");
        let _ = writeln!(s, "set mStatus [$mPackage SetPCBLib $lPCBLib]");
        let _ = writeln!(s, "bf_check $mStatus \"SetPCBLib\"");
        let _ = writeln!(
            s,
            "set lPCBFootprint [DboTclHelper_sMakeCString \"{footprint}\"]"
        );
        let _ = writeln!(
            s,
            "set mStatus [$mPackage SetPCBFootprint $lPCBFootprint]"
        );
        let _ = writeln!(s, "bf_check $mStatus \"SetPCBFootprint\"");
        let _ = writeln!(
            s,
            "set lPartVal [DboTclHelper_sMakeCString \"{part_val}\"]"
        );

        for (idx, unit) in comp.symbol.units.iter().enumerate() {
            let cell_name = olb_xml::unit_cell_name(&comp.symbol_name, unit, unit_count);
            let cell_name_esc = escape_tcl_quoted(&cell_name);
            let part_name_esc = escape_tcl_quoted(&format!("{cell_name}.Normal"));
            let [bx1, by1, bx2, by2] = unit.bbox_mil10;
            let (rx1, rx2) = if bx1 <= bx2 { (bx1, bx2) } else { (bx2, bx1) };
            let (ry1, ry2) = if by1 <= by2 { (by1, by2) } else { (by2, by1) };
            let (prop_x, ref_y, val_y) = olb_xml::unit_display_prop_positions(unit);
            let pin_names_vis =
                if unit.pins.is_empty() || unit.pins.iter().any(|p| p.name_visible) {
                    1
                } else {
                    0
                };

            let _ = writeln!(
                s,
                "set mCellName [DboTclHelper_sMakeCString \"{cell_name_esc}\"]"
            );
            let _ = writeln!(
                s,
                "set lPartName [DboTclHelper_sMakeCString \"{part_name_esc}\"]"
            );
            let _ = writeln!(s, "set oldCell [$mLib GetCell $mCellName $probeSt]");
            let _ = writeln!(
                s,
                "if {{$oldCell ne \"\" && $oldCell ne \"NULL\"}} {{ catch {{$mLib DeleteCell $oldCell}} }}"
            );
            let _ = writeln!(s, "set oldPart [$mLib GetPart $lPartName $probeSt]");
            let _ = writeln!(
                s,
                "if {{$oldPart ne \"\" && $oldPart ne \"NULL\"}} {{ catch {{$mLib DeletePart $oldPart}} }}"
            );
            let _ = writeln!(s, "set mCell [$mLib NewCell $mCellName $mStatus]");
            let _ = writeln!(s, "bf_check $mStatus \"NewCell:{cell_name_esc}\"");
            let _ = writeln!(s, "set mSymbol [$mLib NewPart $lPartName $mStatus]");
            let _ = writeln!(s, "bf_check $mStatus \"NewPart:{part_name_esc}\"");
            let _ = writeln!(s, "set lLibPart [DboSymbolToDboLibPart $mSymbol]");
            let _ = writeln!(s, "set mStatus [$mCell AddPart $mSymbol]");
            let _ = writeln!(s, "bf_check $mStatus \"AddPart\"");
            let _ = writeln!(
                s,
                "set pRect [DboTclHelper_sMakeCRect {rx1} {ry1} {rx2} {ry2}]"
            );
            let _ = writeln!(s, "set mStatus [$mSymbol SetBoundingBox $pRect]");
            let _ = writeln!(s, "bf_check $mStatus \"SetBoundingBox\"");
            let _ = writeln!(s, "set mStatus [$mSymbol SetReference $lRefDesPrefix]");
            let _ = writeln!(s, "bf_check $mStatus \"SetReference\"");
            let _ = writeln!(s, "$lLibPart SetCellPtr $mCell");
            let _ = writeln!(s, "$lLibPart SetPackagePtr $mPackage");

            let _ = writeln!(
                s,
                "bf_add_display_prop $mSymbol $mStatus \"Part Reference\" {prop_x} {ref_y} 1 $pDefaultFont"
            );
            let _ = writeln!(
                s,
                "bf_add_display_prop $mSymbol $mStatus \"Value\" {prop_x} {val_y} 1 $pDefaultFont"
            );

            for (prop_name, prop_val) in [
                ("LCSC", comp.lcsc_code.as_str()),
                ("MPN", comp.mpn.as_str()),
                ("Manufacturer", comp.manufacturer.as_str()),
                ("PCB Footprint", comp.footprint_name.as_str()),
                ("Datasheet", comp.datasheet_url.as_str()),
                ("Description", comp.description.as_str()),
                ("Source", "JLCEDA/EasyEDA"),
            ] {
                let trimmed = prop_val.trim();
                if !trimmed.is_empty() {
                    let _ = writeln!(
                        s,
                        "bf_add_user_prop $mSymbol $mStatus \"{}\" \"{}\"",
                        escape_tcl_quoted(prop_name),
                        escape_tcl_quoted(trimmed)
                    );
                }
            }

            let _ = writeln!(s, "set mStatus [$mSymbol SetColor 48]");
            let _ = writeln!(s, "bf_check $mStatus \"SetColor\"");
            let _ = writeln!(s, "set mStatus [$lLibPart SetPinNumbersAreVisible 1]");
            let _ = writeln!(s, "bf_check $mStatus \"SetPinNumbersAreVisible\"");
            let _ = writeln!(s, "set mStatus [$lLibPart SetPinNamesAreRotated 1]");
            let _ = writeln!(s, "bf_check $mStatus \"SetPinNamesAreRotated\"");
            let _ = writeln!(
                s,
                "set mStatus [$lLibPart SetPinNamesAreVisible {pin_names_vis}]"
            );
            let _ = writeln!(s, "bf_check $mStatus \"SetPinNamesAreVisible\"");
            let _ = writeln!(s, "set mStatus [$lLibPart SetPartValue $lPartVal]");
            let _ = writeln!(s, "bf_check $mStatus \"SetPartValue\"");
            let _ = writeln!(s, "set mStatus [$lLibPart SetReference $lRefDesPrefix]");
            let _ = writeln!(s, "bf_check $mStatus \"SetReference\"");

            for graphic in &unit.graphics {
                match graphic {
                    SymbolGraphic::Rect {
                        x1,
                        y1,
                        x2,
                        y2,
                        filled: _,
                    } => {
                        let (gx1, gx2) = if x1 <= x2 { (*x1, *x2) } else { (*x2, *x1) };
                        let (gy1, gy2) = if y1 <= y2 { (*y1, *y2) } else { (*y2, *y1) };
                        // Always keep schematic body rectangles hollow (1 = None) to match olb_xml.rs
                        let _ = writeln!(
                            s,
                            "bf_add_box $mSymbol $mStatus {gx1} {gy1} {gx2} {gy2} 1"
                        );
                    }
                    SymbolGraphic::Line { x1, y1, x2, y2 } => {
                        let _ = writeln!(
                            s,
                            "bf_add_line $mSymbol $mStatus {x1} {y1} {x2} {y2}"
                        );
                    }
                    SymbolGraphic::Polyline { points } => {
                        if points.len() >= 2 {
                            let _ = writeln!(s, "set mPoly [$mSymbol NewPolyline $mStatus 0 0]");
                            let _ = writeln!(s, "bf_check $mStatus \"NewPolyline\"");
                            for p in points {
                                let _ = writeln!(
                                    s,
                                    "set mStatus [$mPoly NewPoint [DboTclHelper_sMakeCPoint {} {}]]",
                                    p[0], p[1]
                                );
                                let _ = writeln!(s, "bf_check $mStatus \"PolylinePoint\"");
                            }
                        }
                    }
                    SymbolGraphic::Polygon { points, filled } => {
                        if points.len() >= 3 {
                            let fill_style = if *filled { 0 } else { 1 };
                            let _ = writeln!(
                                s,
                                "set mPoly [$mSymbol NewPolygon $mStatus 0 0 {fill_style} 0]"
                            );
                            let _ = writeln!(s, "bf_check $mStatus \"NewPolygon\"");
                            for p in points {
                                let _ = writeln!(
                                    s,
                                    "set mStatus [$mPoly NewPoint [DboTclHelper_sMakeCPoint {} {}]]",
                                    p[0], p[1]
                                );
                                let _ = writeln!(s, "bf_check $mStatus \"PolygonPoint\"");
                            }
                        }
                    }
                    SymbolGraphic::Ellipse {
                        x1,
                        y1,
                        x2,
                        y2,
                        filled,
                    } => {
                        let (gx1, gx2) = if x1 <= x2 { (*x1, *x2) } else { (*x2, *x1) };
                        let (gy1, gy2) = if y1 <= y2 { (*y1, *y2) } else { (*y2, *y1) };
                        let fill_style = if *filled { 0 } else { 1 };
                        let _ = writeln!(
                            s,
                            "bf_add_ellipse $mSymbol $mStatus {gx1} {gy1} {gx2} {gy2} {fill_style}"
                        );
                    }
                    SymbolGraphic::Arc {
                        x1,
                        y1,
                        x2,
                        y2,
                        start_x,
                        start_y,
                        end_x,
                        end_y,
                    } => {
                        let (gx1, gx2) = if x1 <= x2 { (*x1, *x2) } else { (*x2, *x1) };
                        let (gy1, gy2) = if y1 <= y2 { (*y1, *y2) } else { (*y2, *y1) };
                        let _ = writeln!(
                            s,
                            "bf_add_arc $mSymbol $mStatus {gx1} {gy1} {gx2} {gy2} {start_x} {start_y} {end_x} {end_y}"
                        );
                    }
                    SymbolGraphic::Text { x, y, text } => {
                        let w = (text.chars().count() as i32 * 6).max(20);
                        let _ = writeln!(
                            s,
                            "bf_add_text $mSymbol $mStatus \"{}\" {x} {y} {} {} $pDefaultFont",
                            escape_tcl_quoted(text),
                            x + w,
                            y - 10
                        );
                    }
                }
            }

            for (pos, pin) in unit.pins.iter().enumerate() {
                let is_long = olb_xml::pin_is_long(pin);
                let vis = if pin.visible { 1 } else { 0 };
                let clk = if pin.is_clock { 1 } else { 0 };
                let dot = if pin.is_inverted { 1 } else { 0 };
                let num_vis = if pin.number_visible { 1 } else { 0 };
                let _ = writeln!(
                    s,
                    "bf_add_pin $mSymbol $mStatus \"{}\" {} {} {} {} {} {vis} {pos} {is_long} {clk} {dot} {num_vis}",
                    escape_tcl_quoted(&pin.name),
                    pin.electrical_type,
                    pin.start_x,
                    pin.start_y,
                    pin.hot_x,
                    pin.hot_y
                );
            }

            let _ = writeln!(s, "set mStatus [$mLib SavePart $lLibPart]");
            let _ = writeln!(s, "bf_check $mStatus \"SavePart:{part_name_esc}\"");

            let designator = olb_xml::unit_device_designator(idx, unit_count);
            let _ = writeln!(
                s,
                "set lDesignator [DboTclHelper_sMakeCString \"{}\"]",
                escape_tcl_quoted(&designator)
            );
            let _ = writeln!(
                s,
                "set mDevice [$mPackage NewDevice $lDesignator {idx} $mCell $mStatus]"
            );
            let _ = writeln!(s, "bf_check $mStatus \"NewDevice:{idx}\"");

            for (pos, pin) in unit.pins.iter().enumerate() {
                let _ = writeln!(
                    s,
                    "bf_add_pin_num $mDevice \"{}\" {pos}",
                    escape_tcl_quoted(&pin.number)
                );
            }
        }

        let _ = writeln!(s, "set mStatus [$mLib SavePackageAll $mPackage]");
        let _ = writeln!(s, "bf_check $mStatus \"SavePackageAll:{pkg_name}\"");
    }

    let _ = writeln!(s, "set mStatus [$mSession SaveLib $mLib]");
    let _ = writeln!(s, "bf_check $mStatus \"SaveLib\"");
    let _ = writeln!(s, "DboTclHelper_sDeleteSession $mSession");
    let _ = writeln!(s, "exit 0");
    s
}

fn escape_tcl_quoted(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '$' => out.push_str("\\$"),
            '[' => out.push_str("\\["),
            ']' => out.push_str("\\]"),
            c if c.is_control() => out.push(' '),
            c if (c as u32) <= 0x7E => out.push(c),
            c if (c as u32) <= 0xFFFF => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            _ => out.push(' '),
        }
    }
    out
}

fn to_tcl_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lcsc::ir::{
        FootprintDimensions, FootprintIr, SymbolGraphic, SymbolIr, SymbolPinIr, SymbolUnitIr,
    };
    use std::time::{SystemTime, UNIX_EPOCH};

    fn sample_symbol_component(code: &str, name: &str) -> LcscComponentIr {
        LcscComponentIr {
            lcsc_code: code.to_string(),
            mpn: name.to_string(),
            manufacturer: "TestVendor".to_string(),
            description: format!("Sample {name}"),
            package_raw: "QFP-48".to_string(),
            footprint_name: "QFP-48".to_string(),
            symbol_name: name.to_string(),
            refdes_prefix: "U".to_string(),
            thumb_url: String::new(),
            product_image_url: String::new(),
            datasheet_url: String::new(),
            product_url: String::new(),
            price: None,
            stock: None,
            symbol: SymbolIr {
                is_heterogeneous: false,
                units: vec![SymbolUnitIr {
                    unit_index: 0,
                    unit_label: "A".to_string(),
                    bbox_mil10: [0, 0, 100, 100],
                    graphics: vec![SymbolGraphic::Rect {
                        x1: 0,
                        y1: 0,
                        x2: 100,
                        y2: 100,
                        filled: false,
                    }],
                    pins: vec![SymbolPinIr {
                        number: "1".to_string(),
                        name: "VDD".to_string(),
                        original_number: None,
                        hot_x: -30,
                        hot_y: 10,
                        start_x: 0,
                        start_y: 10,
                        side: "left".to_string(),
                        electrical_type: 7,
                        visible: true,
                        name_visible: true,
                        number_visible: true,
                        is_clock: false,
                        is_inverted: false,
                    }],
                }],
            },
            footprint: FootprintIr {
                origin_x_mm: 0.0,
                origin_y_mm: 0.0,
                pads: vec![],
                holes: vec![],
                graphics: vec![],
                dimensions: FootprintDimensions::default(),
            },
            step_model: None,
            repairs: vec![],
            source_attribution: String::new(),
        }
    }

    fn fake_pe_bytes(machine: u16) -> Vec<u8> {
        let mut buf = vec![0u8; 0x88];
        buf[0] = b'M';
        buf[1] = b'Z';
        buf[60..64].copy_from_slice(&0x80u32.to_le_bytes());
        buf[0x80..0x84].copy_from_slice(b"PE\0\0");
        buf[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
        buf
    }

    #[test]
    fn locates_spb_166_tcl84_toolchain_with_32bit_dll() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olb166-test-{stamp}"));
        let tclsh84 = root
            .join("tools")
            .join("tcltk")
            .join("8.4")
            .join("bin")
            .join("tclsh84.exe");
        let db_dll = root.join("tools").join("capture").join("orDb_Dll_Tcl.dll");
        let xsd = root
            .join("tools")
            .join("capture")
            .join("tclscripts")
            .join("capDB")
            .join("olb.xsd");

        fs::create_dir_all(tclsh84.parent().unwrap()).unwrap();
        fs::create_dir_all(db_dll.parent().unwrap()).unwrap();
        fs::create_dir_all(xsd.parent().unwrap()).unwrap();
        fs::write(&tclsh84, fake_pe_bytes(0x014c)).unwrap();
        fs::write(&db_dll, fake_pe_bytes(0x014c)).unwrap();
        fs::write(&xsd, b"<schema/>").unwrap();

        let tc = locate_capture_tcl_toolchain(&root).expect("should locate SPB 16.6 toolchain");
        assert_eq!(tc.tclsh_exe, tclsh84);
        assert_eq!(tc.db_dll, db_dll);
        assert_eq!(tc.xsd_path, Some(xsd));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn matches_pe_bitness_when_mixed_tclsh_binaries_exist() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olb-arch-test-{stamp}"));
        let tclsh64 = root.join("tools").join("bin").join("tclsh.exe");
        let tclsh32 = root
            .join("tools")
            .join("tcltk")
            .join("8.4")
            .join("bin")
            .join("tclsh84.exe");
        let dll32 = root.join("tools").join("capture").join("orDb_Dll_Tcl.dll");

        fs::create_dir_all(tclsh64.parent().unwrap()).unwrap();
        fs::create_dir_all(tclsh32.parent().unwrap()).unwrap();
        fs::create_dir_all(dll32.parent().unwrap()).unwrap();
        fs::write(&tclsh64, fake_pe_bytes(0x8664)).unwrap();
        fs::write(&tclsh32, fake_pe_bytes(0x014c)).unwrap();
        fs::write(&dll32, fake_pe_bytes(0x014c)).unwrap();

        let tc = locate_capture_tcl_toolchain(&root).expect("should pair x86 tclsh84 with x86 dll");
        assert_eq!(tc.tclsh_exe, tclsh32);
        assert_eq!(tc.db_dll, dll32);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_existing_nonempty_olb_for_append() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olb-exists-{stamp}"));
        fs::create_dir_all(&root).unwrap();

        let missing = root.join("missing.olb");
        assert!(!should_append_existing_olb(&missing));

        let empty = root.join("empty.olb");
        fs::write(&empty, b"").unwrap();
        assert!(!should_append_existing_olb(&empty));

        let populated = root.join("populated.olb");
        fs::write(&populated, b"OLB_DATA").unwrap();
        assert!(should_append_existing_olb(&populated));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tcl_safe_ascii_path_rejects_non_ascii_and_metachars() {
        assert!(is_tcl_safe_ascii_path(Path::new(r"C:\Temp\boomflow_olb\working.olb")));
        assert!(!is_tcl_safe_ascii_path(Path::new(r"D:\封装库\JLC.olb")));
        assert!(!is_tcl_safe_ascii_path(Path::new(r"C:\Temp\a[1]\test.olb")));
        assert!(!is_tcl_safe_ascii_path(Path::new(r"C:\Temp\$HOME\test.olb")));
    }

    #[cfg(windows)]
    #[test]
    fn allows_olb_write_when_capture_holds_olblck_but_blocks_direct_olb_lock() {
        use std::os::windows::fs::OpenOptionsExt;

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olblck-test-{stamp}"));
        fs::create_dir_all(&root).unwrap();

        let olb = root.join("JLC-LIB-TEST.olb");
        let lck = root.join("JLC-LIB-TEST.OLBlck");
        fs::write(&olb, b"OLB_CONTENT").unwrap();
        fs::write(&lck, b"CAPTURE_LOCK").unwrap();

        // Capture's PlaceNew locks `<stem>.OLBlck` even when no GUI window is open;
        // `.olb` writes must stay allowed so library_place.tcl can sync via CopyPackageAll.
        let lck_guard = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&lck)
            .expect("open exclusive lock on .OLBlck");
        assert!(ensure_olb_writable(&olb).is_ok());
        drop(lck_guard);

        // Direct exclusive OS lock on the `.olb` file itself still returns OLB_FILE_LOCKED.
        let olb_guard = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(&olb)
            .expect("open exclusive lock on .olb");
        let err = ensure_olb_writable(&olb).expect_err("direct .olb lock must block overwrite");
        assert_eq!(err.code, "OLB_FILE_LOCKED");

        drop(olb_guard);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dbo_tcl_script_escapes_unicode_and_assigns_multi_part_designators() {
        let mut comp = sample_symbol_component("C23922", "STM32F030C8T6");
        comp.manufacturer = "ST(意法半导体)".to_string();
        comp.description = "ARM \"Cortex\" $M0 [48MHz]".to_string();
        let mut unit_b = comp.symbol.units[0].clone();
        unit_b.unit_index = 1;
        unit_b.unit_label = "B".to_string();
        unit_b.pins[0].number = "24".to_string();
        unit_b.pins[0].name = "VDD_2".to_string();
        comp.symbol.is_heterogeneous = true;
        comp.symbol.units.push(unit_b);

        let script = generate_dbo_tcl_script(
            Path::new(r"C:\Cadence\SPB_16.6\tools\capture\orDb_Dll_Tcl.dll"),
            Path::new(r"C:\Temp\working.olb"),
            &[&comp],
            false,
        );
        assert!(script.is_ascii(), "Generated Tcl must be pure ASCII for Tcl 8.4");
        assert!(script.contains(r#"ST(\u610f\u6cd5\u534a\u5bfc\u4f53)"#));
        assert!(script.contains(r#"ARM \"Cortex\" \$M0 \[48MHz\]"#));
        assert!(script.contains(r#"set mCellName [DboTclHelper_sMakeCString "STM32F030C8T6_A"]"#));
        assert!(script.contains(r#"set mCellName [DboTclHelper_sMakeCString "STM32F030C8T6_B"]"#));
        assert!(script.contains(r#"set lDesignator [DboTclHelper_sMakeCString "A"]"#));
        assert!(script.contains(r#"set lDesignator [DboTclHelper_sMakeCString "B"]"#));
        assert!(script.contains(r#"NewDevice $lDesignator 0 $mCell $mStatus"#));
        assert!(script.contains(r#"NewDevice $lDesignator 1 $mCell $mStatus"#));
    }

    #[test]
    #[ignore = "Requires local Cadence SPB 17.2"]
    fn compiles_multipart_via_xml2olb_and_dbo_tcl_with_valid_device_designators_on_spb_172() {
        let cadence_root = Path::new(r"D:\Cadence\SPB_17.2");
        let tc = locate_capture_tcl_toolchain(cadence_root).expect("SPB 17.2 Tcl toolchain");

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olb-multipart-{stamp}"));
        fs::create_dir_all(&root).unwrap();

        let mut c23922 = sample_symbol_component("C23922", "STM32F030C8T6");
        c23922.manufacturer = "ST(意法半导体)".to_string();
        let mut unit_b = c23922.symbol.units[0].clone();
        unit_b.unit_index = 1;
        unit_b.unit_label = "B".to_string();
        unit_b.pins[0].number = "24".to_string();
        unit_b.pins[0].name = "VDD_PWR".to_string();
        c23922.symbol.is_heterogeneous = true;
        c23922.symbol.units.push(unit_b);

        // 1) Normal XMATIC_XML2OLB path
        let xml_olb = root.join("via_xml.olb");
        build_or_append_olb(
            &tc,
            &xml_olb,
            &[c23922.clone()],
            false,
            "overwrite",
            &root.join("work_xml"),
        )
        .expect("XMATIC_XML2OLB multi-part build");

        // 2) Direct DboTclWriteBasic fallback path (fresh + append overwrite)
        let dbo_olb = root.join("via_dbo.olb");
        build_olb_via_dbo_tcl(&tc, &dbo_olb, &[&c23922], false, &root.join("work_dbo_1"))
            .expect("direct DboTclWriteBasic fresh build");
        let single = sample_symbol_component("C8734", "STM32F103C8T6");
        build_olb_via_dbo_tcl(
            &tc,
            &dbo_olb,
            &[&c23922, &single],
            true,
            &root.join("work_dbo_2"),
        )
        .expect("direct DboTclWriteBasic append + overwrite");

        // Inspect both .olb files via DboSession to verify package devices have A & B designators
        let inspect_script = root.join("inspect_devices.tcl");
        let inspect_body = format!(
            "load \"{dll}\" DboTclWriteBasic\n\
             set s [DboTclHelper_sCreateSession]\n\
             set st [DboState]\n\
             foreach tag {{XML DBO}} path {{\"{xml_p}\" \"{dbo_p}\"}} {{\n\
                 set lib [$s GetLib [DboTclHelper_sMakeCString $path] $st]\n\
                 set pkg [$lib GetPackage [DboTclHelper_sMakeCString \"STM32F030C8T6\"] $st]\n\
                 set iter [$pkg NewDevicesIter $st]\n\
                 set dev [$iter NextDevice $st]\n\
                 set desList {{}}\n\
                 while {{$dev ne \"NULL\" && $dev ne \"\"}} {{\n\
                     set cs [DboTclHelper_sMakeCString]\n\
                     $dev GetDesignator $cs\n\
                     lappend desList [DboTclHelper_sGetConstCharPtr $cs]\n\
                     set dev [$iter NextDevice $st]\n\
                 }}\n\
                 delete_DboPackageDevicesIter $iter\n\
                 set piter [$pkg NewPartsIter $st]\n\
                 set part [$piter NextPart $st]\n\
                 set pinIter [$part NewPinsIter $st]\n\
                 set pin [$pinIter NextPin $st]\n\
                 set hp [$pin GetHotSpot $st]\n\
                 set sp [$pin GetStartPoint $st]\n\
                 set pinLen [expr {{abs([DboTclHelper_sGetCPointX $hp] - [DboTclHelper_sGetCPointX $sp])}}]\n\
                 set isLong [$pin GetIsLong $st]\n\
                 delete_DboSymbolPinsIter $pinIter\n\
                 delete_DboPackagePartsIter $piter\n\
                 puts \"$tag:IS_HOMO=[$pkg IsHomogeneous $st]:DES=[join $desList ,]:PIN_LEN=$pinLen:IS_LONG=$isLong\"\n\
                 $s RemoveLib $lib\n\
             }}\n\
             DboTclHelper_sDeleteSession $s\n\
             exit 0\n",
            dll = to_tcl_path(&tc.db_dll),
            xml_p = to_tcl_path(&xml_olb),
            dbo_p = to_tcl_path(&dbo_olb),
        );
        fs::write(&inspect_script, inspect_body).unwrap();
        let out = run_cadence_tclsh(&tc, &inspect_script).expect("inspect devices");
        assert!(
            out.status.success(),
            "inspect stderr={}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("XML:IS_HOMO=0:DES=A,B:PIN_LEN=30:IS_LONG=1"), "stdout={stdout}");
        assert!(stdout.contains("DBO:IS_HOMO=0:DES=A,B:PIN_LEN=30:IS_LONG=1"), "stdout={stdout}");

        let dbo_pkgs = list_existing_olb_packages(&tc, &dbo_olb, &root.join("verify_dbo"))
            .expect("list dbo packages");
        assert_eq!(
            dbo_pkgs,
            BTreeSet::from(["STM32F030C8T6".to_string(), "STM32F103C8T6".to_string()])
        );

        // 3) Verify >26-part SoC (28 parts -> -1..-28) and 8-part RK3588-scale SoC (A..H) via DboTclWriteBasic
        let mut rk3588 = sample_symbol_component("C5156490", "RK3588");
        let tpl = rk3588.symbol.units[0].clone();
        rk3588.symbol.is_heterogeneous = true;
        rk3588.symbol.units = (0..8)
            .map(|i| {
                let mut u = tpl.clone();
                u.unit_index = i;
                u.unit_label = char::from_u32(('A' as u32) + (i as u32)).unwrap().to_string();
                u.pins[0].number = format!("A{}", i + 1);
                u
            })
            .collect();
        let mut fpga28 = sample_symbol_component("C999999", "HUGE_FPGA_28P");
        fpga28.symbol.is_heterogeneous = true;
        fpga28.symbol.units = (0..28)
            .map(|i| {
                let mut u = tpl.clone();
                u.unit_index = i;
                u.unit_label = (i + 1).to_string();
                u.pins[0].number = format!("P{}", i + 1);
                u
            })
            .collect();
        let soc_olb = root.join("soc_via_dbo.olb");
        build_olb_via_dbo_tcl(
            &tc,
            &soc_olb,
            &[&rk3588, &fpga28],
            false,
            &root.join("work_soc_dbo"),
        )
        .expect("8-part and 28-part SoC via DboTclWriteBasic");

        // 4) Verify legacy broken multi-part .olb (empty designators) is auto-repaired even under skip policy
        let legacy_olb = root.join("legacy_broken.olb");
        let mut broken_xml = olb_xml::generate_olb_xml(
            &to_tcl_path(&legacy_olb),
            &tc.xsd_path.as_ref().map(|p| to_tcl_path(p)).unwrap_or_default(),
            &[&c23922],
        );
        broken_xml = broken_xml.replace(r#"alphabeticNumbering="1""#, r#"alphabeticNumbering="2""#);
        let broken_xml_path = root.join("broken.xml");
        fs::write(&broken_xml_path, broken_xml).unwrap();
        let broken_tcl = root.join("build_broken.tcl");
        fs::write(
            &broken_tcl,
            format!(
                "load \"{}\" DboTclWriteBasic\nXMATIC_XML2OLB \"{}\" \"{}\" 0 \"{}\" \"\"\nexit 0\n",
                to_tcl_path(&tc.db_dll),
                to_tcl_path(&broken_xml_path),
                to_tcl_path(&legacy_olb),
                to_tcl_path(&root.join("broken.log"))
            ),
        )
        .unwrap();
        let b_out = run_cadence_tclsh(&tc, &broken_tcl).unwrap();
        assert!(b_out.status.success());
        let broken_detected = find_broken_multipart_packages(
            &tc,
            &legacy_olb,
            &["STM32F030C8T6"],
            &root.join("check_broken"),
        )
        .unwrap();
        assert!(
            broken_detected.contains("STM32F030C8T6"),
            "should detect broken legacy multi-part: {:?}",
            broken_detected
        );
        let repair_res = build_or_append_olb(
            &tc,
            &legacy_olb,
            &[c23922],
            true,
            "skip",
            &root.join("repair_work"),
        )
        .expect("auto-repair legacy broken multi-part under skip policy");
        assert_eq!(
            repair_res.per_component_status.get("C23922").map(String::as_str),
            Some("appended")
        );
        let broken_after = find_broken_multipart_packages(
            &tc,
            &legacy_olb,
            &["STM32F030C8T6"],
            &root.join("check_repaired"),
        )
        .unwrap();
        assert!(
            broken_after.is_empty(),
            "repaired multi-part should no longer have empty designators: {:?}",
            broken_after
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[ignore = "Requires local Cadence SPB 17.2"]
    fn appends_sequential_new_mode_exports_into_same_olb_on_spb_172() {
        let cadence_root = Path::new(r"D:\Cadence\SPB_17.2");
        let tc = locate_capture_tcl_toolchain(cadence_root).expect("SPB 17.2 Tcl toolchain");

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olb-seq-{stamp}"));
        let target_olb = root.join("Cadence").join("JLC-LIB-TEST.olb");

        let stm32 = sample_symbol_component("C8734", "STM32F103C8T6");
        let esp32 = sample_symbol_component("C2913196", "ESP32-S3-WROOM-1");
        let ams1117 = sample_symbol_component("C6186", "AMS1117-3.3");

        // Run 1 ("new" mode): export STM32
        let res1 = build_or_append_olb(
            &tc,
            &target_olb,
            &[stm32.clone()],
            false,
            "skip",
            &root.join("work1"),
        )
        .expect("run 1 create");
        assert_eq!(res1.per_component_status.get("C8734").map(String::as_str), Some("created"));

        // Run 2 (still "new" mode, same target .olb): export ESP32 -> must append, not replace STM32!
        let res2 = build_or_append_olb(
            &tc,
            &target_olb,
            &[esp32.clone()],
            false,
            "skip",
            &root.join("work2"),
        )
        .expect("run 2 append");
        assert_eq!(res2.per_component_status.get("C2913196").map(String::as_str), Some("appended"));
        assert!(target_olb.with_extension("olb.bak").is_file(), ".olb.bak should exist");

        let pkgs_after_2 = list_existing_olb_packages(&tc, &target_olb, &root.join("verify2"))
            .expect("list packages after run 2");
        assert!(pkgs_after_2.contains("STM32F103C8T6"), "STM32 must remain: {:?}", pkgs_after_2);
        assert!(pkgs_after_2.contains("ESP32-S3-WROOM-1"), "ESP32 must be added: {:?}", pkgs_after_2);

        // Run 3 (skip duplicate STM32, add AMS1117)
        let res3 = build_or_append_olb(
            &tc,
            &target_olb,
            &[stm32.clone(), ams1117.clone()],
            false,
            "skip",
            &root.join("work3"),
        )
        .expect("run 3 skip + append");
        assert_eq!(res3.per_component_status.get("C8734").map(String::as_str), Some("skipped_exists"));
        assert_eq!(res3.per_component_status.get("C6186").map(String::as_str), Some("appended"));

        // Run 4 (overwrite STM32 while keeping ESP32 & AMS1117)
        let res4 = build_or_append_olb(
            &tc,
            &target_olb,
            &[stm32.clone()],
            false,
            "overwrite",
            &root.join("work4"),
        )
        .expect("run 4 overwrite single symbol");
        assert_eq!(res4.per_component_status.get("C8734").map(String::as_str), Some("appended"));

        let pkgs_after_4 = list_existing_olb_packages(&tc, &target_olb, &root.join("verify4"))
            .expect("list packages after run 4");
        assert_eq!(
            pkgs_after_4,
            BTreeSet::from([
                "AMS1117-3.3".to_string(),
                "ESP32-S3-WROOM-1".to_string(),
                "STM32F103C8T6".to_string(),
            ])
        );

        // Run 5 (Chinese target directory path): STM32 then ESP32
        let cn_olb = root.join("原理图封装库").join("立创库.olb");
        build_or_append_olb(&tc, &cn_olb, &[stm32], false, "skip", &root.join("work5a"))
            .expect("cn run 1");
        build_or_append_olb(&tc, &cn_olb, &[esp32], false, "skip", &root.join("work5b"))
            .expect("cn run 2");
        let staged_verify = root.join("verify_cn.olb");
        fs::copy(&cn_olb, &staged_verify).unwrap();
        let cn_pkgs = list_existing_olb_packages(&tc, &staged_verify, &root.join("work5_verify"))
            .expect("verify cn olb");
        assert_eq!(
            cn_pkgs,
            BTreeSet::from(["ESP32-S3-WROOM-1".to_string(), "STM32F103C8T6".to_string()])
        );

        // Also verify pure-Rust reads the Chinese-path .olb directly without staging!
        let direct_cn_pkgs = crate::sch_diff::olb::list_olb_package_names(&cn_olb)
            .expect("pure-Rust reads Chinese-path .olb directly");
        assert_eq!(direct_cn_pkgs, cn_pkgs);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[ignore = "Requires local Cadence SPB 17.2"]
    fn pure_rust_olb_inspector_matches_dbo_tcl_on_real_cadence_libraries_and_long_names() {
        use std::time::Instant;

        let cadence_root = Path::new(r"D:\Cadence\SPB_17.2");
        let tc = locate_capture_tcl_toolchain(cadence_root).expect("SPB 17.2 Tcl toolchain");
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("boomflow-olb-parity-{stamp}"));
        fs::create_dir_all(&root).unwrap();

        // 1) Parity on Cadence shipped .olb libraries
        let lib_dir = cadence_root.join("tools").join("capture").join("library");
        for file_name in [
            "Amplifier.olb",
            "Arithmetic.olb",
            "ATOD.OLB",
            "BusDriverTransceiver.olb",
            "capsym.olb",
        ] {
            let p = lib_dir.join(file_name);
            if !p.is_file() {
                continue;
            }
            let t0 = Instant::now();
            let rust_pkgs = crate::sch_diff::olb::list_olb_package_names(&p)
                .unwrap_or_else(|e| panic!("pure-Rust failed on {file_name}: {e}"));
            let rust_ms = t0.elapsed().as_secs_f64() * 1000.0;

            let t1 = Instant::now();
            let tcl_pkgs = list_existing_olb_packages_via_tcl(&tc, &p, &root.join(file_name))
                .unwrap_or_else(|e| panic!("tclsh failed on {file_name}: {}", e.detail));
            let tcl_ms = t1.elapsed().as_secs_f64() * 1000.0;

            println!(
                "PARITY {file_name}: rust={} ({:.2}ms) vs tcl={} ({:.1}ms)",
                rust_pkgs.len(),
                rust_ms,
                tcl_pkgs.len(),
                tcl_ms
            );
            assert_eq!(
                rust_pkgs, tcl_pkgs,
                "package set mismatch on {file_name}"
            );
        }

        // 2) Max 31-char package name + healthy vs broken legacy multi-part parity
        let max_name = "STM32H743IIT6_MAXLEN_31CHAR_PKG";
        assert_eq!(max_name.len(), 31);
        let mut long_multi = sample_symbol_component("C999991", max_name);
        let mut unit_b = long_multi.symbol.units[0].clone();
        unit_b.unit_index = 1;
        unit_b.unit_label = "B".to_string();
        unit_b.pins[0].number = "44".to_string();
        long_multi.symbol.is_heterogeneous = true;
        long_multi.symbol.units.push(unit_b);

        let long_olb = root.join("max31_multipart_test.olb");
        build_or_append_olb(
            &tc,
            &long_olb,
            &[long_multi.clone()],
            false,
            "overwrite",
            &root.join("work_long"),
        )
        .expect("build 31-char multi-part .olb");

        let rust_long = crate::sch_diff::olb::verify_olb_integrity(&long_olb, &[max_name])
            .expect("pure-Rust verify 31-char package");
        let tcl_long = list_existing_olb_packages_via_tcl(&tc, &long_olb, &root.join("tcl_long"))
            .expect("tclsh list 31-char package");
        assert_eq!(rust_long, tcl_long);
        assert!(rust_long.contains(&max_name.to_uppercase()));
        let broken_long_rust =
            crate::sch_diff::olb::find_broken_multipart_packages(&long_olb, &[max_name])
                .expect("pure-Rust check healthy 31-char multi-part");
        let broken_long_tcl = find_broken_multipart_packages_via_tcl(
            &tc,
            &long_olb,
            &[max_name],
            &root.join("tcl_check_healthy"),
        )
        .expect("tclsh check healthy 31-char multi-part");
        assert_eq!(broken_long_rust, broken_long_tcl);
        assert!(broken_long_rust.is_empty());

        // Build a broken legacy multi-part (alphabeticNumbering="2") and prove pure-Rust & tclsh agree
        let broken_olb = root.join("legacy_broken_parity.olb");
        let broken_xml = olb_xml::generate_olb_xml(
            &to_tcl_path(&broken_olb),
            &tc.xsd_path.as_ref().map(|p| to_tcl_path(p)).unwrap_or_default(),
            &[&long_multi],
        )
        .replace(r#"alphabeticNumbering="1""#, r#"alphabeticNumbering="2""#);
        let broken_xml_path = root.join("broken_parity.xml");
        fs::write(&broken_xml_path, broken_xml).unwrap();
        let broken_tcl = root.join("build_broken_parity.tcl");
        fs::write(
            &broken_tcl,
            format!(
                "load \"{}\" DboTclWriteBasic\nXMATIC_XML2OLB \"{}\" \"{}\" 0 \"{}\" \"\"\nexit 0\n",
                to_tcl_path(&tc.db_dll),
                to_tcl_path(&broken_xml_path),
                to_tcl_path(&broken_olb),
                to_tcl_path(&root.join("broken_parity.log"))
            ),
        )
        .unwrap();
        assert!(run_cadence_tclsh(&tc, &broken_tcl).unwrap().status.success());

        let t_r = Instant::now();
        let broken_rust =
            crate::sch_diff::olb::find_broken_multipart_packages(&broken_olb, &[max_name])
                .expect("pure-Rust detect broken legacy multi-part");
        let r_ms = t_r.elapsed().as_secs_f64() * 1000.0;

        let t_t = Instant::now();
        let broken_tcl_set = find_broken_multipart_packages_via_tcl(
            &tc,
            &broken_olb,
            &[max_name],
            &root.join("tcl_check_broken"),
        )
        .expect("tclsh detect broken legacy multi-part");
        let t_ms = t_t.elapsed().as_secs_f64() * 1000.0;

        println!(
            "PARITY broken-multipart: rust={:?} ({:.2}ms) vs tcl={:?} ({:.1}ms)",
            broken_rust, r_ms, broken_tcl_set, t_ms
        );
        assert_eq!(broken_rust, broken_tcl_set);
        assert!(broken_rust.contains(&max_name.to_uppercase()));

        let _ = fs::remove_dir_all(&root);
    }
}
