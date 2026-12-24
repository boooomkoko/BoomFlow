//! Allegro PCB layout workflow commands: diff via keepout, pad corner void, color presets, and library paths.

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_lib_path_input_converts_backslashes_and_strips_newlines() {
        assert_eq!(
            normalize_lib_path_input("  D:\\Cadence\\new_lib\\test\r\n "),
            "D:/Cadence/new_lib/test"
        );
        assert_eq!(
            normalize_lib_path_input("X:/07_HQ_RD/21_HW/62_Technical/33_EE_EDA_Library"),
            "X:/07_HQ_RD/21_HW/62_Technical/33_EE_EDA_Library"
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
