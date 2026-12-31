use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use regex::Regex;
use reqwest::blocking::Client;
use reqwest::header::ACCEPT;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::error::{CommandError, CommandResult};

const DEFAULT_TIMEOUT_SECS: u64 = 18;
const CACHE_TTL_SECS: u64 = 7 * 24 * 3600;
const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const LCEDA_COMPONENT_API: &str = "https://lceda.cn/api/products";
const PRO_LCEDA_SEARCH_API: &str = "https://pro.lceda.cn/api/eda/product/search";
const PRO_LCEDA_DEVICE_SEARCH_API: &str = "https://pro.lceda.cn/api/devices/search";
const LCSC_OFFICIAL_OWNER_UUID: &str = "0819f05c4eef4c71ace90d822a990e87";
const LCEDA_STEP_BASE_URL: &str = "https://modules.lceda.cn/qAxj6KHrDKw4blvCG8QJPs7Y";
const LCEDA_OBJ_BASE_URL: &str = "https://modules.lceda.cn/3dmodel";
const SZLCSC_ATTACH_BASE: &str = "https://atta.szlcsc.com";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawComponentBundle {
    pub component_json: Value,
    #[serde(default)]
    pub search_meta: Option<SearchProductMeta>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchProductMeta {
    pub lcsc_code: String,
    pub mpn: String,
    pub manufacturer: String,
    pub name: String,
    pub description: String,
    pub package_name: String,
    pub product_image_url: String,
    pub datasheet_url: String,
    pub product_url: String,
    pub price: Option<f64>,
    pub stock: Option<i64>,
    pub has_device: bool,
    #[serde(default)]
    pub has_3d_model: bool,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub part_class: String,
    #[serde(default)]
    pub can_paster: Option<bool>,
}

pub fn normalize_lcsc_code(input: &str) -> CommandResult<String> {
    let trimmed = input.trim().to_uppercase();
    let re = Regex::new(r"^C\d{3,}$").expect("valid regex");
    if !re.is_match(&trimmed) {
        return Err(CommandError::new(
            "LCSC_INVALID_CODE",
            "Invalid LCSC part code (expected format like C165948).",
            input.to_string(),
        ));
    }
    Ok(trimmed)
}

pub fn extract_lcsc_codes_if_batch(query: &str) -> Option<Vec<String>> {
    let tokens: Vec<String> = query
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '，' || c == '；')
        .map(|s| s.trim().to_uppercase())
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty() {
        return None;
    }
    let re = Regex::new(r"^C\d{3,}$").expect("valid regex");
    if tokens.iter().all(|tok| re.is_match(tok)) {
        let mut deduped = Vec::new();
        for tok in tokens {
            if !deduped.contains(&tok) {
                deduped.push(tok);
            }
        }
        Some(deduped)
    } else {
        None
    }
}

pub fn build_direct_client() -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(DEFAULT_TIMEOUT_SECS))
        .user_agent(CHROME_UA)
        .build()
        .map_err(|e| e.to_string())
}

pub fn build_proxy_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(DEFAULT_TIMEOUT_SECS))
        .user_agent(CHROME_UA)
        .build()
        .map_err(|e| e.to_string())
}

fn get_bytes_direct_then_proxy(url: &str, accept: &str) -> Result<Vec<u8>, String> {
    let direct = build_direct_client()?;
    match fetch_bytes_once(&direct, url, accept) {
        Ok(bytes) => Ok(bytes),
        Err(direct_err) => {
            let proxy = build_proxy_client()?;
            fetch_bytes_once(&proxy, url, accept)
                .map_err(|proxy_err| format!("direct: {direct_err}; proxy: {proxy_err}"))
        }
    }
}

fn fetch_bytes_once(client: &Client, url: &str, accept: &str) -> Result<Vec<u8>, String> {
    let resp = client
        .get(url)
        .header(ACCEPT, accept)
        .send()
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    resp.bytes().map(|b| b.to_vec()).map_err(|e| e.to_string())
}

fn post_form_bytes_once(
    client: &Client,
    url: &str,
    form: &[(&str, String)],
    accept: &str,
) -> Result<Vec<u8>, String> {
    let resp = client
        .post(url)
        .header(ACCEPT, accept)
        .form(form)
        .send()
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    resp.bytes().map(|b| b.to_vec()).map_err(|e| e.to_string())
}

