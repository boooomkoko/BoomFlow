//! Allegro PCB layout workflow commands: diff via keepout, pad corner void, quick xnet, color presets, and library paths.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    util::{
        ascii_temp_dir, bool_field, encode_allegro_text, number_field, parse_allegro_json_bytes,
        parse_skill_json_ok, run_blocking_command, string_field,
    },
};

fn join_string_array_or_field(payload: &Value, key: &str, default: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(",")
        })
        .unwrap_or_else(|| string_field(payload, key, default))
}

// ── Diff Via Keepout ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn diff_via_keepout_get_context(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_DiffViaKeepout_GetContext",
            vec![],
            Some("diff_via_keepout"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "DIFF_VIA_KEEPOUT_CONTEXT_INVALID",
            "Failed to read differential via context from Allegro.",
            "DIFF_VIA_KEEPOUT_CONTEXT_FAILED",
            "Failed to read board context in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn diff_via_keepout_start_pick(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let expand_val = number_field(&payload, "expandValue", 6.0);
        let unit = if string_field(&payload, "unit", "mil").eq_ignore_ascii_case("mm") {
            "mm"
        } else {
            "mil"
        };
        let layers = join_string_array_or_field(&payload, "layers", "ALL");
        let allow_vias = bool_field(&payload, "allowVias", true);
        let allow_routes = bool_field(&payload, "allowRoutes", true);
        let auto_update_shape = bool_field(&payload, "autoUpdateShape", true);

        if expand_val < 0.0 || !expand_val.is_finite() {
            return Err(CommandError::new(
                "DIFF_VIA_KEEPOUT_EXPAND_INVALID",
                "Expand clearance must be a non-negative number.",
                String::new(),
            ));
        }
        if layers.is_empty() {
            return Err(CommandError::new(
                "DIFF_VIA_KEEPOUT_LAYERS_EMPTY",
                "Please select at least one ROUTE KEEPOUT layer.",
                String::new(),
            ));
        }

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_DiffViaKeepout_StartPick",
            vec![
                json!(expand_val),
                Value::String(unit.to_string()),
                Value::String(layers),
                Value::Bool(allow_vias),
                Value::Bool(allow_routes),
                Value::Bool(auto_update_shape),
            ],
            Some("diff_via_keepout"),
            false,
            600_000,
        )?;
        parse_skill_json_ok(
            &result,
            "DIFF_VIA_KEEPOUT_PICK_INVALID",
            "Failed to start interactive diff via keepout mode in Allegro.",
            "DIFF_VIA_KEEPOUT_PICK_FAILED",
            "Failed to start interactive pick mode in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn diff_via_keepout_batch(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let expand_val = number_field(&payload, "expandValue", 6.0);
        let max_pitch_val = number_field(&payload, "maxPitch", 60.0);
        let unit = if string_field(&payload, "unit", "mil").eq_ignore_ascii_case("mm") {
            "mm"
        } else {
            "mil"
        };
        let layers = join_string_array_or_field(&payload, "layers", "ALL");
        let allow_vias = bool_field(&payload, "allowVias", true);
        let allow_routes = bool_field(&payload, "allowRoutes", true);
        let auto_update_shape = bool_field(&payload, "autoUpdateShape", true);
        let skip_existing = bool_field(&payload, "skipExisting", true);
        let diff_pair_filter = payload
            .get("diffPairs")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(",")
            })
            .unwrap_or_else(|| string_field(&payload, "diffPairFilter", ""));

        if expand_val < 0.0 || !expand_val.is_finite() {
            return Err(CommandError::new(
                "DIFF_VIA_KEEPOUT_EXPAND_INVALID",
                "Expand clearance must be a non-negative number.",
                String::new(),
            ));
        }
        if max_pitch_val <= 0.0 || !max_pitch_val.is_finite() {
            return Err(CommandError::new(
                "DIFF_VIA_KEEPOUT_PITCH_INVALID",
                "Max pair pitch must be greater than 0.",
                String::new(),
            ));
        }
        if layers.is_empty() {
            return Err(CommandError::new(
                "DIFF_VIA_KEEPOUT_LAYERS_EMPTY",
                "Please select at least one ROUTE KEEPOUT layer.",
                String::new(),
            ));
        }

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_DiffViaKeepout_Batch",
            vec![
                json!(expand_val),
                Value::String(unit.to_string()),
                Value::String(layers),
                json!(max_pitch_val),
                Value::Bool(allow_vias),
                Value::Bool(allow_routes),
                Value::Bool(auto_update_shape),
                Value::Bool(skip_existing),
                Value::String(diff_pair_filter),
            ],
            Some("diff_via_keepout"),
            false,
            180_000,
        )?;
        parse_skill_json_ok(
            &result,
            "DIFF_VIA_KEEPOUT_BATCH_INVALID",
            "Failed to execute batch diff via keepout in Allegro.",
            "DIFF_VIA_KEEPOUT_BATCH_FAILED",
            "Batch diff via keepout failed in Allegro.",
        )
    })
    .await
}

