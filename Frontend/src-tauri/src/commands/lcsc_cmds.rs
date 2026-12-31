//! LCSC library creator, EDIF symbol, footprint, external search, AI recognition, and temp BMP commands.

use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use regex::Regex;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::{
    ai_recognizer, bridge, edif,
    error::{CommandError, CommandResult},
    external_search, footprint, lcsc,
    models::SaveTempSilkBmpResult,
    settings,
    util::{run_blocking_command, string_field},
};

const MAX_TEMP_BMP_BYTES: usize = 20 * 1024 * 1024;

fn validate_bmp_bytes(bytes: &[u8]) -> CommandResult<()> {
    if bytes.len() < 62 {
        return Err(CommandError::new(
            "BMP_BYTES_INVALID",
            "Invalid BMP byte array.",
            String::new(),
        ));
    }
    if bytes.len() > MAX_TEMP_BMP_BYTES {
        return Err(CommandError::new(
            "BMP_BYTES_TOO_LARGE",
            "Temporary BMP is too large.",
            format!("Max allowed size: {} bytes", MAX_TEMP_BMP_BYTES),
        ));
    }
    if bytes[0] != 0x42 || bytes[1] != 0x4d {
        return Err(CommandError::new(
            "BMP_HEADER_INVALID",
            "Temporary BMP header is invalid.",
            String::new(),
        ));
    }
    let header_size = u32::from_le_bytes([bytes[2], bytes[3], bytes[4], bytes[5]]) as usize;
    if header_size > bytes.len() {
        return Err(CommandError::new(
            "BMP_HEADER_INVALID",
            "Temporary BMP file size header is invalid.",
            format!(
                "Header size: {}, payload size: {}",
                header_size,
                bytes.len()
            ),
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn save_temp_silk_bmp(
    app: AppHandle,
    payload: Value,
) -> CommandResult<SaveTempSilkBmpResult> {
    run_blocking_command(move || {
        let bytes = payload
            .get("bytes")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                CommandError::new(
                    "BMP_BYTES_INVALID",
                    "Invalid BMP byte array.",
                    String::new(),
                )
            })?;

        let mut normalized = Vec::with_capacity(bytes.len());
        for (index, item) in bytes.iter().enumerate() {
            let Some(value) = item.as_u64() else {
                return Err(CommandError::new(
                    "BMP_BYTES_INVALID",
                    "BMP data contains invalid byte values.",
                    format!("Index: {}", index),
                ));
            };
            if value > 255 {
                return Err(CommandError::new(
                    "BMP_BYTES_INVALID",
                    "BMP data contains invalid byte values.",
                    format!("Index: {}", index),
                ));
            }
            normalized.push(value as u8);
        }

        validate_bmp_bytes(&normalized)?;
        let dir = bridge::save_temp_bmp_path(&app)?;
        fs::create_dir_all(&dir).map_err(|error| {
            CommandError::new(
                "SAVE_TEMP_SILK_BMP_FAILED",
                "Failed to create temporary BMP directory.",
                error.to_string(),
            )
        })?;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let file_path = dir.join(format!("silk_{}_{}.bmp", now, std::process::id()));
        fs::write(&file_path, normalized).map_err(|error| {
            CommandError::new(
                "SAVE_TEMP_SILK_BMP_FAILED",
                "Failed to write temporary BMP file.",
                error.to_string(),
            )
        })?;
        Ok(SaveTempSilkBmpResult {
            path: file_path.to_string_lossy().to_string(),
        })
    })
    .await
}

#[tauri::command]
pub async fn create_footprint(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || footprint::create_footprint(&app, &payload)).await
}

#[tauri::command]
pub async fn create_symbol(payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let payload: edif::CreateSymbolPayload =
            serde_json::from_value(payload).map_err(|error| {
                CommandError::new(
                    "INVALID_PARAM",
                    "Invalid symbol generation payload.",
                    error.to_string(),
                )
            })?;

        let part_name = payload.part_name.trim().to_string();
        let output_path = payload.output_path.trim().to_string();
        if part_name.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Part name is required.",
                String::new(),
            ));
        }
        if output_path.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Output path is required.",
                String::new(),
            ));
        }
        if payload.pins.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Pin definitions are required.",
                String::new(),
            ));
        }
        if !Regex::new(r#"^[^\\/:*?"<>|]+$"#)
            .expect("valid regex")
            .is_match(&part_name)
        {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Part name contains invalid path characters.",
                part_name,
            ));
        }

        let generated = edif::generate_edif(payload)?;

        Ok(json!({
          "ok": true,
          "via": "local",
          "status": "OK",
          "filePath": generated.edf_path,
          "message": "EDIF file generated. Import in Capture: File -> Import -> EDIF"
        }))
    })
    .await
}

#[tauri::command]
pub async fn search_external(payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let query = string_field(&payload, "query", "");
        if query.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Search query is required.",
                String::new(),
            ));
        }
        let limit = payload
            .get("limit")
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .unwrap_or(10);
        let page = payload
            .get("page")
            .and_then(Value::as_u64)
            .map(|value| value as usize)
            .unwrap_or(1);
        let selected_sources = payload
            .get("sources")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| item.as_str().map(|value| value.trim().to_string()))
            .filter(|value| !value.is_empty())
            .collect::<Vec<_>>();

        let response =
            external_search::search_external_paged(&query, &selected_sources, limit, page);
        serde_json::to_value(response).map_err(|error| {
            CommandError::new(
                "EXTERNAL_SEARCH_SERIALIZE_FAILED",
                "Failed to serialize external search result.",
                error.to_string(),
            )
        })
    })
    .await
}