fn post_form_json_direct_then_proxy(
    url: &str,
    form: &[(&str, String)],
) -> Result<Value, String> {
    const ACCEPT_JSON: &str = "application/json, text/plain, */*";
    let direct = build_direct_client()?;
    let bytes = match post_form_bytes_once(&direct, url, form, ACCEPT_JSON) {
        Ok(bytes) => bytes,
        Err(direct_err) => {
            let proxy = build_proxy_client()?;
            post_form_bytes_once(&proxy, url, form, ACCEPT_JSON)
                .map_err(|proxy_err| format!("direct: {direct_err}; proxy: {proxy_err}"))?
        }
    };
    serde_json::from_slice::<Value>(&bytes).map_err(|e| format!("Invalid JSON: {e}"))
}

fn get_json_direct_then_proxy(url: &str) -> Result<Value, String> {
    let bytes = get_bytes_direct_then_proxy(url, "application/json, text/plain, */*")?;
    serde_json::from_slice::<Value>(&bytes).map_err(|e| format!("Invalid JSON: {e}"))
}

pub fn search_pro_lceda_paged(
    query: &str,
    page: usize,
    limit: usize,
) -> Result<(Vec<SearchProductMeta>, Option<usize>), String> {
    let curr_page = page.max(1);
    let page_size = limit.clamp(1, 50);
    let url = format!(
        "{PRO_LCEDA_SEARCH_API}?keyword={}&currPage={curr_page}&pageSize={page_size}",
        urlencoding::encode(query.trim())
    );
    let data = get_json_direct_then_proxy(&url)?;
    let total = data
        .pointer("/result/total")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
        })
        .map(|v| v as usize);
    let list = data
        .pointer("/result/productList")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::new();
    for item in list.into_iter().take(page_size) {
        if let Some(meta) = parse_pro_search_item(&item) {
            out.push(meta);
        }
    }
    Ok((out, total))
}

pub fn search_pro_lceda(query: &str, limit: usize) -> Result<Vec<SearchProductMeta>, String> {
    search_pro_lceda_paged(query, 1, limit).map(|(items, _)| items)
}

/// Queries the official JLCEDA Pro LCSC device library (`POST /api/devices/search`).
/// Covers discontinued or mall-delisted parts (e.g. `C891005` / `FDMF5820DC`) that no longer
/// appear in `api/eda/product/search` yet still have full EasyEDA symbol/footprint/3D data.
pub fn search_pro_lceda_devices_paged(
    query: &str,
    page: usize,
    limit: usize,
) -> Result<Vec<SearchProductMeta>, String> {
    let curr_page = page.max(1);
    let page_size = limit.clamp(1, 50);
    let form = [
        ("wd", query.trim().to_string()),
        ("page", curr_page.to_string()),
        ("pageSize", page_size.to_string()),
        ("path", LCSC_OFFICIAL_OWNER_UUID.to_string()),
    ];
    let data = post_form_json_direct_then_proxy(PRO_LCEDA_DEVICE_SEARCH_API, &form)?;
    let list = data
        .pointer("/result/lists/lcsc")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut out = Vec::new();
    for item in list {
        if out.len() >= page_size {
            break;
        }
        if let Some(meta) = parse_pro_device_item(&item) {
            out.push(meta);
        }
    }
    Ok(out)
}

pub fn search_pro_lceda_devices(
    query: &str,
    limit: usize,
) -> Result<Vec<SearchProductMeta>, String> {
    search_pro_lceda_devices_paged(query, 1, limit)
}