// ── Pad Corner Void ──────────────────────────────────────────────────────────

fn parse_pad_corner_void_args(payload: &Value) -> CommandResult<Vec<Value>> {
    let width_val = number_field(payload, "widthValue", 10.0);
    let height_val = number_field(payload, "heightValue", 10.0);
    let radius_val = number_field(payload, "radiusValue", 2.5);
    let offset_x = number_field(payload, "offsetX", 0.0);
    let offset_y = number_field(payload, "offsetY", 0.0);

    if !width_val.is_finite() || width_val <= 0.0 || !height_val.is_finite() || height_val <= 0.0 {
        return Err(CommandError::new(
            "PAD_CORNER_VOID_SIZE_INVALID",
            "Void width and height must be positive numbers.",
            String::new(),
        ));
    }
    if !radius_val.is_finite() || radius_val < 0.0 {
        return Err(CommandError::new(
            "PAD_CORNER_VOID_RADIUS_INVALID",
            "Corner radius must be a non-negative number.",
            String::new(),
        ));
    }
    if !offset_x.is_finite() || !offset_y.is_finite() {
        return Err(CommandError::new(
            "PAD_CORNER_VOID_OFFSET_INVALID",
            "Offset values must be valid numbers.",
            String::new(),
        ));
    }

    let unit = if string_field(payload, "unit", "mil").eq_ignore_ascii_case("mm") {
        "mm"
    } else {
        "mil"
    };
    let align_mode = match string_field(payload, "alignMode", "center")
        .to_ascii_lowercase()
        .as_str()
    {
        "outer" => "outer",
        "inner" => "inner",
        _ => "center",
    };
    let void_method = if string_field(payload, "voidMethod", "void").eq_ignore_ascii_case("keepout")
    {
        "keepout"
    } else {
        "void"
    };
    let layer_mode = if string_field(payload, "layerMode", "auto").eq_ignore_ascii_case("manual") {
        "manual"
    } else {
        "auto"
    };
    let layers = join_string_array_or_field(payload, "layers", "");

    if layer_mode == "manual" && layers.is_empty() {
        return Err(CommandError::new(
            "PAD_CORNER_VOID_LAYERS_EMPTY",
            "Please select at least one target layer in manual mode.",
            String::new(),
        ));
    }

    let net_scope = if string_field(payload, "netScope", "all").eq_ignore_ascii_case("same") {
        "same"
    } else {
        "all"
    };

    Ok(vec![
        json!(width_val),
        json!(height_val),
        json!(radius_val),
        Value::String(unit.to_string()),
        Value::String(align_mode.to_string()),
        json!(offset_x),
        json!(offset_y),
        Value::String(void_method.to_string()),
        Value::String(layer_mode.to_string()),
        Value::String(layers),
        Value::String(net_scope.to_string()),
        Value::Bool(bool_field(payload, "allowPins", true)),
        Value::Bool(bool_field(payload, "allowVias", true)),
        Value::Bool(bool_field(payload, "allowRoutes", true)),
        Value::Bool(bool_field(payload, "autoUpdateShape", true)),
        Value::Bool(bool_field(payload, "skipExisting", true)),
    ])
}

#[tauri::command]
pub async fn pad_corner_void_get_context(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_PadCornerVoid_GetContext",
            vec![],
            Some("pad_corner_void"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "PAD_CORNER_VOID_CONTEXT_INVALID",
            "Failed to read pad corner void context from Allegro.",
            "PAD_CORNER_VOID_CONTEXT_FAILED",
            "Failed to read board context in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn pad_corner_void_start_pick(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let params = parse_pad_corner_void_args(&payload)?;
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_PadCornerVoid_StartPick",
            params,
            Some("pad_corner_void"),
            false,
            600_000,
        )?;
        parse_skill_json_ok(
            &result,
            "PAD_CORNER_VOID_PICK_INVALID",
            "Failed to start interactive pad corner void mode in Allegro.",
            "PAD_CORNER_VOID_PICK_FAILED",
            "Failed to start interactive pad corner void mode in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn pad_corner_void_apply_selected(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let params = parse_pad_corner_void_args(&payload)?;
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_PadCornerVoid_ApplySelected",
            params,
            Some("pad_corner_void"),
            false,
            120_000,
        )?;
        parse_skill_json_ok(
            &result,
            "PAD_CORNER_VOID_APPLY_INVALID",
            "Failed to apply pad corner voiding in Allegro.",
            "PAD_CORNER_VOID_APPLY_FAILED",
            "Failed to void corners on selected pads in Allegro.",
        )
    })
    .await
}

