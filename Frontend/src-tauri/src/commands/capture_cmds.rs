//! OrCAD Capture schematic bridge commands (BOM, NC annotation, reannotate, off-page, property manager).

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    models::BridgeCommandResult,
    util::{run_blocking_command, string_field},
};

fn unsupported_capture_bom() -> Value {
    json!({
      "designName": "",
      "totalParts": 0,
      "items": [],
      "message": "Capture bridge returned an empty BOM result."
    })
}

#[tauri::command]
pub async fn get_capture_bom_data(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::capture_command_with_selected_design(
            &app,
            "getBomData",
            payload,
            300_000,
        )?;
        Ok(result.result.unwrap_or_else(unsupported_capture_bom))
    })
    .await
}

#[tauri::command]
pub async fn annotate_capture_parts(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let action = string_field(&payload, "action", "toggle").to_lowercase();
        let normalized_action = match action.as_str() {
            "mark" => "mark",
            "clear" => "clear",
            _ => "toggle",
        };
        let custom_prop_enabled = payload
            .get("customPropEnabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let custom_prop_name = payload
            .get("customPropName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let custom_prop_value = payload
            .get("customPropValue")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let custom_prop_clear_mode = match payload
            .get("customPropClearMode")
            .and_then(Value::as_str)
            .unwrap_or("delete")
            .trim()
            .to_lowercase()
            .as_str()
        {
            "empty" => "empty",
            "restore" => "restore",
            _ => "delete",
        };
        let custom_prop_clear_value = payload
            .get("customPropClearValue")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let effective_custom_enabled = custom_prop_enabled && !custom_prop_name.is_empty();
        let raw_value_prefix = payload
            .get("valuePrefix")
            .and_then(Value::as_str)
            .map(str::to_string);
        let value_prefix = match raw_value_prefix {
            Some(v) if !v.is_empty() => v,
            Some(_) if effective_custom_enabled => String::new(),
            _ => "NC/".to_string(),
        };
        let grey_part = payload
            .get("greyPart")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let result = bridge::capture_command(
            &app,
            "annotateSelectedParts",
            json!({
              "marker": "nc",
              "action": normalized_action,
              "valuePrefix": value_prefix,
              "greyPart": grey_part,
              "customPropEnabled": effective_custom_enabled,
              "customPropName": custom_prop_name,
              "customPropValue": custom_prop_value,
              "customPropClearMode": custom_prop_clear_mode,
              "customPropClearValue": custom_prop_clear_value
            }),
            300_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "processedCount": 0,
              "successCount": 0,
              "failedCount": 0,
              "markedCount": 0,
              "clearedCount": 0,
              "items": [],
              "failures": [],
              "message": "Capture bridge returned an empty annotation result."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn inspect_capture_selected_parts(
    app: AppHandle,
    payload: Option<Value>,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let payload = payload.unwrap_or_else(|| json!({}));
        let custom_prop_enabled = payload
            .get("customPropEnabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let custom_prop_name = payload
            .get("customPropName")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let custom_prop_value = payload
            .get("customPropValue")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let effective_custom_enabled = custom_prop_enabled && !custom_prop_name.is_empty();

        let raw_nc_prefix = payload
            .get("ncPrefix")
            .and_then(Value::as_str)
            .map(str::to_string);
        let nc_prefix = match raw_nc_prefix {
            Some(v) if !v.is_empty() => v,
            Some(_) if effective_custom_enabled => String::new(),
            _ => "NC/".to_string(),
        };

        let result = bridge::capture_command(
            &app,
            "inspectSelectedParts",
            json!({
              "ncPrefix": nc_prefix,
              "customPropEnabled": effective_custom_enabled,
              "customPropName": custom_prop_name,
              "customPropValue": custom_prop_value
            }),
            30_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "selectedCount": 0,
              "items": [],
              "message": "No selected part instances found."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn capture_reannotate(
    app: AppHandle,
    payload: Value,
) -> CommandResult<BridgeCommandResult> {
    run_blocking_command(move || {
        let items = payload
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if items.is_empty() {
            return Err(CommandError::new(
                "REANNOTATE_EMPTY",
                "No items to reannotate.",
                String::new(),
            ));
        }
        bridge::capture_command(&app, "reannotate", json!({ "items": items }), 300_000)
    })
    .await
}

#[tauri::command]
pub async fn create_capture_offpage(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let direction = string_field(&payload, "direction", "input").to_lowercase();
        let normalized_direction = match direction.as_str() {
            "output" => "output",
            "bidirectional" => "bidirectional",
            _ => "input",
        };
        let mode = string_field(&payload, "mode", "offpage").to_lowercase();
        let normalized_mode = if mode == "wire-net" {
            "wire-net"
        } else {
            "offpage"
        };
        let expand_part_pins = payload
            .get("expandPartPins")
            .and_then(Value::as_bool)
            .unwrap_or(normalized_mode == "wire-net");
        let wire_length_doc = payload
            .get("wireLengthDoc")
            .and_then(Value::as_i64)
            .filter(|v| *v >= 0 && *v <= 500)
            .unwrap_or(0);

        let result = bridge::capture_command(
            &app,
            "createOffpage",
            json!({
              "direction": normalized_direction,
              "mode": normalized_mode,
              "expandPartPins": expand_part_pins,
              "wireLengthDoc": wire_length_doc
            }),
            300_000,
        )?;

        Ok(result.result.unwrap_or_else(|| {
            json!({
              "placedCount": 0,
              "createdCount": 0,
              "replacedCount": 0,
              "failedCount": 0,
              "items": [],
              "failures": [],
              "message": "No connectors were created. Check that objects are selected in Capture."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn inspect_capture_offpage_selection(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::capture_command(&app, "inspectOffpageSelection", json!({}), 30_000)?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "activePageName": "",
              "selectedCount": 0,
              "summary": { "offpage": 0, "wire": 0, "pin": 0, "port": 0, "part": 0 },
              "items": []
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn flip_capture_offpage_direction(app: AppHandle) -> CommandResult<Value> {
    run_blocking_command(move || {
        let result = bridge::capture_command(&app, "flipOffpageDirection", json!({}), 120_000)?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "placedCount": 0,
              "createdCount": 0,
              "replacedCount": 0,
              "skippedCount": 0,
              "failedCount": 0,
              "items": [],
              "failures": [],
              "message": "No off-page connectors selected to flip."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn realign_capture_offpage_names(
    app: AppHandle,
    payload: Option<Value>,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let payload = payload.unwrap_or_else(|| json!({}));
        let scope = string_field(&payload, "scope", "selection").to_lowercase();
        let normalized_scope = if scope == "page" { "page" } else { "selection" };
        let fallback_to_page = payload
            .get("fallbackToPage")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let result = bridge::capture_command(
            &app,
            "realignOffpageNames",
            json!({
              "scope": normalized_scope,
              "fallbackToPage": fallback_to_page
            }),
            60_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "alignedCount": 0,
              "skippedCount": 0,
              "scope": normalized_scope,
              "message": "No off-page labels aligned."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn audit_capture_offpage(
    app: AppHandle,
    payload: Option<Value>,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let payload = payload.unwrap_or_else(|| json!({}));
        let scope = string_field(&payload, "scope", "page").to_lowercase();
        let normalized_scope = if scope == "design" { "design" } else { "page" };
        let result = bridge::capture_command(
            &app,
            "auditOffpage",
            json!({ "scope": normalized_scope }),
            180_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "scope": normalized_scope,
              "designName": "",
              "rootSchematicName": "",
              "activePageName": "",
              "scannedPageCount": 0,
              "totalOffpages": 0,
              "connectedCount": 0,
              "missingItems": [],
              "orphanItems": [],
              "message": "No audit data returned."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn apply_capture_offpage_missing(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let direction = string_field(&payload, "direction", "input").to_lowercase();
        let normalized_direction = match direction.as_str() {
            "output" => "output",
            "bidirectional" => "bidirectional",
            _ => "input",
        };
        let scope = string_field(&payload, "scope", "page").to_lowercase();
        let normalized_scope = if scope == "design" { "design" } else { "page" };
        let connector_side = if normalized_direction == "input" {
            "left"
        } else {
            "right"
        };
        let selected_items = payload
            .get("selectedItems")
            .cloned()
            .unwrap_or_else(|| json!([]));

        let result = bridge::capture_command(
            &app,
            "applyOffpage",
            json!({
              "mode": "smart",
              "scope": normalized_scope,
              "direction": normalized_direction,
              "connectorSide": connector_side,
              "selectedItems": selected_items
            }),
            300_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "placedCount": 0,
              "skippedCount": 0,
              "failedCount": 0,
              "failures": [],
              "message": "No missing off-page items applied."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn select_capture_offpage_by_net(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let net_name = string_field(&payload, "netName", "");
        let page_name = string_field(&payload, "pageName", "");
        let schematic_name = string_field(&payload, "schematicName", "");
        let raw_page_name = string_field(&payload, "rawPageName", "");
        let result = bridge::capture_command(
            &app,
            "selectOffpageByNet",
            json!({
              "netName": net_name,
              "pageName": page_name,
              "schematicName": schematic_name,
              "rawPageName": raw_page_name
            }),
            30_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "selectedCount": 0,
              "netName": net_name,
              "message": "No matching off-page connector found."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn get_capture_property_manager_data(
    app: AppHandle,
    payload: Option<Value>,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let raw = payload.unwrap_or_else(|| json!({}));
        let scope = match string_field(&raw, "scope", "design")
            .to_lowercase()
            .as_str()
        {
            "page" => "page",
            "selection" => "selection",
            _ => "design",
        };
        let result = bridge::capture_command(
            &app,
            "getPropertyManagerData",
            json!({ "scope": scope }),
            120_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "scope": scope,
              "designName": "",
              "rootSchematicName": "",
              "activePageName": "",
              "pages": [],
              "propertyColumns": [],
              "readOnlyColumns": [],
              "totalCount": 0,
              "items": []
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn locate_capture_part(app: AppHandle, payload: Value) -> CommandResult<Value> {
    run_blocking_command(move || {
        let object_id = string_field(&payload, "objectId", "");
        let occ_id = string_field(&payload, "occId", "");
        let sch_occ_id = string_field(&payload, "schOccId", "");
        let hier_path = string_field(&payload, "hierPath", "");
        let refdes = string_field(&payload, "refdes", "");
        let page_name = string_field(&payload, "pageName", "");
        let schematic_name = string_field(&payload, "schematicName", "");
        let raw_page_name = string_field(&payload, "rawPageName", "");
        let zoom = payload
            .get("zoom")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let zoom_out_steps = payload
            .get("zoomOutSteps")
            .and_then(Value::as_i64)
            .unwrap_or(1)
            .clamp(0, 4);
        if occ_id.is_empty() && object_id.is_empty() && refdes.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "occId, objectId or refdes is required to locate a part.",
                String::new(),
            ));
        }
        let result = bridge::capture_command(
            &app,
            "locateCapturePart",
            json!({
              "objectId": object_id,
              "occId": occ_id,
              "schOccId": sch_occ_id,
              "hierPath": hier_path,
              "refdes": refdes,
              "pageName": page_name,
              "schematicName": schematic_name,
              "rawPageName": raw_page_name,
              "zoom": zoom,
              "zoomOutSteps": zoom_out_steps
            }),
            30_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "located": false,
              "objectId": object_id,
              "occId": occ_id,
              "refdes": refdes,
              "pageName": page_name,
              "pageSwitched": false,
              "zoomed": false,
              "selectedCount": 0,
              "message": "Target part not found."
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn update_capture_part_properties(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let prop_name = string_field(&payload, "propName", "");
        let prop_value = payload
            .get("propValue")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let targets = payload
            .get("targets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if prop_name.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Property name is required.",
                String::new(),
            ));
        }
        if targets.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "At least one target part is required.",
                String::new(),
            ));
        }
        let result = bridge::capture_command(
            &app,
            "updatePartProperties",
            json!({
              "propName": prop_name,
              "propValue": prop_value,
              "targets": targets
            }),
            60_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "propName": prop_name,
              "propValue": prop_value,
              "updatedCount": 0,
              "failedCount": 0,
              "updatedIds": [],
              "failures": []
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn delete_capture_part_property(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let prop_name = string_field(&payload, "propName", "");
        let targets = payload
            .get("targets")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if prop_name.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "Property name is required.",
                String::new(),
            ));
        }
        if targets.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "At least one target part is required.",
                String::new(),
            ));
        }
        let result = bridge::capture_command(
            &app,
            "deletePartProperty",
            json!({
              "propName": prop_name,
              "targets": targets
            }),
            60_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "propName": prop_name,
              "deletedCount": 0,
              "failedCount": 0,
              "deletedIds": [],
              "failures": []
            })
        }))
    })
    .await
}

#[tauri::command]
pub async fn batch_apply_capture_property_edits(
    app: AppHandle,
    payload: Value,
) -> CommandResult<Value> {
    run_blocking_command(move || {
        let edits = payload
            .get("edits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if edits.is_empty() {
            return Err(CommandError::new(
                "INVALID_PARAM",
                "At least one property edit is required.",
                String::new(),
            ));
        }
        let result = bridge::capture_command(
            &app,
            "batchApplyPropertyEdits",
            json!({ "edits": edits }),
            120_000,
        )?;
        Ok(result.result.unwrap_or_else(|| {
            json!({
              "appliedCount": 0,
              "failedCount": 0,
              "appliedEdits": [],
              "failures": []
            })
        }))
    })
    .await
}