fn parse_pro_device_item(item: &Value) -> Option<SearchProductMeta> {
    let attrs = item.get("attributes").and_then(Value::as_object);
    let attr_str = |key: &str| -> String {
        attrs
            .and_then(|m| m.get(key))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string()
    };

    let raw_code = item
        .get("product_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| attr_str("Supplier Part"));
    let code = raw_code.trim().to_uppercase();
    if code.is_empty() || !code.starts_with('C') || !code[1..].chars().all(|c| c.is_ascii_digit()) {
        return None;
    }

    let display_title = item
        .get("display_title")
        .and_then(Value::as_str)
        .or_else(|| item.get("title").and_then(Value::as_str))
        .unwrap_or_default()
        .trim()
        .to_string();
    let mpn_attr = attr_str("Manufacturer Part");
    let mpn = if !mpn_attr.is_empty() {
        mpn_attr
    } else if !display_title.is_empty() {
        display_title.clone()
    } else {
        code.clone()
    };
    let name_attr = attr_str("LCSC Part Name");
    let name = if !name_attr.is_empty() {
        name_attr
    } else if !display_title.is_empty() {
        display_title
    } else {
        mpn.clone()
    };
    let manufacturer = attr_str("Manufacturer");
    let package_name = attr_str("Supplier Footprint");
    let device_desc = item
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let tag_name = item
        .pointer("/tags/child_tag/name_cn")
        .or_else(|| item.pointer("/tags/parent_tag/name_cn"))
        .or_else(|| item.pointer("/tags/child_tag/name"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut desc_parts = Vec::new();
    if !name.is_empty() {
        desc_parts.push(name.clone());
    }
    if !package_name.is_empty() {
        desc_parts.push(format!("封装: {package_name}"));
    }
    if !device_desc.is_empty() {
        desc_parts.push(device_desc);
    } else if !tag_name.is_empty() {
        desc_parts.push(tag_name.clone());
    }

    let product_image_url = item
        .pointer("/images/0")
        .and_then(Value::as_str)
        .map(normalize_http_url)
        .unwrap_or_default();
    let datasheet_url = normalize_http_url(&attr_str("Datasheet"));
    let product_url = format!("https://so.szlcsc.com/global.html?k={code}");
    let has_3d_model = !attr_str("3D Model").is_empty();
    let part_class = attr_str("JLCPCB Part Class");

    Some(SearchProductMeta {
        lcsc_code: code,
        mpn,
        manufacturer,
        name,
        description: desc_parts.join(" | "),
        package_name,
        product_image_url,
        datasheet_url,
        product_url,
        price: None,
        stock: None,
        has_device: true,
        has_3d_model,
        category: tag_name,
        part_class,
        can_paster: None,
    })
}

fn parse_pro_search_item(item: &Value) -> Option<SearchProductMeta> {
    let code = item
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_uppercase();
    let mpn = item
        .get("model")
        .and_then(Value::as_str)
        .or_else(|| {
            item.pointer("/device_info/attributes/Manufacturer Part")
                .and_then(Value::as_str)
        })
        .unwrap_or_default()
        .trim()
        .to_string();
    if code.is_empty() && mpn.is_empty() {
        return None;
    }

    let manufacturer = item
        .get("brandName")
        .and_then(Value::as_str)
        .or_else(|| {
            item.pointer("/device_info/attributes/Manufacturer")
                .and_then(Value::as_str)
        })
        .unwrap_or_default()
        .trim()
        .to_string();
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let package_name = item
        .get("standard")
        .and_then(Value::as_str)
        .or_else(|| {
            item.pointer("/device_info/attributes/Supplier Footprint")
                .and_then(Value::as_str)
        })
        .unwrap_or_default()
        .trim()
        .to_string();

    let device_desc = item
        .pointer("/device_info/description")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let catalog_name = item
        .get("catalogName")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();

    let mut desc_parts = Vec::new();
    if !name.is_empty() {
        desc_parts.push(name.clone());
    }
    if !package_name.is_empty() {
        desc_parts.push(format!("封装: {package_name}"));
    }
    if !device_desc.is_empty() {
        desc_parts.push(device_desc);
    } else if !catalog_name.is_empty() {
        desc_parts.push(catalog_name.clone());
    }

    let product_image_url = item
        .get("image")
        .and_then(Value::as_str)
        .and_then(|s| s.split("<$>").next())
        .or_else(|| {
            item.pointer("/device_info/images/0")
                .and_then(Value::as_str)
        })
        .map(normalize_http_url)
        .unwrap_or_default();

    let datasheet_url = item
        .get("pdfFileUrl")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(|raw| {
            let trimmed = raw.trim();
            if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                trimmed.to_string()
            } else if trimmed.starts_with("//") {
                format!("https:{trimmed}")
            } else if trimmed.starts_with('/') {
                format!("{SZLCSC_ATTACH_BASE}{trimmed}")
            } else {
                format!("{SZLCSC_ATTACH_BASE}/{trimmed}")
            }
        })
        .or_else(|| {
            item.pointer("/device_info/attributes/Datasheet")
                .and_then(Value::as_str)
                .map(normalize_http_url)
        })
        .unwrap_or_default();

    let product_id = item
        .get("id")
        .and_then(Value::as_i64)
        .map(|v| v.to_string())
        .unwrap_or_default();
    let product_url = if !product_id.is_empty() {
        format!("https://item.szlcsc.com/{product_id}.html")
    } else if !code.is_empty() {
        format!("https://so.szlcsc.com/global.html?k={code}")
    } else {
        String::new()
    };

    let price = item
        .pointer("/priceList/0/price")
        .and_then(Value::as_f64);

    let stock = item.get("stockNumber").and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
    });

    let has_device = item
        .get("hasDevice")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        || item.get("device_info").map(Value::is_object).unwrap_or(false);

    let has_3d_model = item
        .pointer("/device_info/attributes/3D Model")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);

    let part_class = item
        .get("JLCPCB Part Class")
        .and_then(Value::as_str)
        .or_else(|| {
            item.pointer("/device_info/attributes/JLCPCB Part Class")
                .and_then(Value::as_str)
        })
        .unwrap_or_default()
        .trim()
        .to_string();

    let can_paster = item.get("canPaster").and_then(Value::as_bool);

    Some(SearchProductMeta {
        lcsc_code: code,
        mpn: if mpn.is_empty() { name.clone() } else { mpn },
        manufacturer,
        name,
        description: desc_parts.join(" | "),
        package_name,
        product_image_url,
        datasheet_url,
        product_url,
        price,
        stock,
        has_device,
        has_3d_model,
        category: catalog_name,
        part_class,
        can_paster,
    })
}