// ── PCB Color Presets ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn color_preset_get_context(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_ColorPreset_GetContext",
            vec![],
            Some("color_preset"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "COLOR_PRESET_CONTEXT_INVALID",
            "Failed to read color preset context from Allegro.",
            "COLOR_PRESET_CONTEXT_FAILED",
            "Failed to read board context in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn color_preset_apply(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let preset_id = string_field(&payload, "presetId", "ad").to_lowercase();
        if !matches!(
            preset_id.as_str(),
            "ad" | "kicad" | "lceda" | "pads-green" | "pads-red" | "allegro-soft" | "klj"
        ) {
            return Err(CommandError::new(
                "COLOR_PRESET_ID_INVALID",
                "Unsupported color preset identifier.",
                preset_id,
            ));
        }
        let highlight_gnd = bool_field(&payload, "highlightGnd", true);
        let gnd_color = (number_field(&payload, "gndColor", 0.0).round() as i64).clamp(0, 192);
        let global_alpha =
            (number_field(&payload, "transparencyGlobal", 179.0).round() as i64).clamp(0, 255);
        let shape_alpha =
            (number_field(&payload, "transparencyShape", 77.0).round() as i64).clamp(0, 255);
        let reset_palette = bool_field(&payload, "resetPalette", true);

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_ColorPreset_Apply",
            vec![
                Value::String(preset_id),
                Value::Bool(highlight_gnd),
                json!(gnd_color),
                json!(global_alpha),
                json!(shape_alpha),
                Value::Bool(reset_palette),
            ],
            Some("color_preset"),
            false,
            60_000,
        )?;
        parse_skill_json_ok(
            &result,
            "COLOR_PRESET_APPLY_INVALID",
            "Failed to apply color preset in Allegro.",
            "COLOR_PRESET_APPLY_FAILED",
            "Failed to apply color preset in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn color_preset_restore_backup(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_ColorPreset_RestoreBackup",
            vec![],
            Some("color_preset"),
            false,
            60_000,
        )?;
        parse_skill_json_ok(
            &result,
            "COLOR_PRESET_RESTORE_INVALID",
            "Failed to restore previous board colors in Allegro.",
            "COLOR_PRESET_RESTORE_FAILED",
            "No backup snapshot available.",
        )
    })
    .await
}

#[tauri::command]
pub async fn color_preset_capture_board(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_ColorPreset_CaptureBoard",
            vec![],
            Some("color_preset"),
            false,
            60_000,
        )?;
        parse_skill_json_ok(
            &result,
            "COLOR_PRESET_CAPTURE_INVALID",
            "Failed to capture current board colors from Allegro.",
            "COLOR_PRESET_CAPTURE_FAILED",
            "Failed to capture board colors.",
        )
    })
    .await
}

#[tauri::command]
pub async fn color_preset_apply_custom(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let entries = string_field(&payload, "entries", "");
        if entries.is_empty() {
            return Err(CommandError::new(
                "COLOR_PRESET_ENTRIES_EMPTY",
                "Custom color scheme has no layer entries.",
                String::new(),
            ));
        }
        let global_alpha =
            (number_field(&payload, "transparencyGlobal", 179.0).round() as i64).clamp(0, 255);
        let shape_alpha =
            (number_field(&payload, "transparencyShape", 77.0).round() as i64).clamp(0, 255);

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_ColorPreset_ApplyCustom",
            vec![
                Value::String(entries),
                json!(global_alpha),
                json!(shape_alpha),
            ],
            Some("color_preset"),
            false,
            60_000,
        )?;
        parse_skill_json_ok(
            &result,
            "COLOR_PRESET_CUSTOM_INVALID",
            "Failed to apply custom color scheme in Allegro.",
            "COLOR_PRESET_CUSTOM_FAILED",
            "Failed to apply custom color scheme.",
        )
    })
    .await
}

// ── Library Paths ────────────────────────────────────────────────────────────

