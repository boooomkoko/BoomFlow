//! Multi-format 1-click PCB Stackup Importer (pure Rust + AI Vision fallback).
//!
//! Supported sources:
//! 1. Excel `.xlsx` (OOXML zip + XML sharedStrings/worksheets, auto-detects stackup sheet)
//! 2. `.csv` / `.tsv` / `.txt` / Clipboard pasted tables (UTF-8 + GBK auto-decode)
//! 3. Cadence Allegro `.tcfx` / Cross-Section `.xml` / IPC-2581 `.xml` / legacy `.tcf`
//! 4. KiCad `.kicad_pcb` `(stackup ...)`
//! 5. BoomFlow `.json` / `.bfstack.json` stackup profile
//! 6. AI Vision recognition for fab stackup screenshots (PNG/JPG/WebP) & PDFs

use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Read},
    path::Path,
    time::Duration,
};

use regex::Regex;
use reqwest::blocking::Client;
use serde_json::{json, Value};
use zip::ZipArchive;

use crate::{
    error::{CommandError, CommandResult},
    models::SettingsState,
};

use super::{
    ImpedanceRuleConfig, ImpedanceTargetMode, StackupImportResult, StackupLayer, StackupLayerRole,
    StackupProfileExport,
};
use crate::stackup::solver::MM_PER_MIL;

const AI_STACKUP_PROMPT: &str = r#"You are an expert PCB CAM / SI engineer reading a PCB fabricator stackup sheet (e.g., JLCPCB, HQPCB, Shennan, Fastprint, Polar Si9000, or Allegro Cross-Section).
Extract ALL layers from TOP to BOTTOM and any target impedance specs visible, and return ONLY valid JSON (no markdown, no commentary):

{
  "name": "string - stackup title or code if shown",
  "vendor": "string or null - e.g. JLCPCB, HQPCB, Custom",
  "layers": [
    {
      "name": "string - e.g. SOLDERMASK_TOP, TOP, PP1, L2_GND, CORE1, L3_SIG, BOTTOM, SOLDERMASK_BOTTOM",
      "role": "one of: solder_mask, signal, plane, prepreg, core, dielectric",
      "material": "string - e.g. SOLDERMASK, COPPER, 3313, 2116, 7628, 1080, FR-4, S1000-2M, MEGTRON6",
      "thicknessMm": number,
      "dk": number,
      "df": number,
      "copperOz": number or null,
      "notes": "string"
    }
  ],
  "impedanceRules": [
    {
      "name": "string - e.g. 50OHM, 85OHM, 90OHM, 100OHM",
      "mode": "single_ended or differential",
      "targetOhm": number,
      "preferredSpacingMm": number or null
    }
  ]
}

Rules:
- Convert EVERY thickness strictly to millimeters (mm): 1 mil = 0.0254 mm, 1 um = 0.001 mm, 1 oz copper = 0.035 mm, 0.5 oz = 0.0175 mm (or exact finished thickness shown in sheet).
- Always order layers strictly from TOP (first) to BOTTOM (last).
- First conductive copper layer should be named "TOP" (role "signal"), last conductive copper layer "BOTTOM" (role "signal").
- Inner ground/power layers (GND, VCC, PWR, AGND, PGND) use role "plane"; inner signal layers use role "signal".
- Use dielectric role "prepreg" for PP/半固化片 (1080/2116/3313/7628), "core" for Core/芯板, and "solder_mask" for 阻焊/油墨.
- If Dk/Er is not shown on a dielectric row, estimate 4.2 for FR-4/Core, 4.05 for 3313, 4.16 for 2116, 4.4 for 7628, 3.8 for SolderMask.
- Return ONLY the JSON object."#;

/// Decodes arbitrary bytes (UTF-8 with/without BOM, or GBK/GB18030 on Chinese Windows).
fn decode_text_auto(bytes: &[u8]) -> String {
    let slice = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(s) = std::str::from_utf8(slice) {
        return s.to_string();
    }
    let (decoded, _, _) = encoding_rs::GB18030.decode(slice);
    decoded.into_owned()
}

/// Imports a stackup from a local file path, auto-detecting the format from extension & content.
pub fn import_from_file(path_str: &str) -> CommandResult<StackupImportResult> {
    let path = Path::new(path_str.trim());
    if !path.is_file() {
        return Err(CommandError::new(
            "STACKUP_FILE_NOT_FOUND",
            "Selected stackup file does not exist.",
            path_str.to_string(),
        ));
    }

    let bytes = fs::read(path).map_err(|err| {
        CommandError::new(
            "STACKUP_FILE_READ_FAILED",
            "Failed to read stackup file.",
            err.to_string(),
        )
    })?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("stackup")
        .to_string();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    match ext.as_str() {
        "xlsx" | "xlsm" => parse_xlsx_bytes(&bytes, &file_name),
        "json" | "bfstack" => {
            let text = decode_text_auto(&bytes);
            parse_json_profile(&text, &file_name)
        }
        "xml" | "tcfx" | "ipc2581" | "cvg" => {
            let text = decode_text_auto(&bytes);
            parse_xml_stackup(&text, &file_name)
        }
        "tcf" => {
            let text = decode_text_auto(&bytes);
            if text.trim_start().starts_with('<') {
                parse_xml_stackup(&text, &file_name)
            } else {
                parse_allegro_tcf_ascii(&text, &file_name)
            }
        }
        "kicad_pcb" => {
            let text = decode_text_auto(&bytes);
            parse_kicad_stackup(&text, &file_name)
        }
        _ => {
            // Check ZIP magic header in case an Excel file has unusual extension
            if bytes.len() >= 4 && &bytes[0..4] == b"PK\x03\x04" {
                return parse_xlsx_bytes(&bytes, &file_name);
            }
            let text = decode_text_auto(&bytes);
            import_from_text(&text, Some(&file_name))
        }
    }
}

/// Imports a stackup from pasted clipboard / raw text (JSON, XML, TCF, KiCad, CSV, TSV, or space-aligned table).
pub fn import_from_text(
    raw_text: &str,
    source_hint: Option<&str>,
) -> CommandResult<StackupImportResult> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "STACKUP_IMPORT_EMPTY",
            "No stackup content provided.",
            String::new(),
        ));
    }
    let name_hint = source_hint.unwrap_or("Imported Stackup");

    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(res) = parse_json_profile(trimmed, name_hint) {
            return Ok(res);
        }
    }
    if trimmed.starts_with('<') {
        if let Ok(res) = parse_xml_stackup(trimmed, name_hint) {
            return Ok(res);
        }
    }
    if trimmed.contains("(stackup") {
        if let Ok(res) = parse_kicad_stackup(trimmed, name_hint) {
            return Ok(res);
        }
    }
    if trimmed.contains("LAYER_TYPE") && trimmed.contains("DIELECTRIC_CONSTANT") {
        if let Ok(res) = parse_allegro_tcf_ascii(trimmed, name_hint) {
            return Ok(res);
        }
    }

    parse_delimited_table(trimmed, name_hint)
}