pub fn normalize_http_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with("//") {
        format!("https:{trimmed}")
    } else {
        trimmed.to_string()
    }
}

pub fn component_cache_dir(app: &AppHandle, lcsc_code: &str) -> CommandResult<PathBuf> {
    let base = crate::portable::app_data_dir(app)?;
    Ok(base.join("lcsc-cache").join(lcsc_code))
}

fn is_cache_fresh(path: &PathBuf) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    let Ok(elapsed) = SystemTime::now().duration_since(modified) else {
        return false;
    };
    elapsed.as_secs() < CACHE_TTL_SECS
}

pub fn fetch_component_raw(
    app: &AppHandle,
    lcsc_code: &str,
    force_refresh: bool,
) -> CommandResult<RawComponentBundle> {
    let cache_dir = component_cache_dir(app, lcsc_code)?;
    let bundle_path = cache_dir.join("bundle.json");

    if !force_refresh && bundle_path.is_file() && is_cache_fresh(&bundle_path) {
        if let Ok(raw) = fs::read_to_string(&bundle_path) {
            if let Ok(bundle) = serde_json::from_str::<RawComponentBundle>(&raw) {
                return Ok(bundle);
            }
        }
    }

    let url = format!("{LCEDA_COMPONENT_API}/{lcsc_code}/components?version=6.4.19.5");
    let component_json = get_json_direct_then_proxy(&url).map_err(|e| {
        CommandError::new(
            "LCSC_NETWORK_ERROR",
            format!("Failed to fetch LCSC component {lcsc_code}."),
            e,
        )
    })?;

    let success = component_json
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let result_obj = component_json.get("result");
    if !success || result_obj.is_none() || result_obj.unwrap().is_null() {
        return Err(CommandError::new(
            "LCSC_NO_FOOTPRINT_DATA",
            format!("Component {lcsc_code} has no EasyEDA symbol/footprint data."),
            component_json
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ));
    }

    let pick_for_code = |mut list: Vec<SearchProductMeta>| {
        list.iter()
            .position(|item| item.lcsc_code.eq_ignore_ascii_case(lcsc_code))
            .map(|idx| list.remove(idx))
            .or_else(|| list.into_iter().next())
    };
    let search_meta = search_pro_lceda(lcsc_code, 5)
        .ok()
        .and_then(pick_for_code)
        .or_else(|| search_pro_lceda_devices(lcsc_code, 5).ok().and_then(pick_for_code));

    let bundle = RawComponentBundle {
        component_json,
        search_meta,
    };

    if fs::create_dir_all(&cache_dir).is_ok() {
        if let Ok(serialized) = serde_json::to_string(&bundle) {
            let _ = fs::write(&bundle_path, serialized);
        }
    }

    Ok(bundle)
}