#[tauri::command]
pub async fn ai_recognize(
    app: AppHandle,
    payload: Value,
) -> CommandResult<ai_recognizer::AiRecognitionResult> {
    run_blocking_command(move || {
        let settings_state = settings::read_settings(&app);
        ai_recognizer::recognize_from_image(&settings_state, payload)
    })
    .await
}

#[tauri::command]
pub async fn lcsc_fetch_component(
    app: AppHandle,
    payload: Value,
) -> CommandResult<lcsc::LcscComponentIr> {
    run_blocking_command(move || {
        let code = string_field(&payload, "lcscCode", "");
        let force_refresh = payload
            .get("forceRefresh")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        lcsc::fetch_component(&app, &code, force_refresh)
    })
    .await
}

#[tauri::command]
pub async fn lcsc_batch_fetch(
    app: AppHandle,
    payload: Value,
) -> CommandResult<lcsc::LcscBatchFetchResult> {
    run_blocking_command(move || {
        let codes = payload
            .get("lcscCodes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let force_refresh = payload
            .get("forceRefresh")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        lcsc::batch_fetch_components(&app, &codes, force_refresh)
    })
    .await
}

#[tauri::command]
pub async fn lcsc_fetch_3d_mesh(
    app: AppHandle,
    payload: Value,
) -> CommandResult<lcsc::LcscModel3dMesh> {
    run_blocking_command(move || {
        let code = string_field(&payload, "lcscCode", "");
        let model_uuid = string_field(&payload, "modelUuid", "");
        lcsc::fetch_3d_mesh(&app, &code, &model_uuid)
    })
    .await
}

#[tauri::command]
pub async fn lcsc_generate_cadence_lib(
    app: AppHandle,
    payload: Value,
) -> CommandResult<lcsc::LcscGenerateResult> {
    run_blocking_command(move || {
        let parsed: lcsc::LcscGeneratePayload =
            serde_json::from_value(payload).map_err(|error| {
                CommandError::new(
                    "INVALID_PARAM",
                    "Invalid LCSC generation payload.",
                    error.to_string(),
                )
            })?;
        lcsc::generate_cadence_library(&app, parsed)
    })
    .await
}

#[tauri::command]
pub async fn lcsc_open_datasheet(
    payload: Value,
) -> CommandResult<lcsc::LcscOpenDatasheetResult> {
    run_blocking_command(move || {
        let code = string_field(&payload, "lcscCode", "");
        let symbol_name = string_field(&payload, "symbolName", "");
        let url = string_field(&payload, "datasheetUrl", "");
        let target_dir = string_field(&payload, "targetDir", "");
        lcsc::open_datasheet(&code, &symbol_name, &url, &target_dir)
    })
    .await
}

#[tauri::command]
pub async fn lcsc_place_in_capture(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let olb_path = string_field(&payload, "olbPath", "");
        let part_number = string_field(&payload, "symbolName", "");
        if olb_path.is_empty() || !Path::new(&olb_path).is_file() {
            return Err(CommandError::new(
                "LCSC_OLB_NOT_FOUND",
                "Target .olb file does not exist.",
                olb_path,
            ));
        }
        if part_number.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Symbol name is required.",
                String::new(),
            ));
        }

        let lcsc_code = string_field(&payload, "lcscCode", "");
        let emit_capture_progress = |percent: u8, message: String| {
            let _ = app.emit(
                "lcsc-job-progress",
                lcsc::ir::LcscProgressEvent {
                    stage: "capture".to_string(),
                    current: 1,
                    total: 1,
                    percent,
                    lcsc_code: lcsc_code.clone(),
                    message,
                },
            );
        };

        emit_capture_progress(
            88,
            format!("已通知 OrCAD Capture 加载 {part_number}，请切换到原理图点击放置（Esc 结束）..."),
        );

        let bridge_result = bridge::capture_command(
            &app,
            "placeFromLibrary",
            json!({
                "olbPath": olb_path.replace('\\', "/"),
                "partNumber": part_number
            }),
            300_000,
        )
        .map_err(|err| {
            let combined = format!("{} {}", err.message, err.detail);
            if combined.contains("NO_ACTIVE_PAGE") {
                CommandError::new(
                    "CAPTURE_NO_ACTIVE_PAGE",
                    "OrCAD Capture 当前未打开原理图页面，请先打开目标原理图页面再放置。",
                    err.detail,
                )
            } else if combined.contains("OLB_OPEN_IN_CAPTURE") {
                CommandError::new(
                    "CAPTURE_OLB_OPEN",
                    "目标 .olb 原理图库正在 OrCAD Capture 中打开且未包含该器件，请先在 Capture 中关闭该 .olb 窗口后重试。",
                    err.detail,
                )
            } else {
                err
            }
        })?;

        let parsed_inner = bridge_result.result.as_ref().and_then(|val| {
            if val.is_object() {
                Some(val.clone())
            } else if let Some(s) = val.as_str() {
                serde_json::from_str::<Value>(s).ok()
            } else {
                None
            }
        });
        let placed = parsed_inner
            .as_ref()
            .and_then(|v| v.get("placed"))
            .and_then(Value::as_bool)
            .unwrap_or(bridge_result.ok);
        let message = parsed_inner
            .as_ref()
            .and_then(|v| v.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        emit_capture_progress(
            100,
            if placed {
                format!("已调起 OrCAD Capture 放置: {part_number}")
            } else {
                format!("已取消 Capture 放置: {part_number}")
            },
        );

        Ok(json!({
            "ok": bridge_result.ok,
            "placed": placed,
            "message": message,
            "via": bridge_result.via,
            "status": bridge_result.status,
            "result": bridge_result.result,
            "olbPath": olb_path,
            "symbolName": part_number
        }))
    })
    .await
}