static LIB_PATH_TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn lib_path_temp_file(prefix: &str, ext: &str) -> TempFileGuard {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = LIB_PATH_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    TempFileGuard(ascii_temp_dir().join(format!(
        "bf_lp_{prefix}_{}_{}_{}.{ext}",
        std::process::id(),
        stamp,
        seq
    )))
}

fn normalize_lib_path_input(raw: &str) -> String {
    raw.replace(['\r', '\n'], "")
        .trim()
        .replace('\\', "/")
}

fn write_lib_path_input_file(path: &Path, lines: &[String]) -> CommandResult<()> {
    let mut text = String::new();
    for line in lines {
        text.push_str(line);
        text.push('\n');
    }
    let encoded = encode_allegro_text(&text);
    fs::write(path, encoded).map_err(|err| {
        CommandError::new(
            "LIB_PATH_IO_FAILED",
            "Failed to write temporary library path input file.",
            err.to_string(),
        )
    })
}

fn read_lib_path_snapshot_file(
    out_file: &Path,
    invalid_code: &str,
    invalid_msg: &str,
    failed_code: &str,
    failed_default_msg: &str,
) -> CommandResult<Value> {
    let raw_bytes = fs::read(out_file).map_err(|err| {
        CommandError::new(
            invalid_code,
            invalid_msg,
            format!("Failed to read library path snapshot file: {err}"),
        )
    })?;
    let parsed: Value = parse_allegro_json_bytes(&raw_bytes).map_err(|err| {
        CommandError::new(
            invalid_code,
            invalid_msg,
            format!("Invalid library path snapshot JSON: {err}"),
        )
    })?;
    if !parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let err_msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or(failed_default_msg)
            .to_string();
        return Err(CommandError::new(failed_code, err_msg.clone(), err_msg));
    }
    Ok(parsed)
}

fn is_valid_lib_path_var(name: &str) -> bool {
    matches!(name, "psmpath" | "padpath" | "steppath" | "devpath")
}

#[tauri::command]
pub async fn lib_path_get_all(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let out_guard = lib_path_temp_file("get", "json");
        let out_path_str = bridge::to_skill_path(&out_guard.0.to_string_lossy());
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LibPath_GetAllToFile",
            vec![Value::String(out_path_str)],
            Some("lib_path"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "LIB_PATH_GET_INVALID",
            "Failed to read library paths from Allegro.",
            "LIB_PATH_GET_FAILED",
            "Failed to read library paths in Allegro.",
        )?;
        read_lib_path_snapshot_file(
            &out_guard.0,
            "LIB_PATH_GET_INVALID",
            "Failed to read library paths from Allegro.",
            "LIB_PATH_GET_FAILED",
            "Failed to read library paths in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn lib_path_set_var(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let var_name = string_field(&payload, "varName", "").to_lowercase();
        if !is_valid_lib_path_var(&var_name) {
            return Err(CommandError::new(
                "LIB_PATH_VAR_INVALID",
                "Unsupported library path variable name.",
                var_name,
            ));
        }
        let persist_env = bool_field(&payload, "persistEnv", true);
        let paths: Vec<String> = payload
            .get("paths")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(normalize_lib_path_input)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let in_guard = lib_path_temp_file("set_in", "txt");
        let out_guard = lib_path_temp_file("set_out", "json");
        write_lib_path_input_file(&in_guard.0, &paths)?;
        let in_path_str = bridge::to_skill_path(&in_guard.0.to_string_lossy());
        let out_path_str = bridge::to_skill_path(&out_guard.0.to_string_lossy());

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LibPath_SetVarFromFile",
            vec![
                Value::String(var_name),
                Value::String(in_path_str),
                Value::Bool(persist_env),
                Value::String(out_path_str),
            ],
            Some("lib_path"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "LIB_PATH_SET_INVALID",
            "Failed to update library path in Allegro.",
            "LIB_PATH_SET_FAILED",
            "Failed to update library path in Allegro.",
        )?;
        read_lib_path_snapshot_file(
            &out_guard.0,
            "LIB_PATH_SET_INVALID",
            "Failed to update library path in Allegro.",
            "LIB_PATH_SET_FAILED",
            "Failed to update library path in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn lib_path_add_to_vars(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let dir_path = normalize_lib_path_input(&string_field(&payload, "dirPath", ""));
        if dir_path.is_empty() {
            return Err(CommandError::new(
                "LIB_PATH_DIR_EMPTY",
                "Directory path cannot be empty.",
                String::new(),
            ));
        }
        let vars: Vec<String> = payload
            .get("vars")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_lowercase())
                    .filter(|s| is_valid_lib_path_var(s))
                    .collect()
            })
            .unwrap_or_default();
        if vars.is_empty() {
            return Err(CommandError::new(
                "LIB_PATH_VARS_EMPTY",
                "Please select at least one target path variable.",
                String::new(),
            ));
        }
        let persist_env = bool_field(&payload, "persistEnv", true);
        let position = if string_field(&payload, "position", "prepend")
            .eq_ignore_ascii_case("append")
        {
            "append"
        } else {
            "prepend"
        };

        let in_guard = lib_path_temp_file("add_in", "txt");
        let out_guard = lib_path_temp_file("add_out", "json");
        write_lib_path_input_file(&in_guard.0, &[dir_path])?;
        let in_path_str = bridge::to_skill_path(&in_guard.0.to_string_lossy());
        let out_path_str = bridge::to_skill_path(&out_guard.0.to_string_lossy());

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LibPath_AddToVarsFromFile",
            vec![
                Value::String(in_path_str),
                Value::String(vars.join(",")),
                Value::Bool(persist_env),
                Value::String(position.to_string()),
                Value::String(out_path_str),
            ],
            Some("lib_path"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "LIB_PATH_ADD_INVALID",
            "Failed to add library path in Allegro.",
            "LIB_PATH_ADD_FAILED",
            "Failed to add library path in Allegro.",
        )?;
        read_lib_path_snapshot_file(
            &out_guard.0,
            "LIB_PATH_ADD_INVALID",
            "Failed to add library path in Allegro.",
            "LIB_PATH_ADD_FAILED",
            "Failed to add library path in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn lib_path_restore_backup(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let persist_env = bool_field(&payload, "persistEnv", true);
        let out_guard = lib_path_temp_file("restore_out", "json");
        let out_path_str = bridge::to_skill_path(&out_guard.0.to_string_lossy());
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_LibPath_RestoreBackupToFile",
            vec![Value::Bool(persist_env), Value::String(out_path_str)],
            Some("lib_path"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "LIB_PATH_RESTORE_INVALID",
            "Failed to restore previous library paths in Allegro.",
            "LIB_PATH_RESTORE_FAILED",
            "No library path backup available.",
        )?;
        read_lib_path_snapshot_file(
            &out_guard.0,
            "LIB_PATH_RESTORE_INVALID",
            "Failed to restore previous library paths in Allegro.",
            "LIB_PATH_RESTORE_FAILED",
            "No library path backup available.",
        )
    })
    .await
}

