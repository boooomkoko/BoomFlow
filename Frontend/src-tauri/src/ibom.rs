use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    lcsc::allegro_builder::run_allegro_script_batch,
    models::AllegroBridgeSession,
    settings, system,
};

const IBOM_CACHE_VERSION: u32 = 3;
const EMBEDDED_IBOM_SKILL: &str = include_str!("../../../Cadence/allegro/tools/ibom_export.il");
const SKIP_DIR_NAMES: &[&str] = &[
    "logfile",
    ".boomflow_backup",
    "stepfacetfiles4map",
    "signoise.run",
    "indesign",
    ".git",
    "node_modules",
    "target",
];

// =============================================================================
// Shared State
// =============================================================================

#[derive(Clone)]
pub struct IbomState {
    export_lock: Arc<Mutex<()>>,
}

impl IbomState {
    pub fn new() -> Self {
        Self {
            export_lock: Arc::new(Mutex::new(())),
        }
    }
}

// =============================================================================
// API Models
// =============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomExportOptions {
    #[serde(default = "default_true")]
    pub include_copper: bool,
    #[serde(default = "default_true")]
    pub texts_as_svg_paths: bool,
    #[serde(default)]
    pub exclude_dnp: bool,
    #[serde(default)]
    pub include_inner_layers: bool,
    #[serde(default)]
    pub revision: String,
    #[serde(default)]
    pub company: String,
    #[serde(default)]
    pub encrypted_env_mode: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomContextResult {
    pub allegro_detected: bool,
    pub cadence_version: String,
    pub allegro_exe: String,
    pub bridge_ready: bool,
    pub allegro_running: bool,
    pub selected_port: Option<u16>,
    pub sessions: Vec<AllegroBridgeSession>,
    pub cache_dir: String,
    pub cached_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomScanPayload {
    #[serde(default)]
    pub dirs: Vec<String>,
    #[serde(default)]
    pub include_subdirs: bool,
    #[serde(default)]
    pub options: IbomExportOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomPcbFileItem {
    pub id: String,
    pub name: String,
    pub path: String,
    pub dir: String,
    pub ext: String,
    pub size: u64,
    pub mtime_ms: u64,
    pub cached: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomScanResult {
    pub items: Vec<IbomPcbFileItem>,
    pub cache_dir: String,
    pub scan_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomExportBridgedPayload {
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub options: IbomExportOptions,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomExportFilePayload {
    pub path: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub options: IbomExportOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomExportResult {
    pub source_kind: String, // "bridged" | "file" | "json"
    pub source_path: String,
    pub design_name: String,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub bridge_port: Option<u16>,
    pub data: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomLocatePayload {
    #[serde(default)]
    pub refdes: Vec<String>,
    #[serde(default)]
    pub net_name: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomLocateResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IbomPathPayload {
    pub path: String,
}

// =============================================================================
// Helpers
// =============================================================================

fn cache_root_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    let base = crate::portable::app_data_dir(app)?;
    let dir = base.join("ibom_cache");
    fs::create_dir_all(&dir).map_err(|e| {
        CommandError::new(
            "IBOM_CACHE_DIR_FAILED",
            "Failed to create iBOM cache directory.",
            e.to_string(),
        )
    })?;
    Ok(dir)
}

fn count_cached_json_files(cache_dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter(|e| {
            e.path()
                .extension()
                .and_then(|s| s.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("json"))
                .unwrap_or(false)
        })
        .count()
}

fn file_mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn cache_file_path(
    cache_dir: &Path,
    file_path: &str,
    size: u64,
    mtime_ms: u64,
    opts: &IbomExportOptions,
) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(IBOM_CACHE_VERSION.to_le_bytes());
    hasher.update(file_path.trim().to_ascii_lowercase().as_bytes());
    hasher.update(size.to_le_bytes());
    hasher.update(mtime_ms.to_le_bytes());
    hasher.update([
        opts.include_copper as u8,
        opts.texts_as_svg_paths as u8,
        opts.exclude_dnp as u8,
        opts.include_inner_layers as u8,
    ]);
    hasher.update(opts.revision.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(opts.company.trim().as_bytes());
    let key = hex::encode(hasher.finalize());
    cache_dir.join(format!("{key}.json"))
}

fn resolve_ibom_skill_path(app: &AppHandle, cache_dir: &Path) -> CommandResult<PathBuf> {
    if let Ok(root) = bridge::get_boomflow_runtime_root(app) {
        let candidate = root
            .join("Cadence")
            .join("allegro")
            .join("tools")
            .join("ibom_export.il");
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    let fallback = cache_dir.join("ibom_export.il");
    fs::write(&fallback, EMBEDDED_IBOM_SKILL).map_err(|e| {
        CommandError::new(
            "IBOM_SKILL_WRITE_FAILED",
            "无法写入内置 iBOM SKILL 导出脚本。",
            e.to_string(),
        )
    })?;
    Ok(fallback)
}

fn ibom_load_expression(path: &Path, guard: &str) -> String {
    let fallback = bridge::to_skill_path_literal(&path.to_string_lossy());
    // The session may still be on an older runtime or be missing ibom_export.il.
    // A missing loader, a nil result, a SKILL error or an absent entry point all need the fallback.
    format!(
        "unless(and(getd('boomflow_ensure_tool_by_name) car(errset(boomflow_ensure_tool_by_name(\"ibom_export\" '{guard}) nil)) getd('{guard})) boomflow_load_skill_file({fallback}))"
    )
}

fn resolve_allegro_binary(app: &AppHandle) -> CommandResult<(PathBuf, Option<PathBuf>, String)> {
    let settings_state = settings::read_settings(app);
    let env = system::resolve_cadence_env(&settings_state, None);
    let exe_str = env.allegro_exe.trim();
    if exe_str.is_empty() || !Path::new(exe_str).is_file() {
        return Err(CommandError::new(
            "ALLEGRO_NOT_FOUND",
            "未检测到可用的 Allegro PCB Editor（allegro.exe）。请先在设置页配置或切换 Cadence SPB 路径。",
            env.root,
        ));
    }
    let exe = PathBuf::from(exe_str);
    let root = if !env.root.trim().is_empty() && Path::new(&env.root).is_dir() {
        Some(PathBuf::from(env.root))
    } else {
        system::infer_cadence_root_from_exe(&exe)
    };
    Ok((exe, root, env.version))
}

fn new_temp_work_dir(prefix: &str) -> CommandResult<PathBuf> {
    let dir = crate::util::ascii_temp_dir()
        .join("boomflow_ibom")
        .join(format!("{prefix}_{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&dir).map_err(|e| {
        CommandError::new(
            "IBOM_WORK_DIR_FAILED",
            "无法创建 iBOM 临时工作目录。",
            e.to_string(),
        )
    })?;
    Ok(dir)
}

fn skill_bool(v: bool) -> &'static str {
    if v {
        "t"
    } else {
        "nil"
    }
}

fn is_probably_ibom_json(path: &Path) -> bool {
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 4096];
    let Ok(n) = f.read(&mut buf) else {
        return false;
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    head.contains("\"pcbdata\"")
}

fn walk_pcb_files(
    dir: &Path,
    recursive: bool,
    cache_dir: &Path,
    opts: &IbomExportOptions,
    seen: &mut HashSet<String>,
    out: &mut Vec<IbomPcbFileItem>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if !recursive {
                continue;
            }
            let name_low = entry
                .file_name()
                .to_string_lossy()
                .trim()
                .to_ascii_lowercase();
            if SKIP_DIR_NAMES.iter().any(|skip| *skip == name_low) {
                continue;
            }
            walk_pcb_files(&path, true, cache_dir, opts, seen, out);
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        let Some(ext_raw) = path.extension().and_then(|s| s.to_str()) else {
            continue;
        };
        let ext = ext_raw.to_ascii_lowercase();
        let is_board = matches!(ext.as_str(), "brd" | "mcm" | "sip");
        let is_json = ext == "json";
        if !is_board && !is_json {
            continue;
        }
        if is_json && !is_probably_ibom_json(&path) {
            continue;
        }

        let norm = system::normalize_windows_path(path.to_string_lossy());
        let key = norm.to_ascii_lowercase();
        if !seen.insert(key.clone()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let size = meta.len();
        let mtime_ms = file_mtime_ms(&meta);
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&norm)
            .to_string();
        let parent_dir = path
            .parent()
            .map(|p| system::normalize_windows_path(p.to_string_lossy()))
            .unwrap_or_default();
        let cached = if is_json {
            true
        } else {
            cache_file_path(cache_dir, &norm, size, mtime_ms, opts).is_file()
        };

        out.push(IbomPcbFileItem {
            id: key,
            name,
            path: norm,
            dir: parent_dir,
            ext,
            size,
            mtime_ms,
            cached,
        });
    }
}

fn parse_ibom_json_file(path: &Path) -> CommandResult<Value> {
    let raw = fs::read(path).map_err(|e| {
        CommandError::new(
            "IBOM_JSON_READ_FAILED",
            "无法读取导出的 iBOM JSON 文件。",
            format!("{}: {}", path.display(), e),
        )
    })?;
    let val: Value = crate::util::parse_allegro_json_bytes(&raw).map_err(|e| {
        CommandError::new(
            "IBOM_JSON_PARSE_FAILED",
            "iBOM JSON 解析失败。",
            format!("{}: {}", path.display(), e),
        )
    })?;
    if val.get("pcbdata").and_then(Value::as_object).is_none() {
        return Err(CommandError::new(
            "IBOM_INVALID_FORMAT",
            "该 JSON 文件缺少 pcbdata 字段，不是有效的 iBOM 数据文件。",
            path.display().to_string(),
        ));
    }
    Ok(val)
}

fn parse_receipt_file(path: &Path) -> Option<(String, String, String, String)> {
    let raw = crate::util::read_allegro_text_file(path).ok()?;
    let line = raw.lines().next()?.trim();
    if line.is_empty() {
        return None;
    }
    let mut parts = line.splitn(4, '\t');
    let tag = parts.next().unwrap_or("").to_string();
    let p1 = parts.next().unwrap_or("").to_string();
    let p2 = parts.next().unwrap_or("").to_string();
    let p3 = parts.next().unwrap_or("").to_string();
    Some((tag, p1, p2, p3))
}

fn resolve_target_bridge_port(
    app: &AppHandle,
    explicit_port: Option<u16>,
) -> CommandResult<(u16, Option<String>)> {
    let settings_state = settings::read_settings(app);
    let status = bridge::get_bridge_status(&settings_state);
    if !status.allegro_running {
        return Err(CommandError::new(
            "NO_ACTIVE_ALLEGRO",
            "未检测到正在运行的 Allegro PCB Editor。",
            "请先打开目标 .brd 工程并确认底部状态栏显示 Allegro 桥接已连接，或改用“打开本地 .brd 文件”。",
        ));
    }
    if !status.bridge_ready || status.sessions.is_empty() {
        return Err(CommandError::new(
            "SESSION_BRIDGE_OFFLINE",
            "检测到 Allegro 正在运行，但 BoomFlow 桥接尚未连接。",
            "请在 Allegro 命令栏执行加载桥接脚本，或重启 Allegro 后重试。",
        ));
    }
    if let Some(p) = explicit_port {
        if let Some(sess) = status.sessions.iter().find(|s| s.port == p) {
            return Ok((sess.port, sess.design_name.clone()));
        }
        return Err(CommandError::new(
            "SESSION_NOT_FOUND",
            format!("所选 Allegro 桥接端口 {p} 已离线。"),
            String::new(),
        ));
    }
    if let Some(p) = status.selected_port {
        if let Some(sess) = status.sessions.iter().find(|s| s.port == p) {
            return Ok((sess.port, sess.design_name.clone()));
        }
    }
    let layout_ports = bridge::candidate_allegro_layout_ports();
    if let Some(&first_port) = layout_ports.first() {
        let name = status
            .sessions
            .iter()
            .find(|s| s.port == first_port)
            .and_then(|s| s.design_name.clone());
        return Ok((first_port, name));
    }
    let fallback = &status.sessions[0];
    Ok((fallback.port, fallback.design_name.clone()))
}

// =============================================================================
// Tauri Commands
// =============================================================================

#[tauri::command]
pub async fn ibom_get_context(app: AppHandle) -> CommandResult<IbomContextResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let cache_dir = cache_root_dir(&app)?;
        let settings_state = settings::read_settings(&app);
        let env = system::resolve_cadence_env(&settings_state, None);
        let status = bridge::get_bridge_status(&settings_state);
        let allegro_detected = !env.allegro_exe.trim().is_empty()
            && Path::new(env.allegro_exe.trim()).is_file();
        let cached_count = count_cached_json_files(&cache_dir);

        Ok(IbomContextResult {
            allegro_detected,
            cadence_version: env.version,
            allegro_exe: env.allegro_exe,
            bridge_ready: status.bridge_ready,
            allegro_running: status.allegro_running,
            selected_port: status.selected_port,
            sessions: status.sessions,
            cache_dir: system::normalize_windows_path(cache_dir.to_string_lossy()),
            cached_count,
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[tauri::command]
pub async fn ibom_scan_dirs(
    app: AppHandle,
    payload: IbomScanPayload,
) -> CommandResult<IbomScanResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let cache_dir = cache_root_dir(&app)?;
        let mut seen = HashSet::new();
        let mut items = Vec::new();

        for raw_dir in &payload.dirs {
            let trimmed = raw_dir.trim();
            if trimmed.is_empty() {
                continue;
            }
            let p = Path::new(trimmed);
            if p.is_dir() {
                walk_pcb_files(
                    p,
                    payload.include_subdirs,
                    &cache_dir,
                    &payload.options,
                    &mut seen,
                    &mut items,
                );
            }
        }

        items.sort_by(|a, b| {
            b.mtime_ms
                .cmp(&a.mtime_ms)
                .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
        });

        Ok(IbomScanResult {
            items,
            cache_dir: system::normalize_windows_path(cache_dir.to_string_lossy()),
            scan_ms: started.elapsed().as_millis() as u64,
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[tauri::command]
pub async fn ibom_export_bridged(
    app: AppHandle,
    state: State<'_, IbomState>,
    payload: IbomExportBridgedPayload,
) -> CommandResult<IbomExportResult> {
    let lock = state.export_lock.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let started = Instant::now();
        let cache_dir = cache_root_dir(&app)?;
        let skill_path = resolve_ibom_skill_path(&app, &cache_dir)?;
        let (target_port, session_design_name) = resolve_target_bridge_port(&app, payload.port)?;

        let work_dir = new_temp_work_dir("bridged")?;
        let out_json = work_dir.join("ibom.json");
        let receipt_path = work_dir.join("receipt.txt");

        let load = ibom_load_expression(&skill_path, "boomflow_ibom_export");
        let out_lit = bridge::to_skill_path_literal(&out_json.to_string_lossy());
        let receipt_lit = bridge::to_skill_path_literal(&receipt_path.to_string_lossy());
        let rev_lit = bridge::to_skill_literal(&payload.options.revision);
        let company_lit = bridge::to_skill_literal(&payload.options.company);

        let expr = format!(
            "progn({load} boomflow_ibom_export({out_lit} {receipt_lit} {} {} {} {rev_lit} {company_lit} \"\" {}))",
            skill_bool(payload.options.include_copper),
            skill_bool(payload.options.texts_as_svg_paths),
            skill_bool(payload.options.exclude_dnp),
            skill_bool(payload.options.include_inner_layers),
        );

        let rpc_res = bridge::allegro_expression_on_port(&app, target_port, &expr, 180_000);
        if let Err(err) = rpc_res {
            let _ = fs::remove_dir_all(&work_dir);
            return Err(err);
        }

        let receipt = parse_receipt_file(&receipt_path);
        if let Some((tag, msg, _, _)) = &receipt {
            if tag == "ERR" {
                let _ = fs::remove_dir_all(&work_dir);
                return Err(CommandError::new(
                    "IBOM_SKILL_EXPORT_FAILED",
                    format!("Allegro 导出 iBOM 失败：{msg}"),
                    String::new(),
                ));
            }
        }

        if !out_json.is_file() {
            let _ = fs::remove_dir_all(&work_dir);
            return Err(CommandError::new(
                "IBOM_OUTPUT_MISSING",
                "Allegro 未生成 iBOM 数据文件，请确认当前打开的是有效 PCB (.brd) 工程。",
                String::new(),
            ));
        }

        let parsed = parse_ibom_json_file(&out_json);
        let _ = fs::remove_dir_all(&work_dir);
        let data = parsed?;

        let (receipt_name, receipt_draw_path) = match receipt {
            Some((tag, name, _unit, draw_path)) if tag == "OK" => (name, draw_path),
            _ => (String::new(), String::new()),
        };

        let meta_title = data
            .get("pcbdata")
            .and_then(|p| p.get("metadata"))
            .and_then(|m| m.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        let design_name = if !receipt_name.trim().is_empty() {
            receipt_name
        } else if !meta_title.is_empty() {
            meta_title
        } else {
            session_design_name.unwrap_or_else(|| "bridged.brd".to_string())
        };

        let source_path = if !receipt_draw_path.trim().is_empty() {
            system::normalize_windows_path(receipt_draw_path)
        } else {
            String::new()
        };

        Ok(IbomExportResult {
            source_kind: "bridged".to_string(),
            source_path,
            design_name,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            bridge_port: Some(target_port),
            data,
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[tauri::command]
pub async fn ibom_export_file(
    app: AppHandle,
    state: State<'_, IbomState>,
    payload: IbomExportFilePayload,
) -> CommandResult<IbomExportResult> {
    let lock = state.export_lock.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let started = Instant::now();
        let target_str = system::normalize_windows_path(&payload.path);
        let target_path = PathBuf::from(&target_str);
        if !target_path.is_file() {
            return Err(CommandError::new(
                "IBOM_FILE_NOT_FOUND",
                "目标 PCB / JSON 文件不存在。",
                target_str,
            ));
        }

        let ext = target_path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let file_stem = target_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("board")
            .to_string();

        // Fast path: direct iBOM JSON file
        if ext == "json" {
            let data = parse_ibom_json_file(&target_path)?;
            let title = data
                .get("pcbdata")
                .and_then(|p| p.get("metadata"))
                .and_then(|m| m.get("title"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or(file_stem);
            return Ok(IbomExportResult {
                source_kind: "json".to_string(),
                source_path: target_str,
                design_name: title,
                from_cache: true,
                elapsed_ms: started.elapsed().as_millis() as u64,
                bridge_port: None,
                data,
            });
        }

        if !matches!(ext.as_str(), "brd" | "mcm" | "sip") {
            return Err(CommandError::new(
                "IBOM_UNSUPPORTED_FILE",
                "仅支持 .brd / .mcm / .sip 或 iBOM .json 文件。",
                target_str,
            ));
        }

        let cache_dir = cache_root_dir(&app)?;
        let meta = fs::metadata(&target_path).map_err(|e| {
            CommandError::new("IBOM_STAT_FAILED", "无法读取文件属性。", e.to_string())
        })?;
        let cache_file = cache_file_path(
            &cache_dir,
            &target_str,
            meta.len(),
            file_mtime_ms(&meta),
            &payload.options,
        );

        // Cache hit path (0ms re-open)
        if !payload.force && cache_file.is_file() {
            if let Ok(data) = parse_ibom_json_file(&cache_file) {
                let title = data
                    .get("pcbdata")
                    .and_then(|p| p.get("metadata"))
                    .and_then(|m| m.get("title"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or(file_stem);
                return Ok(IbomExportResult {
                    source_kind: "file".to_string(),
                    source_path: target_str,
                    design_name: title,
                    from_cache: true,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    bridge_port: None,
                    data,
                });
            }
        }

        // Export via headless guarded Allegro batch process on an isolated copy of the .brd
        let (allegro_exe, cadence_root, _ver) = resolve_allegro_binary(&app)?;
        let skill_path = resolve_ibom_skill_path(&app, &cache_dir)?;
        let work_dir = new_temp_work_dir("file")?;

        let board_copy = work_dir.join(format!("board_src.{ext}"));
        fs::copy(&target_path, &board_copy).map_err(|e| {
            let _ = fs::remove_dir_all(&work_dir);
            CommandError::new(
                "IBOM_COPY_FAILED",
                "无法创建临时 PCB 副本用于只读解析（原文件可能无读权限）。",
                format!("{}: {}", target_path.display(), e),
            )
        })?;

        let out_json = work_dir.join("ibom.json");
        let receipt_path = work_dir.join("receipt.txt");
        let job_il = work_dir.join("run_ibom.il");
        let scr_path = work_dir.join("run.scr");
        let jrl_path = work_dir.join("run.jrl");

        let skill_lit = bridge::to_skill_path_literal(&skill_path.to_string_lossy());
        let board_lit = bridge::to_skill_path_literal(&board_copy.to_string_lossy());
        let out_lit = bridge::to_skill_path_literal(&out_json.to_string_lossy());
        let receipt_lit = bridge::to_skill_path_literal(&receipt_path.to_string_lossy());
        let rev_lit = bridge::to_skill_literal(&payload.options.revision);
        let company_lit = bridge::to_skill_literal(&payload.options.company);
        let title_lit = bridge::to_skill_literal(&file_stem);

        let runner_il = format!(
            r#"(let ((opened nil) (rpt nil))
    load({skill_lit})
    opened = or(
        car(errset(axlOpenDesignForBatch({board_lit} "wfl") nil))
        car(errset(axlOpenDesignForBatch({board_lit} "wf") nil))
    )
    if(opened then
        boomflow_ibom_export({out_lit} {receipt_lit} {inc_copper} {svg_text} {excl_dnp} {rev_lit} {company_lit} {title_lit} {inc_inner})
    else
        rpt = outfile({receipt_lit} "w")
        when(rpt
            fprintf(rpt "ERR\tIBOM_ERR_OPEN_BRD\n")
            close(rpt)
        )
    )
)
"#,
            inc_copper = skill_bool(payload.options.include_copper),
            svg_text = skill_bool(payload.options.texts_as_svg_paths),
            excl_dnp = skill_bool(payload.options.exclude_dnp),
            inc_inner = skill_bool(payload.options.include_inner_layers),
        );

        fs::write(&job_il, runner_il).map_err(|e| {
            let _ = fs::remove_dir_all(&work_dir);
            CommandError::new("IBOM_SKILL_WRITE_FAILED", "无法写入临时 SKILL 任务脚本。", e.to_string())
        })?;

        let job_lit = bridge::to_skill_path_literal(&job_il.to_string_lossy());
        let scr_src = format!(
            "setwindow pcb\nset orcad_no_new_design_form\nskill (load {job_lit})\nskill (errset (axlKillDesign) nil)\nexit\n"
        );
        fs::write(&scr_path, scr_src).map_err(|e| {
            let _ = fs::remove_dir_all(&work_dir);
            CommandError::new("IBOM_SCR_WRITE_FAILED", "无法写入 Allegro 启动脚本。", e.to_string())
        })?;

        let run = run_allegro_script_batch(
            &allegro_exe,
            cadence_root.as_deref(),
            &work_dir,
            &scr_path,
            &jrl_path,
            &work_dir,
            payload.options.encrypted_env_mode,
            Duration::from_secs(180),
        );

        let run = match run {
            Ok(r) => r,
            Err(e) => {
                let _ = fs::remove_dir_all(&work_dir);
                return Err(e);
            }
        };

        let receipt = parse_receipt_file(&receipt_path);
        if let Some((tag, msg, _, _)) = &receipt {
            if tag == "ERR" {
                let _ = fs::remove_dir_all(&work_dir);
                let display_msg = match msg.trim() {
                    "IBOM_ERR_OPEN_BRD" => {
                        "Allegro 无法打开该 PCB 文件（版本不兼容或文件损坏）。"
                    }
                    other => other,
                };
                return Err(CommandError::new(
                    "IBOM_EXPORT_FAILED",
                    format!("Allegro 导出失败：{display_msg}"),
                    run.failure_note,
                ));
            }
        }

        if !out_json.is_file() {
            let _ = fs::remove_dir_all(&work_dir);
            return Err(CommandError::new(
                "IBOM_OUTPUT_MISSING",
                "Allegro 后台批处理未生成 iBOM 数据文件。",
                run.failure_note,
            ));
        }

        let parsed = parse_ibom_json_file(&out_json);
        let data = match parsed {
            Ok(d) => d,
            Err(e) => {
                let _ = fs::remove_dir_all(&work_dir);
                return Err(e);
            }
        };

        // Persist into cache atomically
        let tmp_cache = cache_dir.join(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
        if fs::copy(&out_json, &tmp_cache).is_ok() {
            let _ = fs::rename(&tmp_cache, &cache_file);
        }

        let _ = fs::remove_dir_all(&work_dir);

        Ok(IbomExportResult {
            source_kind: "file".to_string(),
            source_path: target_str,
            design_name: file_stem,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            bridge_port: None,
            data,
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[tauri::command]
pub async fn ibom_locate_in_allegro(
    app: AppHandle,
    payload: IbomLocatePayload,
) -> CommandResult<IbomLocateResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let cache_dir = cache_root_dir(&app)?;
        let skill_path = resolve_ibom_skill_path(&app, &cache_dir)?;
        let (target_port, _) = resolve_target_bridge_port(&app, payload.port)?;
        let (guard, argument) = if let Some(net) = payload
            .net_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            ("boomflow_ibom_highlight_net", bridge::to_skill_literal(net))
        } else {
            let refs: Vec<String> = payload
                .refdes
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if refs.is_empty() {
                return Err(CommandError::new(
                    "IBOM_LOCATE_EMPTY",
                    "请先选择要定位的元器件或网络。",
                    String::new(),
                ));
            }
            (
                "boomflow_ibom_locate_refdes",
                bridge::to_skill_literal(&refs.join(",")),
            )
        };

        let load = ibom_load_expression(&skill_path, guard);
        let expr = format!("progn(unless(getd('{guard}) {load}) {guard}({argument}))");
        let res = bridge::allegro_expression_on_port(&app, target_port, &expr, 15_000)?;
        let text = res
            .result
            .as_ref()
            .map(bridge::normalize_skill_result_text)
            .unwrap_or_default();

        if text.starts_with("ERR:NOT_FOUND") {
            return Ok(IbomLocateResult {
                ok: false,
                message: "当前 Allegro 打开的工程中未找到对应器件或网络（可能与当前渲染工程不同）。".to_string(),
            });
        }
        if text.starts_with("ERR:") {
            return Ok(IbomLocateResult {
                ok: false,
                message: format!("定位失败：{text}"),
            });
        }

        Ok(IbomLocateResult {
            ok: true,
            message: text,
        })
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[tauri::command]
pub async fn ibom_clear_cache(app: AppHandle) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let cache_dir = cache_root_dir(&app)?;
        if let Ok(entries) = fs::read_dir(&cache_dir) {
            for entry in entries.filter_map(Result::ok) {
                let p = entry.path();
                if p.extension()
                    .and_then(|s| s.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("json") || ext.eq_ignore_ascii_case("tmp"))
                    .unwrap_or(false)
                {
                    let _ = fs::remove_file(p);
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[tauri::command]
pub async fn ibom_reveal_in_explorer(payload: IbomPathPayload) -> CommandResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let target = system::normalize_windows_path(&payload.path);
        if target.is_empty() || !Path::new(&target).exists() {
            return Err(CommandError::new(
                "PATH_NOT_FOUND",
                "目标路径不存在。",
                target,
            ));
        }
        #[cfg(windows)]
        {
            Command::new("explorer.exe")
                .arg(format!("/select,{target}"))
                .spawn()
                .map_err(|e| {
                    CommandError::new("EXPLORER_FAILED", "无法打开资源管理器。", e.to_string())
                })?;
        }
        Ok(())
    })
    .await
    .map_err(|e| CommandError::new("TASK_JOIN_ERROR", "后台任务中断。", e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_ibom_load_must_succeed_before_skipping_cached_script() {
        let path = Path::new("C:/test cache/ibom_export.il");
        for entry in [
            "boomflow_ibom_export",
            "boomflow_ibom_highlight_net",
            "boomflow_ibom_locate_refdes",
        ] {
            let expr = ibom_load_expression(path, entry);
            assert!(expr.starts_with("unless(and(getd('boomflow_ensure_tool_by_name)"));
            assert!(expr.contains(&format!(
                "car(errset(boomflow_ensure_tool_by_name(\"ibom_export\" '{entry}) nil)) getd('{entry}))"
            )));
            assert!(expr.ends_with("boomflow_load_skill_file(\"C:/test cache/ibom_export.il\"))"));
        }
    }
}