/// Imports a stackup from one or more screenshots/PDFs via BoomFlow's configured AI Vision provider.
pub fn import_from_ai_image(
    settings: &SettingsState,
    images: &[(String, String)], // (base64, mime_type)
) -> CommandResult<StackupImportResult> {
    if images.is_empty() {
        return Err(CommandError::new(
            "INVALID_PARAM",
            "Please select or paste at least one stackup image or PDF.",
            String::new(),
        ));
    }
    let api_key = settings.ai_api_key.trim().to_string();
    if api_key.is_empty() {
        return Err(CommandError::new(
            "AI_NOT_CONFIGURED",
            "AI API key is not configured. Open Settings to configure your AI provider first.",
            String::new(),
        ));
    }

    let provider = {
        let p = settings.ai_provider.trim().to_lowercase();
        if p.is_empty() { "claude".to_string() } else { p }
    };

    let (default_url, default_model, is_claude) = match provider.as_str() {
        "claude" => (
            "https://api.anthropic.com/v1/messages",
            "claude-sonnet-4-20250514",
            true,
        ),
        "openai" => ("https://api.openai.com/v1/chat/completions", "gpt-4o", false),
        "doubao" => (
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
            "doubao-1.5-thinking-pro-vision",
            false,
        ),
        "qwen" => (
            "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
            "qwen-vl-max",
            false,
        ),
        "zhipu" => (
            "https://open.bigmodel.cn/api/paas/v4/chat/completions",
            "glm-4v-flash",
            false,
        ),
        _ => ("", "", false),
    };

    let api_url = if settings.ai_base_url.trim().is_empty() {
        default_url.to_string()
    } else {
        settings.ai_base_url.trim().to_string()
    };
    let model = if settings.ai_model.trim().is_empty() {
        default_model.to_string()
    } else {
        settings.ai_model.trim().to_string()
    };
    if api_url.is_empty() || model.is_empty() {
        return Err(CommandError::new(
            "AI_PROVIDER_CONFIG_INVALID",
            "AI provider URL or model is missing in Settings.",
            provider,
        ));
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(120))
        .user_agent("BoomFlow/1.0")
        .build()
        .map_err(|err| {
            CommandError::new(
                "AI_CLIENT_INIT_FAILED",
                "Failed to initialize HTTP client for AI stackup recognition.",
                err.to_string(),
            )
        })?;

    let raw_text = if is_claude {
        let mut content = Vec::new();
        for (b64, mime) in images {
            if mime.contains("pdf") {
                content.push(json!({
                    "type": "document",
                    "source": { "type": "base64", "media_type": "application/pdf", "data": b64 }
                }));
            } else {
                content.push(json!({
                    "type": "image",
                    "source": { "type": "base64", "media_type": mime, "data": b64 }
                }));
            }
        }
        content.push(json!({
            "type": "text",
            "text": format!("{AI_STACKUP_PROMPT}\n\nExtract the complete PCB stackup and impedance table from this fab sheet.")
        }));
        let body = json!({
            "model": model,
            "max_tokens": 4096,
            "messages": [{ "role": "user", "content": content }]
        });
        let resp = client
            .post(&api_url)
            .header("x-api-key", &api_key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .map_err(|err| {
                CommandError::new("AI_REQUEST_FAILED", "AI vision request failed.", err.to_string())
            })?;
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(CommandError::new(
                "AI_REQUEST_FAILED",
                format!("AI provider returned HTTP {}", status.as_u16()),
                text.chars().take(400).collect::<String>(),
            ));
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|err| {
            CommandError::new("AI_PARSE_FAILED", "Invalid JSON from AI provider.", err.to_string())
        })?;
        parsed
            .get("content")
            .and_then(Value::as_array)
            .and_then(|arr| {
                arr.iter()
                    .find(|v| v.get("type").and_then(Value::as_str) == Some("text"))
                    .and_then(|v| v.get("text").and_then(Value::as_str))
            })
            .unwrap_or("")
            .to_string()
    } else {
        let mut content = Vec::new();
        for (b64, mime) in images {
            content.push(json!({
                "type": "image_url",
                "image_url": { "url": format!("data:{mime};base64,{b64}") }
            }));
        }
        content.push(json!({
            "type": "text",
            "text": "Extract the complete PCB stackup and impedance specs from this fab sheet."
        }));
        let body = json!({
            "model": model,
            "max_tokens": 4096,
            "messages": [
                { "role": "system", "content": AI_STACKUP_PROMPT },
                { "role": "user", "content": content }
            ]
        });
        let resp = client
            .post(&api_url)
            .header("Authorization", format!("Bearer {api_key}"))
            .json(&body)
            .send()
            .map_err(|err| {
                CommandError::new("AI_REQUEST_FAILED", "AI vision request failed.", err.to_string())
            })?;
        let status = resp.status();
        let text = resp.text().unwrap_or_default();
        if !status.is_success() {
            return Err(CommandError::new(
                "AI_REQUEST_FAILED",
                format!("AI provider returned HTTP {}", status.as_u16()),
                text.chars().take(400).collect::<String>(),
            ));
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|err| {
            CommandError::new("AI_PARSE_FAILED", "Invalid JSON from AI provider.", err.to_string())
        })?;
        parsed
            .pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };

    // Strip markdown fences and parse JSON
    let mut cleaned = raw_text.trim().to_string();
    let fence_re = Regex::new(r"```(?:json)?\s*([\s\S]*?)```").unwrap();
    if let Some(cap) = fence_re.captures(&cleaned) {
        if let Some(inner) = cap.get(1) {
            cleaned = inner.as_str().trim().to_string();
        }
    }
    if let (Some(a), Some(b)) = (cleaned.find('{'), cleaned.rfind('}')) {
        if b > a {
            cleaned = cleaned[a..=b].to_string();
        }
    }

    let mut res = parse_json_profile(&cleaned, "AI Vision Stackup")?;
    res.source_format = "ai-vision".to_string();
    Ok(res)
}

// =============================================================================
// JSON / BoomFlow Profile Parser
// =============================================================================

fn parse_json_profile(text: &str, name_hint: &str) -> CommandResult<StackupImportResult> {
    if let Ok(profile) = serde_json::from_str::<StackupProfileExport>(text) {
        if !profile.layers.is_empty() {
            let layers = normalize_imported_layers(profile.layers);
            return Ok(StackupImportResult {
                source_format: "json".into(),
                profile_name: if profile.name.is_empty() {
                    name_hint.into()
                } else {
                    profile.name
                },
                layers,
                suggested_rules: profile.rules,
                warnings: Vec::new(),
            });
        }
    }

    let val: Value = serde_json::from_str(text).map_err(|err| {
        CommandError::new(
            "STACKUP_JSON_INVALID",
            "Failed to parse stackup JSON.",
            err.to_string(),
        )
    })?;

    let arr = val
        .get("layers")
        .and_then(Value::as_array)
        .or_else(|| val.as_array())
        .ok_or_else(|| {
            CommandError::new(
                "STACKUP_JSON_INVALID",
                "JSON does not contain a 'layers' array.",
                String::new(),
            )
        })?;

    let mut layers = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let name = item
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let role_raw = item
            .get("role")
            .or_else(|| item.get("type"))
            .or_else(|| item.get("layerType"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let mat = item
            .get("material")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let role = classify_layer_role(&name, role_raw, &mat);
        let thick_mm = item
            .get("thicknessMm")
            .or_else(|| item.get("thickness_mm"))
            .and_then(json_num)
            .or_else(|| {
                item.get("thicknessMil")
                    .and_then(json_num)
                    .map(|m| m * MM_PER_MIL)
            })
            .or_else(|| {
                item.get("thickness")
                    .and_then(Value::as_str)
                    .and_then(|s| parse_thickness_to_mm(s, None))
            })
            .or_else(|| item.get("thickness").and_then(json_num))
            .unwrap_or_else(|| default_thickness_for_role(role));

        let dk = item
            .get("dk")
            .or_else(|| item.get("er"))
            .or_else(|| item.get("dielectricConstant"))
            .and_then(json_num)
            .unwrap_or_else(|| default_dk_for_role(role, &mat));
        let df = item
            .get("df")
            .or_else(|| item.get("lossTangent"))
            .and_then(json_num)
            .unwrap_or(0.02);
        let oz = item
            .get("copperOz")
            .or_else(|| item.get("copper_oz"))
            .and_then(json_num)
            .or_else(|| {
                if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                    Some((thick_mm / 0.035 * 10.0).round() / 10.0)
                } else {
                    None
                }
            });
        let notes = item
            .get("notes")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        layers.push(StackupLayer {
            id: format!("imp_{idx}"),
            name,
            role,
            material: if mat.is_empty() {
                default_material_for_role(role).to_string()
            } else {
                mat
            },
            thickness_mm: thick_mm.max(0.005),
            dk: dk.clamp(1.0, 20.0),
            df: df.clamp(0.0, 0.2),
            copper_oz: oz,
            is_negative: item
                .get("isNegative")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            conductivity: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                595_900.0
            } else {
                0.0
            },
            etch_factor: if role == StackupLayerRole::Signal {
                80.0
            } else {
                90.0
            },
            notes,
        });
    }

    if layers.is_empty() {
        return Err(CommandError::new(
            "STACKUP_IMPORT_NO_LAYERS",
            "No valid layers found in JSON.",
            String::new(),
        ));
    }

    let mut suggested_rules = Vec::new();
    if let Some(rules_arr) = val
        .get("impedanceRules")
        .or_else(|| val.get("rules"))
        .and_then(Value::as_array)
    {
        for (idx, r) in rules_arr.iter().enumerate() {
            if let Some(target) = r.get("targetOhm").and_then(json_num) {
                let mode_str = r
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or("single_ended")
                    .to_ascii_lowercase();
                let mode = if mode_str.contains("diff") {
                    ImpedanceTargetMode::Differential
                } else {
                    ImpedanceTargetMode::SingleEnded
                };
                let name = r
                    .get("name")
                    .and_then(Value::as_str)
                    .map(sanitize_cset_name)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| format!("{}OHM", target.round() as i32));
                suggested_rules.push(ImpedanceRuleConfig {
                    id: format!("imp_rule_{idx}"),
                    name,
                    mode,
                    target_ohm: target.clamp(15.0, 200.0),
                    preferred_spacing_mm: r.get("preferredSpacingMm").and_then(json_num),
                    spacing_ratio: None,
                    coplanar_gap_mm: None,
                    topology_override: None,
                    enabled: true,
                    create_spacing_cset: true,
                    spacing_multiplier: 3.0,
                    description: String::new(),
                });
            }
        }
    }

    let profile_name = val
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(name_hint)
        .to_string();

    Ok(StackupImportResult {
        source_format: "json".into(),
        profile_name,
        layers: normalize_imported_layers(layers),
        suggested_rules,
        warnings: Vec::new(),
    })
}