// ── Quick XNet ───────────────────────────────────────────────────────────────

fn is_valid_xnet_custom_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name.bytes().all(|b| {
            (33..=126).contains(&b)
                && !matches!(
                    b,
                    b'"' | b'\'' | b'\\' | b',' | b';' | b'(' | b')' | b'{' | b'}'
                )
        })
}

fn parse_quick_xnet_args(payload: &Value) -> CommandResult<Vec<Value>> {
    let action_mode = if string_field(payload, "actionMode", "create")
        .eq_ignore_ascii_case("remove")
    {
        "remove"
    } else {
        "create"
    };
    let skip_power_nets = bool_field(payload, "skipPowerNets", true);
    let only_discrete = bool_field(payload, "onlyDiscrete", true);
    let overwrite_existing = bool_field(payload, "overwriteExisting", false);

    let raw_naming = string_field(payload, "namingMode", "auto");
    let naming_mode = match raw_naming.trim().to_ascii_lowercase().as_str() {
        "left" => "left",
        "right" => "right",
        "custom" => "custom",
        _ => "auto",
    };
    let custom_name = string_field(payload, "customName", "").trim().to_string();

    if action_mode == "create" && naming_mode == "custom" && !is_valid_xnet_custom_name(&custom_name)
    {
        return Err(CommandError::new(
            "QUICK_XNET_CUSTOM_NAME_INVALID",
            "Custom XNet name must be non-empty ASCII without spaces or quotes.",
            String::new(),
        ));
    }

    Ok(vec![
        Value::String(action_mode.to_string()),
        Value::Bool(skip_power_nets),
        Value::Bool(only_discrete),
        Value::Bool(overwrite_existing),
        Value::String(naming_mode.to_string()),
        Value::String(custom_name),
    ])
}

