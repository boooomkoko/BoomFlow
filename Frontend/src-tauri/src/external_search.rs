use std::time::Duration;

use rayon::prelude::*;

use regex::Regex;
use reqwest::blocking::Client;
use reqwest::header::{ACCEPT, REFERER};
use scraper::{Html, Selector};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalComponentSearchResult {
    pub source: String,
    pub mpn: String,
    pub manufacturer: String,
    pub description: String,
    pub detail_url: String,
    pub datasheet_url: String,
    pub has_symbol: bool,
    pub has_footprint: bool,
    pub has_3d_model: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lcsc_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumb_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stock: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part_class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_paster: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSearchSourceSummary {
    pub source: String,
    pub hits: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_hits: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedExternalSearchResponse {
    pub hits: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_hits: Option<usize>,
    pub page: usize,
    pub results: Vec<ExternalComponentSearchResult>,
    pub sources: Vec<ExternalSearchSourceSummary>,
}

const DEFAULT_TIMEOUT_SECS: u64 = 15;
const UL_SEARCH_URL: &str = "https://app.ultralibrarian.com/Search";
const UL_BASE_URL: &str = "https://app.ultralibrarian.com";
const SNAPEDA_SEARCH_URL: &str = "https://www.snapeda.com/api/v1/search_basic";
const SNAPEDA_PART_BASE_URL: &str = "https://www.snapeda.com/parts";
const SZLCSC_SEARCH_URL: &str = "https://so.szlcsc.com/global.html";
const SZLCSC_ITEM_BASE_URL: &str = "https://item.szlcsc.com";
const CSE_SEARCH_URL: &str = "https://componentsearchengine.com/partApi/suggestion";
const CSE_PART_BASE_URL: &str = "https://componentsearchengine.com/part-view";

#[allow(dead_code)]
pub fn search_external(
    query: &str,
    selected_sources: &[String],
    limit: usize,
) -> MergedExternalSearchResponse {
    search_external_paged(query, selected_sources, limit, 1)
}

pub fn search_external_paged(
    query: &str,
    selected_sources: &[String],
    limit: usize,
    page: usize,
) -> MergedExternalSearchResponse {
    let max_results = limit.clamp(1, 100);
    let curr_page = page.max(1);
    let sources = if selected_sources.is_empty() {
        vec![
            "ultralibrarian".to_string(),
            "snapeda".to_string(),
            "szlcsc".to_string(),
            "componentsearchengine".to_string(),
        ]
    } else {
        selected_sources.to_vec()
    };

    let query_text = query.to_string();
    let source_results: Vec<(
        String,
        Result<(Vec<ExternalComponentSearchResult>, Option<usize>), String>,
    )> = sources
        .par_iter()
        .map(|source| {
            let result = run_source_search(source, &query_text, max_results, curr_page);
            (source.clone(), result)
        })
        .collect();

    let mut all_results = Vec::new();
    let mut summaries = Vec::new();
    let mut total_hits_acc: Option<usize> = None;

    for (source, result) in source_results {
        match result {
            Ok((results, total)) => {
                if let Some(t) = total {
                    total_hits_acc = Some(total_hits_acc.unwrap_or(0).saturating_add(t));
                }
                summaries.push(ExternalSearchSourceSummary {
                    source: source.clone(),
                    hits: results.len(),
                    total_hits: total,
                    error: None,
                });
                all_results.extend(results);
            }
            Err(error) => {
                summaries.push(ExternalSearchSourceSummary {
                    source: source.clone(),
                    hits: 0,
                    total_hits: None,
                    error: Some(error),
                });
            }
        }
    }

    let capped = all_results
        .into_iter()
        .take(max_results * 2)
        .collect::<Vec<_>>();
    MergedExternalSearchResponse {
        hits: capped.len(),
        total_hits: total_hits_acc,
        page: curr_page,
        results: capped,
        sources: summaries,
    }
}

fn run_source_search(
    source: &str,
    query: &str,
    limit: usize,
    page: usize,
) -> Result<(Vec<ExternalComponentSearchResult>, Option<usize>), String> {
    match source {
        "ultralibrarian" => search_ultralibrarian(query, limit).map(|v| (v, None)),
        "snapeda" => search_snapeda(query, limit).map(|v| (v, None)),
        "szlcsc" => search_szlcsc_paged(query, limit, page),
        "componentsearchengine" => search_component_search_engine(query, limit).map(|v| (v, None)),
        _ => Err(format!("Unsupported source: {source}")),
    }
}

fn search_ultralibrarian(
    query: &str,
    limit: usize,
) -> Result<Vec<ExternalComponentSearchResult>, String> {
    let client = build_client("BoomFlow/1.0")?;
    let url = format!("{UL_SEARCH_URL}?q={}", urlencoding::encode(query));
    let html = client
        .get(url)
        .header(ACCEPT, "text/html,application/xhtml+xml")
        .send()
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .text()
        .map_err(|error| error.to_string())?;

    let document = Html::parse_document(&html);
    let item_sel =
        Selector::parse(".search-result-item").map_err(|_| "Invalid UL item selector")?;
    let link_sel = Selector::parse("a[href*='/details/']").map_err(|_| "Invalid UL link selector")?;
    let mfr_sel =
        Selector::parse(".text-center").map_err(|_| "Invalid UL manufacturer selector")?;
    let desc_sel = Selector::parse(".search-result-item-description")
        .map_err(|_| "Invalid UL description selector")?;

    let mut results = Vec::new();
    for card in document.select(&item_sel) {
        if results.len() >= limit {
            break;
        }
        if let Some(parsed) = parse_ultralibrarian_card(&card, &link_sel, &mfr_sel, &desc_sel) {
            results.push(parsed);
        }
    }
    Ok(results)
}

fn parse_ultralibrarian_card(
    card: &scraper::ElementRef,
    link_sel: &Selector,
    mfr_sel: &Selector,
    desc_sel: &Selector,
) -> Option<ExternalComponentSearchResult> {
    let link_el = card.select(link_sel).next()?;
    let href = link_el.value().attr("href")?;
    let detail_path = decode_html_entities(href.split("&amp;").next()?);
    let detail_url = format!("{UL_BASE_URL}{detail_path}");

    let path_only = detail_path.split('?').next().unwrap_or_default();
    let mpn = path_only
        .split('/')
        .filter(|segment| !segment.is_empty())
        .next_back()?
        .to_string();
    if mpn.is_empty() {
        return None;
    }

    let html_text = card.html();
    let manufacturer = card
        .select(mfr_sel)
        .next()
        .map(|el| el.text().collect::<Vec<_>>().join("").trim().to_string())
        .unwrap_or_default();
    let description = card
        .select(desc_sel)
        .next()
        .map(|el| {
            el.text()
                .collect::<Vec<_>>()
                .join("")
                .trim()
                .to_string()
        })
        .unwrap_or_default();

    Some(ExternalComponentSearchResult {
        source: "ultralibrarian".to_string(),
        mpn,
        manufacturer,
        description,
        detail_url,
        datasheet_url: String::new(),
        has_symbol: html_text.contains("model-availability-symbol-active"),
        has_footprint: html_text.contains("model-availability-footprint-active"),
        has_3d_model: html_text.contains("model-availability-threed-active"),
        lcsc_code: None,
        package_name: None,
        thumb_url: None,
        price: None,
        stock: None,
        category: None,
        part_class: None,
        can_paster: None,
    })
}

fn search_snapeda(query: &str, limit: usize) -> Result<Vec<ExternalComponentSearchResult>, String> {
    let client = build_client("BoomFlow/1.0")?;
    let url = format!(
        "{SNAPEDA_SEARCH_URL}?q={}&has_symbol=1&has_footprint=1",
        urlencoding::encode(query)
    );
    let data = fetch_json(&client, &url, None)?;
    let raw = data
        .get("results")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut results = Vec::new();
    for item in raw.into_iter().take(limit) {
        let part_name = item
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| item.get("part_number").and_then(Value::as_str))
            .or_else(|| item.get("urlname").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        if part_name.is_empty() {
            continue;
        }
        let manufacturer = item
            .get("manufacturer")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let url_name = item
            .get("urlname")
            .and_then(Value::as_str)
            .unwrap_or(part_name.as_str());
        let detail_url = format!(
            "{SNAPEDA_PART_BASE_URL}/{}/{}/view-part/",
            urlencoding::encode(url_name),
            urlencoding::encode(&manufacturer)
        );
        results.push(ExternalComponentSearchResult {
            source: "snapeda".to_string(),
            mpn: part_name,
            manufacturer,
            description: item
                .get("short_description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            detail_url,
            datasheet_url: item
                .get("datasheeturl")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            has_symbol: item
                .get("has_symbol")
                .and_then(Value::as_i64)
                .unwrap_or_default()
                == 1,
            has_footprint: item
                .get("has_footprint")
                .and_then(Value::as_i64)
                .unwrap_or_default()
                == 1,
            has_3d_model: item
                .get("has_3d")
                .and_then(Value::as_i64)
                .unwrap_or_default()
                == 1,
            lcsc_code: None,
            package_name: None,
            thumb_url: None,
            price: None,
            stock: None,
            category: None,
            part_class: None,
            can_paster: None,
        });
    }
    Ok(results)
}

fn pick_exact_lcsc_meta(
    mut items: Vec<crate::lcsc::client::SearchProductMeta>,
    code: &str,
) -> Option<crate::lcsc::client::SearchProductMeta> {
    items
        .iter()
        .position(|m| m.lcsc_code.eq_ignore_ascii_case(code))
        .map(|idx| items.remove(idx))
        .or_else(|| items.into_iter().next())
}

fn search_szlcsc_paged(
    query: &str,
    limit: usize,
    page: usize,
) -> Result<(Vec<ExternalComponentSearchResult>, Option<usize>), String> {
    // 1. If the user entered one or more space/comma/newline-separated LCSC C-codes (e.g. "C165948 C529580"),
    //    query each code precisely in parallel chunks (up to 100 codes), falling back to the official LCSC
    //    device library API so discontinued/delisted SKUs still carry full metadata.
    if let Some(codes) = crate::lcsc::client::extract_lcsc_codes_if_batch(query) {
        let total_codes = codes.len();
        let target_codes: Vec<String> = codes.into_iter().take(limit.max(20).min(100)).collect();
        let mut results: Vec<ExternalComponentSearchResult> = Vec::with_capacity(target_codes.len());
        for chunk in target_codes.chunks(6) {
            let chunk_items: Vec<ExternalComponentSearchResult> = chunk
                .par_iter()
                .map(|code| {
                    let meta = crate::lcsc::client::search_pro_lceda(code, 5)
                        .ok()
                        .and_then(|items| pick_exact_lcsc_meta(items, code))
                        .or_else(|| {
                            crate::lcsc::client::search_pro_lceda_devices(code, 5)
                                .ok()
                                .and_then(|items| pick_exact_lcsc_meta(items, code))
                        });
                    if let Some(meta) = meta {
                        return map_pro_lceda_meta(meta);
                    }
                    ExternalComponentSearchResult {
                        source: "szlcsc".to_string(),
                        mpn: code.clone(),
                        manufacturer: String::new(),
                        description: format!("立创编号 {code}（可直接点击预览/下载）"),
                        detail_url: format!("https://so.szlcsc.com/global.html?k={code}"),
                        datasheet_url: String::new(),
                        has_symbol: true,
                        has_footprint: true,
                        has_3d_model: false,
                        lcsc_code: Some(code.clone()),
                        package_name: None,
                        thumb_url: None,
                        price: None,
                        stock: None,
                        category: None,
                        part_class: None,
                        can_paster: None,
                    }
                })
                .collect();
            results.extend(chunk_items);
        }
        return Ok((results, Some(total_codes)));
    }

    // 2. Primary fast keyword search via pro.lceda.cn mall product JSON API (with pagination)
    let trimmed_query = query.trim();
    let curr_page = page.max(1);
    let page_size = limit.clamp(1, 50);
    let (mut merged, total_hits) =
        crate::lcsc::client::search_pro_lceda_paged(trimmed_query, curr_page, page_size)
            .unwrap_or_else(|_| (Vec::new(), None));
    let has_exact_match = merged.iter().any(|item| {
        item.mpn.eq_ignore_ascii_case(trimmed_query)
            || item.lcsc_code.eq_ignore_ascii_case(trimmed_query)
    });

    // 3. Supplement / fall back to JLCEDA Pro's official LCSC device library search when mall
    //    search has no hits or lacks an exact match on page 1 (covers delisted parts such as
    //    C891005 / FDMF5820DC that remain available in EasyEDA's official library).
    if merged.is_empty() || (curr_page == 1 && !has_exact_match && merged.len() < page_size) {
        if let Ok(device_items) =
            crate::lcsc::client::search_pro_lceda_devices_paged(trimmed_query, curr_page, page_size)
        {
            for item in device_items {
                if merged.len() >= page_size {
                    break;
                }
                let dup = !item.lcsc_code.is_empty()
                    && merged
                        .iter()
                        .any(|existing| existing.lcsc_code.eq_ignore_ascii_case(&item.lcsc_code));
                if !dup {
                    merged.push(item);
                }
            }
        }
    }

    if !merged.is_empty() {
        let count = merged.len();
        return Ok((
            merged.into_iter().map(map_pro_lceda_meta).collect(),
            total_hits.or(Some(count)),
        ));
    }

    if curr_page > 1 {
        return Ok((Vec::new(), total_hits));
    }

    // 4. Fallback legacy HTML scrape of so.szlcsc.com
    let client = build_client("BoomFlow/1.0")?;
    let url = format!("{SZLCSC_SEARCH_URL}?k={}", urlencoding::encode(query));
    let html = client
        .get(url)
        .header(ACCEPT, "text/html,application/xhtml+xml")
        .send()
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .text()
        .map_err(|error| error.to_string())?;

    let products = extract_szlcsc_product_list(&html).unwrap_or_default();
    let mut results = Vec::new();
    for record in products.into_iter().take(limit) {
        if let Some(parsed) = map_szlcsc_product(&record) {
            results.push(parsed);
        }
    }
    let count = results.len();
    Ok((results, Some(count)))
}

fn map_pro_lceda_meta(meta: crate::lcsc::client::SearchProductMeta) -> ExternalComponentSearchResult {
    let has_cad = meta.has_device || !meta.lcsc_code.is_empty();
    ExternalComponentSearchResult {
        source: "szlcsc".to_string(),
        mpn: meta.mpn,
        manufacturer: meta.manufacturer,
        description: meta.description,
        detail_url: meta.product_url,
        datasheet_url: meta.datasheet_url,
        has_symbol: has_cad,
        has_footprint: has_cad,
        has_3d_model: meta.has_3d_model,
        lcsc_code: (!meta.lcsc_code.is_empty()).then_some(meta.lcsc_code),
        package_name: (!meta.package_name.is_empty()).then_some(meta.package_name),
        thumb_url: (!meta.product_image_url.is_empty()).then_some(meta.product_image_url),
        price: meta.price,
        stock: meta.stock,
        category: (!meta.category.is_empty()).then_some(meta.category),
        part_class: (!meta.part_class.is_empty()).then_some(meta.part_class),
        can_paster: meta.can_paster,
    }
}

fn extract_szlcsc_product_list(html: &str) -> Option<Vec<Value>> {
    let document = Html::parse_document(html);
    let script_sel = Selector::parse("script").ok()?;

    for script_el in document.select(&script_sel) {
        let id = script_el.value().attr("id").unwrap_or("");
        if id == "__NEXT_DATA__" || id == "__PROPS__" {
            let content = script_el.text().collect::<Vec<_>>().join("");
            if let Some(items) = parse_szlcsc_products(&content) {
                return Some(items);
            }
        }
    }

    let props_regex =
        Regex::new(r#"window\.__PROPS__\s*=\s*(\{[\s\S]*?\});?\s*(?:</script>|\n)"#).ok()?;
    if let Some(captures) = props_regex.captures(html) {
        if let Some(items) = parse_szlcsc_products(captures.get(1)?.as_str()) {
            return Some(items);
        }
    }

    let next_assign_regex =
        Regex::new(r#"window\.__NEXT_DATA__\s*=\s*(\{[\s\S]*?\});?\s*(?:</script>|\n)"#).ok()?;
    if let Some(captures) = next_assign_regex.captures(html) {
        if let Some(items) = parse_szlcsc_products(captures.get(1)?.as_str()) {
            return Some(items);
        }
    }

    None
}

fn parse_szlcsc_products(payload: &str) -> Option<Vec<Value>> {
    let value = serde_json::from_str::<Value>(payload).ok()?;
    value
        .pointer("/props/pageProps/soData/searchResult/productRecordList")
        .and_then(Value::as_array)
        .cloned()
        .or_else(|| {
            value
                .pointer("/pageProps/soData/searchResult/productRecordList")
                .and_then(Value::as_array)
                .cloned()
        })
        .or_else(|| {
            value
                .pointer("/props/pageProps/productRecordList")
                .and_then(Value::as_array)
                .cloned()
        })
        .or_else(|| {
            value
                .pointer("/pageProps/productRecordList")
                .and_then(Value::as_array)
                .cloned()
        })
}

fn map_szlcsc_product(record: &Value) -> Option<ExternalComponentSearchResult> {
    let vo = record.get("productVO").unwrap_or(record);
    let mpn = vo.get("productModel").and_then(Value::as_str)?.to_string();
    if mpn.is_empty() {
        return None;
    }

    let manufacturer = vo
        .get("productGradePlateName")
        .and_then(Value::as_str)
        .or_else(|| record.get("lightBrandName").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string();
    let product_id = vo
        .get("productId")
        .and_then(Value::as_i64)
        .map(|value| value.to_string())
        .or_else(|| {
            vo.get("productCode")
                .and_then(Value::as_str)
                .map(ToString::to_string)
        })
        .unwrap_or_default();

    let mut description_parts = Vec::new();
    if let Some(name) = vo.get("productName").and_then(Value::as_str) {
        if !name.is_empty() {
            description_parts.push(name.to_string());
        }
    }
    if let Some(package_type) = vo.get("encapsulationModel").and_then(Value::as_str) {
        if !package_type.is_empty() {
            description_parts.push(format!("Package: {package_type}"));
        }
    }
    if let Some(catalog_name) = record.get("lightCatalogName").and_then(Value::as_str) {
        if !catalog_name.is_empty() {
            description_parts.push(catalog_name.to_string());
        }
    }

    Some(ExternalComponentSearchResult {
        source: "szlcsc".to_string(),
        mpn,
        manufacturer,
        description: description_parts.join(" | "),
        detail_url: if product_id.is_empty() {
            String::new()
        } else {
            format!("{SZLCSC_ITEM_BASE_URL}/{product_id}.html")
        },
        datasheet_url: vo
            .get("pdfUrl")
            .and_then(Value::as_str)
            .or_else(|| vo.get("datasheetUrl").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string(),
        has_symbol: false,
        has_footprint: false,
        has_3d_model: false,
        lcsc_code: vo
            .get("productCode")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_uppercase()),
        package_name: vo
            .get("encapsulationModel")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.trim().to_string()),
        thumb_url: None,
        price: None,
        stock: None,
        category: None,
        part_class: None,
        can_paster: None,
    })
}

fn search_component_search_engine(
    query: &str,
    limit: usize,
) -> Result<Vec<ExternalComponentSearchResult>, String> {
    let client = build_client(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    )?;
    let url = format!("{CSE_SEARCH_URL}?partNumber={}", urlencoding::encode(query));
    let data = fetch_json(&client, &url, Some("https://componentsearchengine.com/"))?;

    let suggestions = if let Some(items) = data.as_array() {
        items.clone()
    } else if let Some(items) = data.pointer("/data/suggestions").and_then(Value::as_array) {
        items.clone()
    } else if let Some(items) = data.get("suggestions").and_then(Value::as_array) {
        items.clone()
    } else {
        Vec::new()
    };

    let mut results = Vec::new();
    for item in suggestions.into_iter().take(limit) {
        let mpn = item
            .get("part_name")
            .and_then(Value::as_str)
            .or_else(|| item.get("partName").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        if mpn.is_empty() {
            continue;
        }
        let manufacturer = item
            .get("manufacturer")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let description = item
            .get("ihs_description")
            .and_then(Value::as_str)
            .or_else(|| item.get("description").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        let status = item
            .get("Samacsys Status")
            .and_then(Value::as_str)
            .or_else(|| item.get("samacsysStatus").and_then(Value::as_str))
            .or_else(|| item.get("status").and_then(Value::as_str))
            .unwrap_or_default();
        let is_released = status == "Released";

        let detail_url = if !manufacturer.is_empty() {
            format!(
                "{CSE_PART_BASE_URL}/{}/{}",
                urlencoding::encode(&mpn),
                urlencoding::encode(&manufacturer)
            )
        } else {
            format!("{CSE_PART_BASE_URL}/{}", urlencoding::encode(&mpn))
        };

        results.push(ExternalComponentSearchResult {
            source: "componentsearchengine".to_string(),
            mpn,
            manufacturer,
            description,
            detail_url,
            datasheet_url: item
                .get("datasheetUrl")
                .and_then(Value::as_str)
                .or_else(|| item.get("datasheet_url").and_then(Value::as_str))
                .unwrap_or_default()
                .to_string(),
            has_symbol: is_released,
            has_footprint: is_released,
            has_3d_model: false,
            lcsc_code: None,
            package_name: None,
            thumb_url: None,
            price: None,
            stock: None,
            category: None,
            part_class: None,
            can_paster: None,
        });
    }

    Ok(results)
}

fn build_client(user_agent: &str) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(DEFAULT_TIMEOUT_SECS))
        .user_agent(user_agent)
        .build()
        .map_err(|error| error.to_string())
}

fn fetch_json(client: &Client, url: &str, referer: Option<&str>) -> Result<Value, String> {
    let mut request = client.get(url).header(ACCEPT, "application/json");
    if let Some(value) = referer {
        request = request.header(REFERER, value);
    }
    request
        .send()
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json::<Value>()
        .map_err(|error| error.to_string())
}

fn decode_html_entities(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}