// =============================================================================
// Excel `.xlsx` Pure-Rust OOXML Parser (Zero external Excel crate needed!)
// =============================================================================

fn parse_xlsx_bytes(bytes: &[u8], file_name: &str) -> CommandResult<StackupImportResult> {
    let cursor = Cursor::new(bytes);
    let mut archive = ZipArchive::new(cursor).map_err(|err| {
        CommandError::new(
            "STACKUP_XLSX_INVALID",
            "Failed to open .xlsx file as ZIP archive.",
            err.to_string(),
        )
    })?;

    // 1. Load shared strings table (xl/sharedStrings.xml) if present
    let mut shared_strings: Vec<String> = Vec::new();
    if let Ok(mut entry) = archive.by_name("xl/sharedStrings.xml") {
        let mut xml = String::new();
        let _ = entry.read_to_string(&mut xml);
        shared_strings = parse_xlsx_shared_strings(&xml);
    }

    // 2. Collect all worksheet XML paths
    let mut sheet_names: Vec<String> = Vec::new();
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            let n = entry.name().to_string();
            if n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml") {
                sheet_names.push(n);
            }
        }
    }
    sheet_names.sort();

    if sheet_names.is_empty() {
        return Err(CommandError::new(
            "STACKUP_XLSX_EMPTY",
            "Excel workbook contains no worksheets.",
            file_name.to_string(),
        ));
    }

    // 3. Parse every worksheet and pick the one that yields the richest valid stackup
    let mut best_result: Option<StackupImportResult> = None;
    let mut best_score: usize = 0;

    for sheet_path in &sheet_names {
        let mut xml = String::new();
        if let Ok(mut entry) = archive.by_name(sheet_path) {
            let _ = entry.read_to_string(&mut xml);
        }
        let rows = parse_xlsx_sheet_rows(&xml, &shared_strings);
        if rows.is_empty() {
            continue;
        }
        if let Ok(res) = parse_rows_to_stackup(&rows, file_name, "xlsx") {
            let cond_count = res
                .layers
                .iter()
                .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
                .count();
            let score = cond_count * 10 + res.layers.len();
            if score > best_score {
                best_score = score;
                best_result = Some(res);
            }
        }
    }

    best_result.ok_or_else(|| {
        CommandError::new(
            "STACKUP_XLSX_PARSE_FAILED",
            "Could not locate a valid PCB stackup table in the Excel workbook.",
            format!("Scanned {} sheet(s) in {file_name}", sheet_names.len()),
        )
    })
}

fn decode_xml_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#10;", " ")
        .replace("&#13;", " ")
        .replace("&#9;", " ")
}

fn parse_xlsx_shared_strings(xml: &str) -> Vec<String> {
    let si_re = Regex::new(r"(?s)<si\b[^>]*>(.*?)</si>").unwrap();
    let t_re = Regex::new(r"(?s)<t\b[^>]*>(.*?)</t>").unwrap();
    let mut out = Vec::new();
    for cap in si_re.captures_iter(xml) {
        let inner = &cap[1];
        let mut text = String::new();
        for tcap in t_re.captures_iter(inner) {
            text.push_str(&decode_xml_entities(&tcap[1]));
        }
        out.push(text.trim().to_string());
    }
    out
}

fn col_letters_to_index(cell_ref: &str) -> usize {
    let mut col: usize = 0;
    for ch in cell_ref.chars() {
        if ch.is_ascii_alphabetic() {
            col = col * 26 + ((ch.to_ascii_uppercase() as usize) - ('A' as usize) + 1);
        } else {
            break;
        }
    }
    col.saturating_sub(1)
}

fn parse_xlsx_sheet_rows(xml: &str, shared_strings: &[String]) -> Vec<Vec<String>> {
    let row_re = Regex::new(r"(?s)<row\b[^>]*>(.*?)</row>").unwrap();
    let cell_re = Regex::new(r#"(?s)<c\b([^>]*)>(.*?)</c>"#).unwrap();
    let ref_re = Regex::new(r#"r="([A-Z]+[0-9]+)""#).unwrap();
    let type_re = Regex::new(r#"t="([^"]+)""#).unwrap();
    let v_re = Regex::new(r"(?s)<v[^>]*>(.*?)</v>").unwrap();
    let t_re = Regex::new(r"(?s)<t[^>]*>(.*?)</t>").unwrap();

    let mut rows = Vec::new();
    for rcap in row_re.captures_iter(xml) {
        let row_body = &rcap[1];
        let mut cells_map: HashMap<usize, String> = HashMap::new();
        let mut max_col = 0usize;
        let mut sequential_col = 0usize;

        for ccap in cell_re.captures_iter(row_body) {
            let attrs = &ccap[1];
            let body = &ccap[2];
            let col_idx = if let Some(rc) = ref_re.captures(attrs) {
                col_letters_to_index(&rc[1])
            } else {
                sequential_col
            };
            sequential_col = col_idx + 1;
            if col_idx > max_col {
                max_col = col_idx;
            }

            let cell_type = type_re
                .captures(attrs)
                .map(|m| m[1].to_string())
                .unwrap_or_default();

            let val = if cell_type == "s" {
                v_re.captures(body)
                    .and_then(|m| m[1].trim().parse::<usize>().ok())
                    .and_then(|idx| shared_strings.get(idx))
                    .cloned()
                    .unwrap_or_default()
            } else if cell_type == "inlineStr" {
                let mut text = String::new();
                for tcap in t_re.captures_iter(body) {
                    text.push_str(&decode_xml_entities(&tcap[1]));
                }
                text
            } else {
                v_re.captures(body)
                    .map(|m| decode_xml_entities(m[1].trim()))
                    .unwrap_or_default()
            };

            if !val.trim().is_empty() {
                cells_map.insert(col_idx, val.trim().to_string());
            }
        }

        if !cells_map.is_empty() {
            let mut row_vec = vec![String::new(); (max_col + 1).min(32)];
            for (c, v) in cells_map {
                if c < row_vec.len() {
                    row_vec[c] = v;
                }
            }
            rows.push(row_vec);
        }
    }
    rows
}

// =============================================================================
// Delimited Table Parser (CSV / TSV / Markdown / Pasted Excel / WeChat Tables)
// =============================================================================

fn parse_delimited_table(text: &str, name_hint: &str) -> CommandResult<StackupImportResult> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.chars().all(|c| matches!(c, '-' | '=' | '|' | '+' | ' ')))
        .collect();
    if lines.is_empty() {
        return Err(CommandError::new(
            "STACKUP_TABLE_EMPTY",
            "Input text contains no table rows.",
            String::new(),
        ));
    }

    // Auto-detect delimiter across lines
    let tab_hits = lines.iter().filter(|l| l.contains('\t')).count();
    let pipe_hits = lines.iter().filter(|l| l.contains('|')).count();
    let comma_hits = lines.iter().filter(|l| l.contains(',')).count();
    let semi_hits = lines.iter().filter(|l| l.contains(';')).count();

    let rows: Vec<Vec<String>> = lines
        .iter()
        .map(|line| {
            if tab_hits * 2 >= lines.len() {
                line.split('\t').map(|s| s.trim().to_string()).collect()
            } else if pipe_hits * 2 >= lines.len() {
                line.trim_matches('|')
                    .split('|')
                    .map(|s| s.trim().to_string())
                    .collect()
            } else if comma_hits * 2 >= lines.len() {
                split_csv_line(line, ',')
            } else if semi_hits * 2 >= lines.len() {
                split_csv_line(line, ';')
            } else {
                // Multi-space or single-space separated columns
                let re = Regex::new(r"\s{2,}").unwrap();
                let parts: Vec<String> = re.split(line).map(|s| s.trim().to_string()).collect();
                if parts.len() >= 3 {
                    parts
                } else {
                    line.split_whitespace().map(ToString::to_string).collect()
                }
            }
        })
        .collect();

    parse_rows_to_stackup(&rows, name_hint, "table")
}

fn split_csv_line(line: &str, sep: char) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '"' {
            if in_quotes && chars.peek() == Some(&'"') {
                cur.push('"');
                let _ = chars.next();
            } else {
                in_quotes = !in_quotes;
            }
        } else if ch == sep && !in_quotes {
            out.push(cur.trim().to_string());
            cur.clear();
        } else {
            cur.push(ch);
        }
    }
    out.push(cur.trim().to_string());
    out
}