#[tauri::command]
pub async fn quick_xnet_get_context(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_GetContext",
            vec![],
            Some("quick_xnet"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_CONTEXT_INVALID",
            "Failed to read XNet context from Allegro.",
            "QUICK_XNET_CONTEXT_FAILED",
            "Failed to read board XNet context in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_start_pick(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let params = parse_quick_xnet_args(&payload)?;
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_StartPick",
            params,
            Some("quick_xnet"),
            false,
            600_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_PICK_INVALID",
            "Failed to start interactive Quick XNet mode in Allegro.",
            "QUICK_XNET_PICK_FAILED",
            "Failed to start interactive Quick XNet mode in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_apply_selected(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let params = parse_quick_xnet_args(&payload)?;
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_ApplySelected",
            params,
            Some("quick_xnet"),
            false,
            120_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_APPLY_INVALID",
            "Failed to apply Quick XNet on selected components in Allegro.",
            "QUICK_XNET_APPLY_FAILED",
            "Failed to update XNets for selected components in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_remove_by_comp(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let refdes_csv = join_string_array_or_field(&payload, "refdesList", "");
        if refdes_csv.is_empty() {
            return Err(CommandError::new(
                "QUICK_XNET_REFDES_EMPTY",
                "Component RefDes list cannot be empty.",
                String::new(),
            ));
        }
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_RemoveByComp",
            vec![Value::String(refdes_csv)],
            Some("quick_xnet"),
            false,
            60_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_REMOVE_INVALID",
            "Failed to remove XNet model assignment in Allegro.",
            "QUICK_XNET_REMOVE_FAILED",
            "Failed to remove XNet in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_focus(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let xnet_name = string_field(&payload, "xnetName", "");
        if xnet_name.is_empty() {
            return Err(CommandError::new(
                "QUICK_XNET_NAME_EMPTY",
                "XNet name cannot be empty.",
                String::new(),
            ));
        }
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_FocusXnet",
            vec![Value::String(xnet_name)],
            Some("quick_xnet"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_FOCUS_INVALID",
            "Failed to focus XNet in Allegro.",
            "QUICK_XNET_FOCUS_FAILED",
            "Failed to highlight XNet in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_clear_highlight(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_ClearHighlight",
            vec![],
            Some("quick_xnet"),
            false,
            15_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_CLEAR_HL_INVALID",
            "Failed to clear XNet highlight in Allegro.",
            "QUICK_XNET_CLEAR_HL_FAILED",
            "Failed to clear XNet highlight in Allegro.",
        )
    })
    .await
}

fn quick_xnet_temp_file(prefix: &str, ext: &str) -> TempFileGuard {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let seq = LIB_PATH_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    TempFileGuard(ascii_temp_dir().join(format!(
        "bf_qx_{prefix}_{}_{}_{}.{ext}",
        std::process::id(),
        stamp,
        seq
    )))
}

fn sanitize_plan_cell(raw: &str) -> String {
    raw.replace(['\t', '\r', '\n'], "").trim().to_string()
}

fn build_quick_xnet_stage_plan_lines(payload: &Value) -> CommandResult<Vec<String>> {
    let items = payload
        .get("items")
        .and_then(|v| v.as_array())
        .ok_or_else(|| {
            CommandError::new(
                "QUICK_XNET_STAGE_EMPTY",
                "Staged XNet list cannot be empty.",
                String::new(),
            )
        })?;
    if items.is_empty() {
        return Err(CommandError::new(
            "QUICK_XNET_STAGE_EMPTY",
            "Staged XNet list cannot be empty.",
            String::new(),
        ));
    }

    let mut lines = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let refdes = sanitize_plan_cell(&string_field(item, "refdes", ""));
        let pin1 = sanitize_plan_cell(&string_field(item, "pin1", ""));
        let pin2 = sanitize_plan_cell(&string_field(item, "pin2", ""));
        if refdes.is_empty() || pin1.is_empty() || pin2.is_empty() {
            return Err(CommandError::new(
                "QUICK_XNET_STAGE_ROW_INVALID",
                format!("Row {} is missing RefDes or pin numbers.", idx + 1),
                String::new(),
            ));
        }
        let raw_mode = string_field(item, "namingMode", "auto");
        let mode = match raw_mode.trim().to_ascii_lowercase().as_str() {
            "member" => "member",
            "custom" => "custom",
            _ => "auto",
        };
        let target_val = sanitize_plan_cell(&string_field(item, "targetValue", ""));
        if mode == "member" && target_val.is_empty() {
            return Err(CommandError::new(
                "QUICK_XNET_STAGE_ROW_INVALID",
                format!("Row {} ({refdes}) requires a member net name.", idx + 1),
                String::new(),
            ));
        }
        if mode == "custom" && !is_valid_xnet_custom_name(&target_val) {
            return Err(CommandError::new(
                "QUICK_XNET_CUSTOM_NAME_INVALID",
                format!(
                    "Row {} ({refdes}) has an invalid custom XNet name.",
                    idx + 1
                ),
                String::new(),
            ));
        }
        lines.push(format!("{refdes}\t{pin1}\t{pin2}\t{mode}\t{target_val}"));
    }

    Ok(lines)
}