pub fn ensure_step_model(
    app: &AppHandle,
    lcsc_code: &str,
    step_uuid: &str,
) -> CommandResult<PathBuf> {
    let cache_dir = component_cache_dir(app, lcsc_code)?;
    fs::create_dir_all(&cache_dir).map_err(|e| {
        CommandError::new(
            "LCSC_CACHE_DIR_FAILED",
            "Failed to create LCSC cache directory.",
            e.to_string(),
        )
    })?;
    let step_path = cache_dir.join(format!("{step_uuid}.step"));
    if step_path.is_file() {
        if let Ok(head) = fs::read(&step_path) {
            if head.starts_with(b"ISO-10303-21") {
                return Ok(step_path);
            }
        }
    }

    let url = format!("{LCEDA_STEP_BASE_URL}/{step_uuid}");
    let bytes = get_bytes_direct_then_proxy(&url, "*/*").map_err(|e| {
        CommandError::new(
            "LCSC_STEP_DOWNLOAD_FAILED",
            format!("Failed to download 3D STEP model for {lcsc_code}."),
            e,
        )
    })?;

    if !bytes.starts_with(b"ISO-10303-21") {
        return Err(CommandError::new(
            "LCSC_STEP_INVALID",
            format!("3D model for {lcsc_code} is not a valid STEP (ISO-10303-21) file."),
            String::from_utf8_lossy(&bytes[..bytes.len().min(200)]).to_string(),
        ));
    }

    fs::write(&step_path, &bytes).map_err(|e| {
        CommandError::new(
            "LCSC_STEP_WRITE_FAILED",
            "Failed to write cached STEP model.",
            e.to_string(),
        )
    })?;
    Ok(step_path)
}

pub fn ensure_obj_model(
    app: &AppHandle,
    lcsc_code: &str,
    model_uuid: &str,
) -> CommandResult<PathBuf> {
    let cache_dir = component_cache_dir(app, lcsc_code)?;
    fs::create_dir_all(&cache_dir).map_err(|e| {
        CommandError::new(
            "LCSC_CACHE_DIR_FAILED",
            "Failed to create LCSC cache directory.",
            e.to_string(),
        )
    })?;
    let obj_path = cache_dir.join(format!("{model_uuid}.obj"));
    if obj_path.is_file() {
        if let Ok(meta) = fs::metadata(&obj_path) {
            if meta.len() > 64 {
                return Ok(obj_path);
            }
        }
    }

    let url = format!("{LCEDA_OBJ_BASE_URL}/{model_uuid}");
    let bytes = get_bytes_direct_then_proxy(&url, "text/plain, */*").map_err(|e| {
        CommandError::new(
            "LCSC_OBJ_DOWNLOAD_FAILED",
            format!("Failed to download 3D OBJ preview mesh for {lcsc_code}."),
            e,
        )
    })?;

    if bytes.len() < 64 || !bytes.windows(2).any(|w| w == b"v ") {
        return Err(CommandError::new(
            "LCSC_OBJ_INVALID",
            format!("3D OBJ response for {lcsc_code} does not contain valid mesh vertices."),
            String::from_utf8_lossy(&bytes[..bytes.len().min(200)]).to_string(),
        ));
    }

    fs::write(&obj_path, &bytes).map_err(|e| {
        CommandError::new(
            "LCSC_OBJ_WRITE_FAILED",
            "Failed to write cached OBJ preview mesh.",
            e.to_string(),
        )
    })?;
    Ok(obj_path)
}