#[derive(Default)]
struct ColumnMap {
    name: Option<usize>,
    role: Option<usize>,
    material: Option<usize>,
    thickness: Option<usize>,
    thickness_unit_hint: Option<ThicknessUnit>,
    dk: Option<usize>,
    df: Option<usize>,
    copper_oz: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThicknessUnit {
    Mm,
    Mil,
    Um,
    Oz,
}

fn detect_unit_in_header(h: &str) -> Option<ThicknessUnit> {
    let low = h.to_ascii_lowercase();
    if low.contains("(mm)") || low.contains("[mm]") || low.ends_with("mm") || low.contains("毫米") {
        Some(ThicknessUnit::Mm)
    } else if low.contains("mil") {
        Some(ThicknessUnit::Mil)
    } else if low.contains("um") || low.contains("µm") || low.contains("μm") || low.contains("微米")
    {
        Some(ThicknessUnit::Um)
    } else if low.contains("oz") || low.contains("盎司") {
        Some(ThicknessUnit::Oz)
    } else {
        None
    }
}

fn parse_rows_to_stackup(
    rows: &[Vec<String>],
    name_hint: &str,
    source_format: &str,
) -> CommandResult<StackupImportResult> {
    let mut col_map = ColumnMap::default();
    let mut header_row_idx: Option<usize> = None;

    // 1. Search first 15 rows for a recognizable header row (Chinese & English)
    for (r_idx, row) in rows.iter().take(15).enumerate() {
        let mut cand = ColumnMap::default();
        let mut hits = 0usize;
        for (c_idx, cell) in row.iter().enumerate() {
            let low = cell.trim().to_ascii_lowercase();
            if low.is_empty() {
                continue;
            }
            if cand.name.is_none()
                && (low.contains("层名")
                    || low.contains("层别")
                    || low.contains("层号")
                    || low == "layer"
                    || low.contains("layer name")
                    || low == "name"
                    || low == "层"
                    || low.contains("叠层"))
            {
                cand.name = Some(c_idx);
                hits += 1;
            } else if cand.role.is_none()
                && (low.contains("类型")
                    || low.contains("属性")
                    || low.contains("结构")
                    || low == "type"
                    || low.contains("layer type")
                    || low.contains("function")
                    || low.contains("role"))
            {
                cand.role = Some(c_idx);
                hits += 1;
            } else if cand.material.is_none()
                && (low.contains("材料")
                    || low.contains("介质")
                    || low.contains("型号")
                    || low.contains("玻璃布")
                    || low.contains("材质")
                    || low.contains("material")
                    || low.contains("glass")
                    || low.contains("prepreg"))
            {
                cand.material = Some(c_idx);
                hits += 1;
            } else if cand.thickness.is_none()
                && (low.contains("厚度")
                    || low.contains("压合")
                    || low.contains("层厚")
                    || low.contains("thickness")
                    || low == "thk"
                    || low == "height")
            {
                cand.thickness = Some(c_idx);
                cand.thickness_unit_hint = detect_unit_in_header(cell);
                hits += 1;
            } else if cand.dk.is_none()
                && (low == "dk"
                    || low == "er"
                    || low.contains("dk")
                    || low.contains("介电常数")
                    || low.contains("dielectric")
                    || low.contains("permittivity"))
            {
                cand.dk = Some(c_idx);
                hits += 1;
            } else if cand.df.is_none()
                && (low == "df"
                    || low.contains("损耗")
                    || low.contains("loss")
                    || low.contains("tangent"))
            {
                cand.df = Some(c_idx);
                hits += 1;
            } else if cand.copper_oz.is_none()
                && (low.contains("铜厚") || low.contains("oz") || low.contains("copper"))
            {
                cand.copper_oz = Some(c_idx);
                hits += 1;
            }
        }
        if hits >= 2 {
            col_map = cand;
            header_row_idx = Some(r_idx);
            break;
        }
    }

    let start_row = header_row_idx.map(|i| i + 1).unwrap_or(0);
    let mut layers = Vec::new();
    let mut warnings = Vec::new();

    for (r_offset, row) in rows[start_row..].iter().enumerate() {
        let non_empty: Vec<&str> = row
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if non_empty.is_empty() {
            continue;
        }
        let joined_low = non_empty.join(" ").to_ascii_lowercase();
        // Skip summary / total / notes rows
        if joined_low.contains("total")
            || joined_low.contains("总厚")
            || joined_low.contains("成品板厚")
            || joined_low.contains("备注")
            || joined_low.contains("阻抗")
            || joined_low.contains("说明")
            || joined_low.starts_with("note")
        {
            continue;
        }

        let cell_at = |opt: Option<usize>| -> &str {
            opt.and_then(|i| row.get(i))
                .map(|s| s.trim())
                .unwrap_or("")
        };

        let (raw_name, raw_role, raw_mat, raw_thk, raw_dk, raw_df, raw_oz) =
            if header_row_idx.is_some() {
                (
                    cell_at(col_map.name),
                    cell_at(col_map.role),
                    cell_at(col_map.material),
                    cell_at(col_map.thickness),
                    cell_at(col_map.dk),
                    cell_at(col_map.df),
                    cell_at(col_map.copper_oz),
                )
            } else {
                // Headerless heuristic: [Name, Type/Material, Thickness, Dk?, Df?]
                let c0 = row.first().map(String::as_str).unwrap_or("").trim();
                let c1 = row.get(1).map(String::as_str).unwrap_or("").trim();
                let c2 = row.get(2).map(String::as_str).unwrap_or("").trim();
                let c3 = row.get(3).map(String::as_str).unwrap_or("").trim();
                let c4 = row.get(4).map(String::as_str).unwrap_or("").trim();
                // Find first thickness-looking numeric token
                if parse_thickness_to_mm(c2, None).is_some() {
                    (c0, c1, c1, c2, c3, c4, "")
                } else if parse_thickness_to_mm(c3, None).is_some() {
                    (c0, c1, c2, c3, c4, "", "")
                } else {
                    (c0, c1, c1, c2, c3, "", "")
                }
            };

        let role = classify_layer_role(raw_name, raw_role, raw_mat);
        // Must have either a recognizable layer keyword or a valid thickness to avoid junk rows
        let parsed_thk = parse_thickness_to_mm(raw_thk, col_map.thickness_unit_hint)
            .or_else(|| parse_thickness_to_mm(raw_oz, Some(ThicknessUnit::Oz)));
        let has_layer_hint = is_plausible_layer_row(raw_name, raw_role, raw_mat);
        if parsed_thk.is_none() && !has_layer_hint {
            continue;
        }
        let thickness_mm = parsed_thk.unwrap_or_else(|| default_thickness_for_role(role));
        if thickness_mm <= 0.0 || thickness_mm > 15.0 {
            continue;
        }

        let dk = parse_first_float(raw_dk)
            .filter(|&v| v >= 1.0 && v <= 20.0)
            .unwrap_or_else(|| default_dk_for_role(role, raw_mat));
        let df = parse_first_float(raw_df)
            .filter(|&v| v > 0.0 && v < 0.2)
            .unwrap_or(0.02);
        let oz = parse_oz(raw_oz)
            .or_else(|| parse_oz(raw_thk))
            .or_else(|| {
                if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                    Some((thickness_mm / 0.035 * 10.0).round() / 10.0)
                } else {
                    None
                }
            });

        let mat = if !raw_mat.is_empty() {
            raw_mat.to_string()
        } else {
            default_material_for_role(role).to_string()
        };

        layers.push(StackupLayer {
            id: format!("row_{r_offset}"),
            name: sanitize_layer_name(raw_name, role, r_offset),
            role,
            material: mat,
            thickness_mm,
            dk,
            df,
            copper_oz: oz,
            is_negative: raw_role.to_ascii_lowercase().contains("neg"),
            conductivity: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                595_900.0
            } else {
                0.0
            },
            etch_factor: if role == StackupLayerRole::Signal {
                80.0
            } else {
                90.0
            },
            notes: raw_mat.to_string(),
        });
    }

    let cond_count = layers
        .iter()
        .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
        .count();
    if cond_count < 2 {
        return Err(CommandError::new(
            "STACKUP_IMPORT_INSUFFICIENT",
            "Parsed fewer than 2 conductive copper layers from the table.",
            format!("Found {} total rows, {} copper layers", layers.len(), cond_count),
        ));
    }

    let normalized = normalize_imported_layers(layers);
    if header_row_idx.is_none() {
        warnings.push(
            "No explicit header row detected; columns were inferred heuristically. Please review thicknesses and Dk."
                .into(),
        );
    }

    Ok(StackupImportResult {
        source_format: source_format.into(),
        profile_name: name_hint.into(),
        layers: normalized,
        suggested_rules: Vec::new(),
        warnings,
    })
}