#[tauri::command]
pub async fn quick_xnet_start_stage_pick(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let skip_power_nets = bool_field(&payload, "skipPowerNets", true);
        let only_discrete = bool_field(&payload, "onlyDiscrete", true);
        let overwrite_existing = bool_field(&payload, "overwriteExisting", false);
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_StartStagePick",
            vec![
                Value::Bool(skip_power_nets),
                Value::Bool(only_discrete),
                Value::Bool(overwrite_existing),
            ],
            Some("quick_xnet"),
            false,
            600_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_STAGE_PICK_INVALID",
            "Failed to start Quick XNet component picker in Allegro.",
            "QUICK_XNET_STAGE_PICK_FAILED",
            "Failed to start Quick XNet component picker in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_inspect_selected(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let skip_power_nets = bool_field(&payload, "skipPowerNets", true);
        let only_discrete = bool_field(&payload, "onlyDiscrete", true);
        let overwrite_existing = bool_field(&payload, "overwriteExisting", false);
        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_InspectSelected",
            vec![
                Value::Bool(skip_power_nets),
                Value::Bool(only_discrete),
                Value::Bool(overwrite_existing),
            ],
            Some("quick_xnet"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_INSPECT_INVALID",
            "Failed to inspect selected components in Allegro.",
            "QUICK_XNET_INSPECT_FAILED",
            "Failed to inspect selected components in Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_commit_staged(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let lines = build_quick_xnet_stage_plan_lines(&payload)?;
        let overwrite_existing = bool_field(&payload, "overwriteExisting", true);
        let plan_guard = quick_xnet_temp_file("stage_plan", "tsv");
        write_lib_path_input_file(&plan_guard.0, &lines)?;
        let plan_path = plan_guard.0.to_string_lossy().replace('\\', "/");

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_CommitStaged",
            vec![Value::String(plan_path), Value::Bool(overwrite_existing)],
            Some("quick_xnet"),
            false,
            120_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_COMMIT_INVALID",
            "Failed to write staged XNets to Allegro.",
            "QUICK_XNET_COMMIT_FAILED",
            "Failed to write staged XNets to Allegro.",
        )
    })
    .await
}