pub fn download_datasheet_pdf_to_path(
    dest_path: &Path,
    lcsc_code: &str,
    datasheet_url: &str,
) -> CommandResult<PathBuf> {
    let trimmed = normalize_http_url(datasheet_url);
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "LCSC_NO_DATASHEET",
            format!("No datasheet URL available for {lcsc_code}."),
            String::new(),
        ));
    }

    if dest_path.is_file() {
        if let Ok(bytes) = fs::read(dest_path) {
            if bytes.starts_with(b"%PDF") {
                return Ok(dest_path.to_path_buf());
            }
        }
    }

    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            CommandError::new(
                "LCSC_DATASHEET_DIR_FAILED",
                "Failed to create Datasheet directory.",
                e.to_string(),
            )
        })?;
    }

    let bytes = get_bytes_direct_then_proxy(&trimmed, "application/pdf, */*").map_err(|e| {
        CommandError::new(
            "LCSC_DATASHEET_DOWNLOAD_FAILED",
            format!("Failed to download datasheet for {lcsc_code}."),
            e,
        )
    })?;

    if !bytes.starts_with(b"%PDF") {
        return Err(CommandError::new(
            "LCSC_DATASHEET_NOT_PDF",
            "Datasheet URL returned an HTML page instead of a direct PDF.",
            trimmed,
        ));
    }

    fs::write(dest_path, &bytes).map_err(|e| {
        CommandError::new(
            "LCSC_DATASHEET_WRITE_FAILED",
            "Failed to write datasheet PDF.",
            e.to_string(),
        )
    })?;
    Ok(dest_path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_pro_device_library_item_for_unlisted_lcsc_part() {
        let raw = json!({
            "title": "fdmf5820dc",
            "display_title": "FDMF5820DC",
            "description": "类型:MOSFET;连续漏极电流(Id):60A;",
            "product_code": "C891005",
            "images": [],
            "attributes": {
                "LCSC Part Name": "FDMF5820DC",
                "Supplier Part": "C891005",
                "Manufacturer": "onsemi(安森美)",
                "Manufacturer Part": "FDMF5820DC",
                "Supplier Footprint": "PQFN-31(5x5)",
                "Datasheet": "https://item.szlcsc.com/datasheet/FDMF5820DC/956475.html"
            }
        });
        let meta = parse_pro_device_item(&raw).expect("valid device meta");
        assert_eq!(meta.lcsc_code, "C891005");
        assert_eq!(meta.mpn, "FDMF5820DC");
        assert_eq!(meta.manufacturer, "onsemi(安森美)");
        assert_eq!(meta.package_name, "PQFN-31(5x5)");
        assert!(meta.has_device);
        assert!(meta.description.contains("PQFN-31(5x5)"));
        assert!(meta.description.contains("60A"));
    }

    #[test]
    fn rejects_pro_device_item_without_lcsc_code() {
        let raw = json!({
            "display_title": "CUSTOM_PART",
            "product_code": "",
            "attributes": { "Manufacturer Part": "CUSTOM_PART" }
        });
        assert!(parse_pro_device_item(&raw).is_none());
    }

    #[test]
    fn parses_pro_search_item_rich_filter_metadata() {
        let raw = json!({
            "id": 9243,
            "code": "C8734",
            "model": "STM32F103C8T6",
            "brandName": "ST(意法半导体)",
            "name": "ARM Cortex-M3 MCU",
            "standard": "LQFP-48(7x7)",
            "catalogName": "单片机(MCU/MPU/SOC)",
            "stockNumber": "98",
            "canPaster": true,
            "hasDevice": "accfc2f6010745268febab2459577079",
            "JLCPCB Part Class": "Basic Part",
            "priceList": [{ "price": 8.9 }],
            "device_info": {
                "attributes": {
                    "3D Model": "093be70396ff421eb2cdb946d5311efc"
                }
            }
        });
        let meta = parse_pro_search_item(&raw).expect("valid search meta");
        assert_eq!(meta.lcsc_code, "C8734");
        assert_eq!(meta.category, "单片机(MCU/MPU/SOC)");
        assert_eq!(meta.part_class, "Basic Part");
        assert_eq!(meta.can_paster, Some(true));
        assert!(meta.has_3d_model);
        assert_eq!(meta.price, Some(8.9));
        assert_eq!(meta.stock, Some(98));
    }
}