// =============================================================================
// Allegro `.tcfx` / Cross-Section `.xml` / IPC-2581 `.xml` Parser
// =============================================================================

fn parse_xml_stackup(xml: &str, name_hint: &str) -> CommandResult<StackupImportResult> {
    let mut layers = Vec::new();
    let mut unit_hint: Option<ThicknessUnit> = None;

    let low = xml.to_ascii_lowercase();
    if low.contains("units=\"mils\"") || low.contains("unit=\"mil\"") || low.contains("units=\"mil\"")
    {
        unit_hint = Some(ThicknessUnit::Mil);
    } else if low.contains("units=\"mm\"") || low.contains("unit=\"mm\"") || low.contains("millimeter")
    {
        unit_hint = Some(ThicknessUnit::Mm);
    } else if low.contains("units=\"microns\"") || low.contains("unit=\"um\"") {
        unit_hint = Some(ThicknessUnit::Um);
    }

    // Match <Layer ...>, <StackupLayer ...>, <CrossSectionLayer ...>, <MaterialLayer ...>
    let tag_re = Regex::new(
        r"(?is)<(?:StackupLayer|CrossSectionLayer|MaterialLayer|Layer)\b([^>]*)(?:/>|>(.*?)</(?:StackupLayer|CrossSectionLayer|MaterialLayer|Layer)>)",
    )
    .unwrap();
    let attr_re = Regex::new(r#"([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)""#).unwrap();

    for (idx, cap) in tag_re.captures_iter(xml).enumerate() {
        let attrs_str = &cap[1];
        let body = cap.get(2).map(|m| m.as_str()).unwrap_or("");
        let mut attrs: HashMap<String, String> = HashMap::new();
        for ac in attr_re.captures_iter(attrs_str) {
            attrs.insert(ac[1].to_ascii_lowercase(), decode_xml_entities(&ac[2]));
        }

        let get_attr = |keys: &[&str]| -> String {
            for k in keys {
                if let Some(v) = attrs.get(*k) {
                    if !v.trim().is_empty() {
                        return v.trim().to_string();
                    }
                }
            }
            // Also check child element <Key>val</Key>
            for k in keys {
                let re_str = format!(r"(?is)<{}\b[^>]*>(.*?)</{}>", regex::escape(k), regex::escape(k));
                if let Ok(re) = Regex::new(&re_str) {
                    if let Some(m) = re.captures(body) {
                        let txt = m[1].trim();
                        if !txt.is_empty() {
                            return decode_xml_entities(txt);
                        }
                    }
                }
            }
            String::new()
        };

        let ltype = get_attr(&[
            "layertype",
            "type",
            "layerfunction",
            "layer_type",
            "subclass_type",
        ]);
        let name = get_attr(&[
            "name",
            "layername",
            "layer_name",
            "layerorlayerref",
            "subclass",
        ]);
        let mat = get_attr(&["material", "materialname", "material_name"]);
        let thk_str = get_attr(&["thickness", "layerthickness", "height"]);
        let dk_str = get_attr(&[
            "dielectricconstant",
            "dielectric",
            "dk",
            "er",
            "dielectric_constant",
        ]);
        let df_str = get_attr(&["losstangent", "df", "loss_tangent"]);

        let ltype_up = ltype.to_ascii_uppercase();
        if ltype_up == "SURFACE" || mat.eq_ignore_ascii_case("AIR") {
            continue;
        }
        if thk_str.is_empty() && name.is_empty() && ltype.is_empty() {
            continue;
        }

        let role = classify_layer_role(&name, &ltype, &mat);
        let thickness_mm = parse_thickness_to_mm(&thk_str, unit_hint)
            .unwrap_or_else(|| default_thickness_for_role(role));
        let dk = parse_first_float(&dk_str)
            .filter(|&v| v >= 1.0 && v <= 20.0)
            .unwrap_or_else(|| default_dk_for_role(role, &mat));
        let df = parse_first_float(&df_str)
            .filter(|&v| v > 0.0 && v < 0.2)
            .unwrap_or(0.02);

        layers.push(StackupLayer {
            id: format!("xml_{idx}"),
            name: sanitize_layer_name(&name, role, idx),
            role,
            material: if mat.is_empty() {
                default_material_for_role(role).into()
            } else {
                mat
            },
            thickness_mm: thickness_mm.max(0.005),
            dk,
            df,
            copper_oz: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                Some((thickness_mm / 0.035 * 10.0).round() / 10.0)
            } else {
                None
            },
            is_negative: get_attr(&["negative", "negativeartwork", "polarity"])
                .to_ascii_lowercase()
                .contains("neg")
                || get_attr(&["negative", "negativeartwork"]).eq_ignore_ascii_case("true"),
            conductivity: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                595_900.0
            } else {
                0.0
            },
            etch_factor: if role == StackupLayerRole::Signal {
                80.0
            } else {
                90.0
            },
            notes: String::new(),
        });
    }

    let cond_count = layers
        .iter()
        .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
        .count();
    if cond_count < 2 {
        return Err(CommandError::new(
            "STACKUP_XML_PARSE_FAILED",
            "No valid cross-section layers found in XML/TCFX file.",
            name_hint.to_string(),
        ));
    }

    Ok(StackupImportResult {
        source_format: "xml".into(),
        profile_name: name_hint.into(),
        layers: normalize_imported_layers(layers),
        suggested_rules: Vec::new(),
        warnings: Vec::new(),
    })
}

// =============================================================================
// Legacy Allegro ASCII `.tcf` Parser
// =============================================================================