#[tauri::command]
pub async fn quick_xnet_rename(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let xnet_name = string_field(&payload, "xnetName", "").trim().to_string();
        if xnet_name.is_empty() {
            return Err(CommandError::new(
                "QUICK_XNET_NAME_EMPTY",
                "XNet name cannot be empty.",
                String::new(),
            ));
        }
        let raw_mode = string_field(&payload, "mode", "member");
        let mode = match raw_mode.trim().to_ascii_lowercase().as_str() {
            "auto" => "auto",
            "custom" => "custom",
            _ => "member",
        };
        let target_value = string_field(&payload, "targetValue", "").trim().to_string();
        if mode == "member" && target_value.is_empty() {
            return Err(CommandError::new(
                "QUICK_XNET_TARGET_EMPTY",
                "Target member net name cannot be empty.",
                String::new(),
            ));
        }
        if mode == "custom" && !is_valid_xnet_custom_name(&target_value) {
            return Err(CommandError::new(
                "QUICK_XNET_CUSTOM_NAME_INVALID",
                "Custom XNet name must be non-empty ASCII without spaces or quotes.",
                String::new(),
            ));
        }
        let rename_source_net = string_field(&payload, "renameSourceNet", "")
            .trim()
            .to_string();

        let result = bridge::execute_allegro_command(
            &app,
            "boomflow_QuickXnet_RenameXnet",
            vec![
                Value::String(xnet_name),
                Value::String(mode.to_string()),
                Value::String(target_value),
                Value::String(rename_source_net),
            ],
            Some("quick_xnet"),
            false,
            30_000,
        )?;
        parse_skill_json_ok(
            &result,
            "QUICK_XNET_RENAME_INVALID",
            "Failed to rename XNet in Allegro.",
            "QUICK_XNET_RENAME_FAILED",
            "Failed to rename XNet in Allegro.",
        )
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_quick_xnet_args_defaults_and_remove_mode() {
        let defaults = parse_quick_xnet_args(&json!({})).expect("defaults");
        assert_eq!(
            defaults,
            vec![
                Value::String("create".to_string()),
                Value::Bool(true),
                Value::Bool(true),
                Value::Bool(false),
                Value::String("auto".to_string()),
                Value::String(String::new()),
            ]
        );

        let custom = parse_quick_xnet_args(&json!({
            "actionMode": "REMOVE",
            "skipPowerNets": false,
            "onlyDiscrete": false,
            "overwriteExisting": true
        }))
        .expect("remove mode");
        assert_eq!(
            custom,
            vec![
                Value::String("remove".to_string()),
                Value::Bool(false),
                Value::Bool(false),
                Value::Bool(true),
                Value::String("auto".to_string()),
                Value::String(String::new()),
            ]
        );

        let left_mode = parse_quick_xnet_args(&json!({
            "actionMode": "create",
            "namingMode": "LEFT"
        }))
        .expect("left naming");
        assert_eq!(left_mode[4], Value::String("left".to_string()));

        let custom_named = parse_quick_xnet_args(&json!({
            "actionMode": "create",
            "namingMode": "custom",
            "customName": " DDR_CH1/CS0_C "
        }))
        .expect("custom naming");
        assert_eq!(custom_named[4], Value::String("custom".to_string()));
        assert_eq!(custom_named[5], Value::String("DDR_CH1/CS0_C".to_string()));

        assert!(parse_quick_xnet_args(&json!({
            "actionMode": "create",
            "namingMode": "custom",
            "customName": "   "
        }))
        .is_err());

        assert!(parse_quick_xnet_args(&json!({
            "actionMode": "create",
            "namingMode": "custom",
            "customName": "BAD NAME"
        }))
        .is_err());
    }

    #[test]
    fn build_quick_xnet_stage_plan_lines_formats_and_validates() {
        let lines = build_quick_xnet_stage_plan_lines(&json!({
            "items": [
                { "refdes": "R1", "pin1": "1", "pin2": "2", "namingMode": "member", "targetValue": "DDR_CS0" },
                { "refdes": "R2", "pin1": "1", "pin2": "2", "namingMode": "auto", "targetValue": "" },
                { "refdes": "RN3", "pin1": "1", "pin2": "8", "namingMode": "custom", "targetValue": "MY_BUS/0" }
            ]
        }))
        .expect("valid staged plan");
        assert_eq!(
            lines,
            vec![
                "R1\t1\t2\tmember\tDDR_CS0".to_string(),
                "R2\t1\t2\tauto\t".to_string(),
                "RN3\t1\t8\tcustom\tMY_BUS/0".to_string(),
            ]
        );

        assert!(build_quick_xnet_stage_plan_lines(&json!({ "items": [] })).is_err());
        assert!(build_quick_xnet_stage_plan_lines(&json!({
            "items": [{ "refdes": "R1", "pin1": "1", "pin2": "2", "namingMode": "custom", "targetValue": "HAS SPACE" }]
        }))
        .is_err());
    }

    #[test]
    fn normalize_lib_path_input_converts_backslashes_and_strips_newlines() {
        assert_eq!(
            normalize_lib_path_input("  D:\\Cadence\\new_lib\\test\r\n "),
            "D:/Cadence/new_lib/test"
        );
        assert_eq!(
            normalize_lib_path_input("X:/EDA_Lib/01_Standard/PCB_Footprints"),
            "X:/EDA_Lib/01_Standard/PCB_Footprints"
        );
    }

    #[test]
    fn read_lib_path_snapshot_file_decodes_utf8_and_gbk_paths() {
        let guard = lib_path_temp_file("test_snap", "json");
        let payload = "{\"ok\":true,\"designName\":\"test.brd\",\"envFile\":\"D:/Cadence/SPB_Data/pcbenv/env\",\"hasBackup\":false,\"paths\":{\"psmpath\":[{\"path\":\"D:/封装库/PSM\",\"exists\":true,\"isRelative\":false}],\"padpath\":[],\"steppath\":[],\"devpath\":[]}}";
        let encoded = encode_allegro_text(payload);
        fs::write(&guard.0, encoded).expect("write test snapshot");

        let parsed = read_lib_path_snapshot_file(
            &guard.0,
            "INVALID",
            "invalid",
            "FAILED",
            "failed",
        )
        .expect("parse GBK snapshot");
        assert_eq!(
            parsed["paths"]["psmpath"][0]["path"].as_str(),
            Some("D:/封装库/PSM")
        );
    }
}