fn parse_allegro_tcf_ascii(text: &str, name_hint: &str) -> CommandResult<StackupImportResult> {
    // Parse Allegro ASCII cross-section blocks containing LAYER_TYPE / MATERIAL / THICKNESS / DIELECTRIC_CONSTANT
    let mut layers = Vec::new();
    let mut cur_name = String::new();
    let mut cur_type = String::new();
    let mut cur_mat = String::new();
    let mut cur_thk = String::new();
    let mut cur_dk = String::new();
    let mut cur_df = String::new();

    let flush = |layers: &mut Vec<StackupLayer>,
                 name: &mut String,
                 ltype: &mut String,
                 mat: &mut String,
                 thk: &mut String,
                 dk: &mut String,
                 df: &mut String| {
        if ltype.is_empty() && name.is_empty() {
            return;
        }
        if !ltype.eq_ignore_ascii_case("SURFACE") && !mat.eq_ignore_ascii_case("AIR") {
            let role = classify_layer_role(name, ltype, mat);
            let idx = layers.len();
            let thickness_mm = parse_thickness_to_mm(thk, Some(ThicknessUnit::Mil))
                .unwrap_or_else(|| default_thickness_for_role(role));
            let dk_val = parse_first_float(dk)
                .filter(|&v| v >= 1.0 && v <= 20.0)
                .unwrap_or_else(|| default_dk_for_role(role, mat));
            let df_val = parse_first_float(df)
                .filter(|&v| v > 0.0 && v < 0.2)
                .unwrap_or(0.02);
            layers.push(StackupLayer {
                id: format!("tcf_{idx}"),
                name: sanitize_layer_name(name, role, idx),
                role,
                material: if mat.is_empty() {
                    default_material_for_role(role).into()
                } else {
                    mat.clone()
                },
                thickness_mm: thickness_mm.max(0.005),
                dk: dk_val,
                df: df_val,
                copper_oz: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                    Some((thickness_mm / 0.035 * 10.0).round() / 10.0)
                } else {
                    None
                },
                is_negative: false,
                conductivity: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane)
                {
                    595_900.0
                } else {
                    0.0
                },
                etch_factor: 80.0,
                notes: String::new(),
            });
        }
        name.clear();
        ltype.clear();
        mat.clear();
        thk.clear();
        dk.clear();
        df.clear();
    };

    for line in text.lines() {
        let t = line.trim();
        let up = t.to_ascii_uppercase();
        if up.starts_with("LAYER ") || up.starts_with("(LAYER ") {
            flush(
                &mut layers,
                &mut cur_name,
                &mut cur_type,
                &mut cur_mat,
                &mut cur_thk,
                &mut cur_dk,
                &mut cur_df,
            );
            cur_name = extract_tcf_val(t);
        } else if up.contains("LAYER_TYPE") {
            cur_type = extract_tcf_val(t);
        } else if up.contains("MATERIAL") {
            cur_mat = extract_tcf_val(t);
        } else if up.contains("THICKNESS") {
            cur_thk = extract_tcf_val(t);
        } else if up.contains("DIELECTRIC_CONSTANT") {
            cur_dk = extract_tcf_val(t);
        } else if up.contains("LOSS_TANGENT") {
            cur_df = extract_tcf_val(t);
        }
    }
    flush(
        &mut layers,
        &mut cur_name,
        &mut cur_type,
        &mut cur_mat,
        &mut cur_thk,
        &mut cur_dk,
        &mut cur_df,
    );

    if layers.len() < 2 {
        return Err(CommandError::new(
            "STACKUP_TCF_PARSE_FAILED",
            "Could not extract cross-section layers from .tcf file.",
            name_hint.to_string(),
        ));
    }

    Ok(StackupImportResult {
        source_format: "tcf".into(),
        profile_name: name_hint.into(),
        layers: normalize_imported_layers(layers),
        suggested_rules: Vec::new(),
        warnings: Vec::new(),
    })
}

fn extract_tcf_val(line: &str) -> String {
    let cleaned = line.trim().trim_matches(|c| c == '(' || c == ')');
    let mut parts = cleaned.splitn(2, char::is_whitespace);
    let _key = parts.next();
    parts
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches('"')
        .to_string()
}

// =============================================================================
// KiCad `.kicad_pcb` `(stackup ...)` Parser
// =============================================================================

fn extract_sexpr_blocks<'a>(src: &'a str, head: &str) -> Vec<&'a str> {
    let mut blocks = Vec::new();
    let bytes = src.as_bytes();
    let mut pos = 0;
    while let Some(rel) = src[pos..].find(head) {
        let start = pos + rel;
        let mut depth = 0i32;
        let mut in_str = false;
        let mut esc = false;
        let mut end = start;
        for (offset, &b) in bytes[start..].iter().enumerate() {
            if in_str {
                if esc {
                    esc = false;
                } else if b == b'\\' {
                    esc = true;
                } else if b == b'"' {
                    in_str = false;
                }
            } else {
                match b {
                    b'"' => in_str = true,
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            end = start + offset + 1;
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
        if end > start {
            blocks.push(&src[start..end]);
            pos = end;
        } else {
            break;
        }
    }
    blocks
}

fn parse_kicad_stackup(text: &str, name_hint: &str) -> CommandResult<StackupImportResult> {
    let stackup_blocks = extract_sexpr_blocks(text, "(stackup");
    let slice = stackup_blocks.first().copied().ok_or_else(|| {
        CommandError::new(
            "STACKUP_KICAD_MISSING",
            "KiCad file does not contain a (stackup ...) block.",
            String::new(),
        )
    })?;

    let name_re = Regex::new(r#"^\(layer\s+"([^"]+)""#).unwrap();
    let kv_re = Regex::new(r#"\(([a-z_]+)\s+("[^"]*"|[^\s\)]+)\)"#).unwrap();

    let mut layers = Vec::new();
    for (idx, block) in extract_sexpr_blocks(slice, "(layer ").iter().enumerate() {
        let Some(ncap) = name_re.captures(block) else {
            continue;
        };
        let name = ncap[1].trim().to_string();
        let body = &block[ncap[0].len()..];
        let mut ltype = String::new();
        let mut mat = String::new();
        let mut thk = 0.0;
        let mut dk = 4.2;
        let mut df = 0.02;

        for kv in kv_re.captures_iter(body) {
            let k = &kv[1];
            let v = kv[2].trim_matches('"');
            match k {
                "type" => ltype = v.to_string(),
                "material" => mat = v.to_string(),
                "thickness" => thk = v.parse::<f64>().unwrap_or(0.0),
                "epsilon_r" => dk = v.parse::<f64>().unwrap_or(4.2),
                "loss_tangent" => df = v.parse::<f64>().unwrap_or(0.02),
                _ => {}
            }
        }
        if ltype.to_ascii_lowercase().contains("silk")
            || ltype.to_ascii_lowercase().contains("paste")
        {
            continue;
        }
        let role = classify_layer_role(&name, &ltype, &mat);
        let mapped_name = match name.as_str() {
            "F.Cu" => "TOP".to_string(),
            "B.Cu" => "BOTTOM".to_string(),
            "F.Mask" => "SOLDERMASK_TOP".to_string(),
            "B.Mask" => "SOLDERMASK_BOTTOM".to_string(),
            other => sanitize_layer_name(other, role, idx),
        };
        let thk_mm = if thk > 1e-4 {
            thk
        } else {
            default_thickness_for_role(role)
        };
        layers.push(StackupLayer {
            id: format!("kicad_{idx}"),
            name: mapped_name,
            role,
            material: if mat.is_empty() {
                default_material_for_role(role).into()
            } else {
                mat
            },
            thickness_mm: thk_mm,
            dk: dk.clamp(1.0, 20.0),
            df: df.clamp(0.0, 0.2),
            copper_oz: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                Some((thk_mm / 0.035 * 10.0).round() / 10.0)
            } else {
                None
            },
            is_negative: false,
            conductivity: if matches!(role, StackupLayerRole::Signal | StackupLayerRole::Plane) {
                595_900.0
            } else {
                0.0
            },
            etch_factor: 80.0,
            notes: String::new(),
        });
    }

    if layers.len() < 2 {
        return Err(CommandError::new(
            "STACKUP_KICAD_PARSE_FAILED",
            "Could not parse layers from KiCad stackup block.",
            name_hint.to_string(),
        ));
    }

    Ok(StackupImportResult {
        source_format: "kicad".into(),
        profile_name: name_hint.into(),
        layers: normalize_imported_layers(layers),
        suggested_rules: Vec::new(),
        warnings: Vec::new(),
    })
}

// =============================================================================
// Shared Classification, Unit Parsing & Normalization Helpers
// =============================================================================

fn json_num(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str().and_then(|s| parse_first_float(s)))
        .filter(|n| n.is_finite())
}

fn parse_first_float(s: &str) -> Option<f64> {
    let re = Regex::new(r"[-+]?\d+(?:\.\d+)?").unwrap();
    re.find(s)?.as_str().parse::<f64>().ok()
}

fn parse_oz(s: &str) -> Option<f64> {
    let low = s.to_ascii_lowercase();
    if low.contains("oz") || low.contains("盎司") {
        let re = Regex::new(r"(\d+(?:\.\d+)?)\s*(?:oz|盎司)").unwrap();
        if let Some(c) = re.captures(&low) {
            return c[1].parse::<f64>().ok();
        }
        return parse_first_float(&low);
    }
    None
}

/// Parses a thickness token with optional embedded unit (`mm`, `mil`, `um`/`µm`, `oz`) into millimeters.
fn parse_thickness_to_mm(raw: &str, header_unit: Option<ThicknessUnit>) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let low = s.to_ascii_lowercase();
    // Handle multi-sheet PP expressions like "2*0.10mm" or "2x7628 (0.42mm)"
    let val = if let Some(paren_start) = low.find('(') {
        if let Some(paren_end) = low[paren_start..].find(')') {
            let inner = &low[(paren_start + 1)..(paren_start + paren_end)];
            if let Some(v) = parse_thickness_to_mm(inner, header_unit) {
                return Some(v);
            }
        }
        parse_first_float(&low)?
    } else {
        parse_first_float(&low)?
    };
    if val <= 0.0 {
        return None;
    }

    if low.contains("mil") {
        Some(val * MM_PER_MIL)
    } else if low.contains("um") || low.contains("µm") || low.contains("μm") || low.contains("微米")
    {
        Some(val * 0.001)
    } else if low.contains("mm") || low.contains("毫米") {
        Some(val)
    } else if low.contains("oz") || low.contains("盎司") {
        Some(val * 0.035)
    } else {
        match header_unit {
            Some(ThicknessUnit::Mil) => Some(val * MM_PER_MIL),
            Some(ThicknessUnit::Um) => Some(val * 0.001),
            Some(ThicknessUnit::Oz) => Some(val * 0.035),
            Some(ThicknessUnit::Mm) => Some(val),
            None => {
                // Heuristic without unit: values > 12 are almost certainly um (e.g. 18, 35, 100);
                // values between 2.0 and 12.0 might be mil (e.g. 3.9 mil = 0.1mm) unless it's a thick core (> 1.5mm).
                // Standard PCB tables without unit column headers are overwhelmingly in mm (0.018..1.6).
                if val > 12.0 {
                    Some(val * 0.001)
                } else {
                    Some(val)
                }
            }
        }
    }
}

fn is_plausible_layer_row(name: &str, role: &str, mat: &str) -> bool {
    let combined = format!("{name} {role} {mat}").to_ascii_lowercase();
    let kws = [
        "top",
        "bot",
        "sig",
        "gnd",
        "pwr",
        "power",
        "vcc",
        "plane",
        "conductor",
        "copper",
        "prepreg",
        "pp",
        "core",
        "dielectric",
        "fr-4",
        "fr4",
        "mask",
        "阻焊",
        "芯板",
        "半固化",
        "介质",
        "信号",
        "地层",
        "电源",
        "铜",
        "1080",
        "2116",
        "3313",
        "7628",
        "106",
    ];
    kws.iter().any(|k| combined.contains(k))
}

pub fn classify_layer_role(name: &str, role_raw: &str, mat: &str) -> StackupLayerRole {
    let n = name.trim().to_ascii_lowercase();
    let r = role_raw.trim().to_ascii_lowercase();
    let m = mat.trim().to_ascii_lowercase();
    let all = format!("{n} {r} {m}");

    if all.contains("solder")
        || all.contains("mask")
        || all.contains("阻焊")
        || all.contains("绿油")
        || all.contains("油墨")
        || r == "solder_mask"
    {
        return StackupLayerRole::SolderMask;
    }
    if r == "prepreg"
        || r.contains("prepreg")
        || n.starts_with("pp")
        || all.contains("半固化")
        || all.contains("3313")
        || all.contains("2116")
        || all.contains("7628")
        || all.contains("1080")
        || all.contains("106")
    {
        return StackupLayerRole::Prepreg;
    }
    if r == "core" || r.contains("core") || n.starts_with("core") || all.contains("芯板") {
        return StackupLayerRole::Core;
    }
    if r == "dielectric"
        || r.contains("dielectric")
        || all.contains("介质")
        || (all.contains("fr-4") || all.contains("fr4")) && !all.contains("copper") && !all.contains("铜")
    {
        return StackupLayerRole::Dielectric;
    }
    if r == "plane"
        || r.contains("plane")
        || r.contains("地")
        || r.contains("电源")
        || n.contains("gnd")
        || n.contains("pwr")
        || n.contains("power")
        || n.contains("vcc")
        || n.contains("vdd")
        || n.contains("地")
        || n.contains("电源")
    {
        return StackupLayerRole::Plane;
    }
    if r == "signal"
        || r.contains("conductor")
        || r.contains("copper")
        || r.contains("信号")
        || r.contains("线路")
        || n.contains("top")
        || n.contains("bot")
        || n.contains("sig")
        || n.starts_with('l')
        || m.contains("copper")
        || m.contains("cu")
        || m.contains("铜")
    {
        return StackupLayerRole::Signal;
    }
    StackupLayerRole::Dielectric
}

fn default_thickness_for_role(role: StackupLayerRole) -> f64 {
    match role {
        StackupLayerRole::SolderMask => 0.020,
        StackupLayerRole::Signal => 0.035,
        StackupLayerRole::Plane => 0.018,
        StackupLayerRole::Prepreg => 0.100,
        StackupLayerRole::Core => 0.200,
        StackupLayerRole::Dielectric => 0.100,
    }
}

fn default_dk_for_role(role: StackupLayerRole, mat: &str) -> f64 {
    let m = mat.to_ascii_lowercase();
    if m.contains("megtron6") || m.contains("m6") {
        return 3.4;
    }
    if m.contains("rogers") || m.contains("4350") {
        return 3.48;
    }
    if m.contains("1080") {
        return 3.91;
    }
    if m.contains("3313") {
        return 4.05;
    }
    if m.contains("2116") {
        return 4.16;
    }
    if m.contains("7628") {
        return 4.4;
    }
    match role {
        StackupLayerRole::SolderMask => 3.8,
        StackupLayerRole::Core => 4.5,
        StackupLayerRole::Prepreg | StackupLayerRole::Dielectric => 4.2,
        StackupLayerRole::Signal | StackupLayerRole::Plane => 4.2,
    }
}

fn default_material_for_role(role: StackupLayerRole) -> &'static str {
    match role {
        StackupLayerRole::SolderMask => "SOLDERMASK",
        StackupLayerRole::Signal | StackupLayerRole::Plane => "COPPER",
        StackupLayerRole::Prepreg => "PREPREG",
        StackupLayerRole::Core => "FR-4",
        StackupLayerRole::Dielectric => "FR-4",
    }
}

/// Sanitizes a layer name to legal Allegro Cross-Section ASCII identifier characters (`A-Z0-9_-`).
pub fn sanitize_layer_name(raw: &str, role: StackupLayerRole, idx: usize) -> String {
    let mut s: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c.to_ascii_uppercase()
            } else if c.is_whitespace() || c == '/' || c == '.' {
                '_'
            } else {
                '_'
            }
        })
        .collect();
    while s.contains("__") {
        s = s.replace("__", "_");
    }
    s = s.trim_matches('_').to_string();
    if s.is_empty() {
        return match role {
            StackupLayerRole::SolderMask => format!("SOLDERMASK_{idx}"),
            StackupLayerRole::Signal => format!("SIG_{idx}"),
            StackupLayerRole::Plane => format!("PLANE_{idx}"),
            StackupLayerRole::Prepreg => format!("PP_{idx}"),
            StackupLayerRole::Core => format!("CORE_{idx}"),
            StackupLayerRole::Dielectric => format!("DIEL_{idx}"),
        };
    }
    if s.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
        s = format!("L{s}");
    }
    s
}

pub fn sanitize_cset_name(raw: &str) -> String {
    let mut s: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    while s.contains("__") {
        s = s.replace("__", "_");
    }
    s.trim_matches('_').to_string()
}

/// Ensures imported stackups satisfy Allegro structural invariants:
/// - First conductive layer is named `TOP` (Signal), last conductive layer is named `BOTTOM` (Signal)
/// - Unique conductive layer names
/// - At least one dielectric layer between every adjacent pair of conductive layers
pub fn normalize_imported_layers(mut layers: Vec<StackupLayer>) -> Vec<StackupLayer> {
    let cond_positions: Vec<usize> = layers
        .iter()
        .enumerate()
        .filter(|(_, l)| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
        .map(|(i, _)| i)
        .collect();

    if let Some(&first) = cond_positions.first() {
        layers[first].name = "TOP".into();
        layers[first].role = StackupLayerRole::Signal;
    }
    if cond_positions.len() >= 2 {
        let last = *cond_positions.last().unwrap();
        layers[last].name = "BOTTOM".into();
        layers[last].role = StackupLayerRole::Signal;
    }

    // Deduplicate conductive layer names and insert missing dielectric if two conductors are adjacent
    let mut used_names = std::collections::HashSet::new();
    let mut out: Vec<StackupLayer> = Vec::with_capacity(layers.len() + 4);
    let mut prev_was_cond = false;
    let mut diel_seq = 1usize;

    for (idx, mut l) in layers.into_iter().enumerate() {
        let is_cond = matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane);
        if is_cond && prev_was_cond {
            out.push(StackupLayer {
                id: format!("auto_diel_{diel_seq}"),
                name: format!("DIEL_{diel_seq}"),
                role: StackupLayerRole::Dielectric,
                material: "FR-4".into(),
                thickness_mm: 0.10,
                dk: 4.2,
                df: 0.02,
                copper_oz: None,
                is_negative: false,
                conductivity: 0.0,
                etch_factor: 90.0,
                notes: "Auto-inserted separator".into(),
            });
            diel_seq += 1;
        }
        if is_cond {
            let mut clean = sanitize_layer_name(&l.name, l.role, idx);
            if clean != "TOP" && clean != "BOTTOM" {
                let base = clean.clone();
                let mut suffix = 2;
                while used_names.contains(&clean) {
                    clean = format!("{base}_{suffix}");
                    suffix += 1;
                }
            }
            used_names.insert(clean.clone());
            l.name = clean;
            l.material = "COPPER".into();
            if l.conductivity <= 0.0 {
                l.conductivity = 595_900.0;
            }
        }
        l.id = format!("ly_{}", out.len() + 1);
        prev_was_cond = is_cond;
        out.push(l);
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_chinese_fab_csv_table() {
        let csv = r#"
层名,类型,材料,厚度(mm),Dk,Df
顶层阻焊,阻焊,SOLDERMASK,0.02,3.8,0.025
L1(TOP),信号层,COPPER,0.035,,
PP1,半固化片,3313,0.0994,4.05,0.02
L2(GND),地层,COPPER,0.0152,,
CORE1,芯板,FR-4,1.265,4.6,0.02
L3(PWR),电源层,COPPER,0.0152,,
PP2,半固化片,3313,0.0994,4.05,0.02
L4(BOTTOM),信号层,COPPER,0.035,,
底层阻焊,阻焊,SOLDERMASK,0.02,3.8,0.025
"#;
        let res = import_from_text(csv, Some("JLC_4L.csv")).expect("parse chinese CSV");
        let conds: Vec<_> = res
            .layers
            .iter()
            .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
            .collect();
        assert_eq!(conds.len(), 4);
        assert_eq!(conds[0].name, "TOP");
        assert_eq!(conds[1].role, StackupLayerRole::Plane);
        assert_eq!(conds[2].role, StackupLayerRole::Plane);
        assert_eq!(conds[3].name, "BOTTOM");
        let total: f64 = res
            .layers
            .iter()
            .filter(|l| l.role != StackupLayerRole::SolderMask)
            .map(|l| l.thickness_mm)
            .sum();
        assert!((total - 1.5642).abs() < 0.01, "total={total}");
    }

    #[test]
    fn test_parse_allegro_xml_cross_section() {
        let xml = r#"
<CrossSection Units="mils">
  <Layer Name="" LayerType="SURFACE" Material="AIR" Thickness="0" DielectricConstant="1.0" />
  <Layer Name="TOP" LayerType="CONDUCTOR" Material="COPPER" Thickness="1.4" DielectricConstant="4.2" />
  <Layer Name="" LayerType="DIELECTRIC" Material="FR-4" Thickness="4.0" DielectricConstant="4.05" LossTangent="0.02" />
  <Layer Name="GND" LayerType="PLANE" Material="COPPER" Thickness="0.7" DielectricConstant="4.2" />
  <Layer Name="" LayerType="DIELECTRIC" Material="FR-4" Thickness="48.0" DielectricConstant="4.6" LossTangent="0.02" />
  <Layer Name="PWR" LayerType="PLANE" Material="COPPER" Thickness="0.7" DielectricConstant="4.2" />
  <Layer Name="" LayerType="DIELECTRIC" Material="FR-4" Thickness="4.0" DielectricConstant="4.05" LossTangent="0.02" />
  <Layer Name="BOTTOM" LayerType="CONDUCTOR" Material="COPPER" Thickness="1.4" DielectricConstant="4.2" />
</CrossSection>
"#;
        let res = import_from_text(xml, Some("board.xml")).expect("parse Allegro XML");
        assert_eq!(res.source_format, "xml");
        let conds: Vec<_> = res
            .layers
            .iter()
            .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
            .collect();
        assert_eq!(conds.len(), 4);
        assert_eq!(conds[0].name, "TOP");
        assert_eq!(conds[1].name, "GND");
        assert!((res.layers[1].thickness_mm - 4.0 * MM_PER_MIL).abs() < 1e-4);
    }

    #[test]
    fn test_parse_kicad_stackup() {
        let kicad = r#"
(kicad_pcb (version 20240108)
  (setup
    (stackup
      (layer "F.Mask" (type "Top Solder Mask") (thickness 0.015) (epsilon_r 3.8))
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.1) (material "3313") (epsilon_r 4.05) (loss_tangent 0.02))
      (layer "In1.Cu" (type "copper") (thickness 0.0175))
      (layer "dielectric 2" (type "core") (thickness 1.2) (material "FR4") (epsilon_r 4.5) (loss_tangent 0.02))
      (layer "In2.Cu" (type "copper") (thickness 0.0175))
      (layer "dielectric 3" (type "prepreg") (thickness 0.1) (material "3313") (epsilon_r 4.05) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
      (layer "B.Mask" (type "Bottom Solder Mask") (thickness 0.015) (epsilon_r 3.8))
    )
  )
)
"#;
        let res = import_from_text(kicad, Some("demo.kicad_pcb")).expect("parse KiCad");
        assert_eq!(res.source_format, "kicad");
        let conds: Vec<_> = res
            .layers
            .iter()
            .filter(|l| matches!(l.role, StackupLayerRole::Signal | StackupLayerRole::Plane))
            .collect();
        assert_eq!(conds.len(), 4);
        assert_eq!(conds[0].name, "TOP");
        assert_eq!(conds[3].name, "BOTTOM");
    }
}
