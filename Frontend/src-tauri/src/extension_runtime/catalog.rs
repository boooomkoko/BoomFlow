//! Signed Dual-Source Catalog Client (P1 — 2-Role Atomic Bundle).
//!
//! Responsibilities:
//! - Manages built-in (`official`, auto-discovered `starter-local`) and user-configured custom
//!   catalog sources (`local_dir`, `custom_https`) persisted atomically in `catalog-sources.json`.
//! - Fetches remote HTTP(S) bundles using `reqwest::blocking::Client` with short timeouts,
//!   `ETag` / `If-None-Match` cache in `<ext-runtime>/catalog-cache/`, and automatic fallback URL
//!   failover.
//! - Reads local directory `index.json` catalogs for offline / local development use.
//! - Enforces per-source anti-rollback (`serial >= highest_seen_serial`), bundle expiry
//!   (`expires_at_ms == 0 || now <= expires_at_ms`), and optional `minisign` signature verification
//!   via `plugin_core::verify_minisign_signature` when `public_key` is configured.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use plugin_core::{
    verify_minisign_signature, EnginesSpec, LocalizedText, RiskLevel, TrustTier,
};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

use super::{
    journal::{atomic_write_bytes, now_epoch_ms},
    paths::{is_reparse_point, sanitize_segment, PluginStoragePaths},
    registry::RevocationEntry,
};

pub const OFFICIAL_SOURCE_ID: &str = "official";
pub const STARTER_LOCAL_SOURCE_ID: &str = "starter-local";
pub const OFFICIAL_PRIMARY_INDEX_URL: &str = "https://flow.boooom.cn/plugins/index.json";
pub const OFFICIAL_FALLBACK_INDEX_URL: &str =
    "https://cdn.jsdelivr.net/gh/boooomkoko/BoomFlow@main/plugins-catalog/index.json";

const CATALOG_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CATALOG_READ_TIMEOUT: Duration = Duration::from_secs(12);
const MAX_CATALOG_INDEX_BYTES: u64 = 16 * 1024 * 1024; // 16 MiB safety bound

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSourceDto {
    pub id: String,
    pub name: String,
    pub index_url: String,
    #[serde(default)]
    pub fallback_url: Option<String>,
    #[serde(default)]
    pub public_key: Option<String>,
    pub enabled: bool,
    pub is_builtin: bool,
    /// `"official" | "local_dir" | "custom_https"`
    pub source_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPluginEntry {
    pub id: String,
    pub publisher: String,
    #[serde(default)]
    pub publisher_id: String,
    pub version: String,
    pub display_name: LocalizedText,
    pub description: LocalizedText,
    pub category: String,
    #[serde(default)]
    pub slot: Option<String>,
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub runtimes: Vec<String>,
    pub trust_tier: TrustTier,
    pub risk_level: RiskLevel,
    #[serde(default)]
    pub is_opaque: bool,
    #[serde(default)]
    pub license: String,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default = "default_catalog_engines")]
    pub engines: EnginesSpec,
    #[serde(default)]
    pub requires_capabilities: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    pub download_url: String,
    #[serde(default)]
    pub fallback_urls: Vec<String>,
    pub download_sha256: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub quality_score: f64,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub replaces: Vec<String>,
}

fn default_catalog_engines() -> EnginesSpec {
    EnginesSpec {
        boomflow: ">=0.3.28".to_string(),
        plugin_api: plugin_core::PLUGIN_API_VERSION,
        allegro: None,
        capture: None,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogBundle {
    pub schema_version: u32,
    pub serial: u64,
    pub issued_at_ms: u64,
    #[serde(default)]
    pub expires_at_ms: u64,
    #[serde(default)]
    pub plugins: Vec<CatalogPluginEntry>,
    #[serde(default)]
    pub revocations: Vec<RevocationEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedCatalogSourcesFile {
    schema_version: u32,
    #[serde(default)]
    custom_sources: Vec<CatalogSourceDto>,
    #[serde(default)]
    disabled_builtin_sources: BTreeSet<String>,
    #[serde(default)]
    highest_seen_serials: BTreeMap<String, u64>,
    #[serde(default)]
    last_synced_at_ms: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CachedCatalogMeta {
    #[serde(default)]
    etag: Option<String>,
    #[serde(default)]
    fetched_url: Option<String>,
    #[serde(default)]
    fetched_at_ms: u64,
    #[serde(default)]
    serial: u64,
}

#[derive(Debug, Clone)]
pub struct FetchedCatalogResult {
    pub bundle: CatalogBundle,
    pub raw_bytes: Option<Vec<u8>>,
    pub etag: Option<String>,
    pub fetched_url: String,
    pub fetched_at_ms: u64,
}

#[derive(Debug, Default)]
pub struct CatalogClient {
    sources_file: Option<PathBuf>,
    cache_dir: Option<PathBuf>,
    resource_roots: Vec<PathBuf>,
    persisted: PersistedCatalogSourcesFile,
}

impl CatalogClient {
    pub fn load_from_paths(paths: &PluginStoragePaths, resource_roots: Vec<PathBuf>) -> Self {
        let sources_file = paths.root_dir.join("catalog-sources.json");
        let cache_dir = paths.root_dir.join("catalog-cache");
        let mut client = Self {
            sources_file: Some(sources_file.clone()),
            cache_dir: Some(cache_dir),
            resource_roots,
            persisted: PersistedCatalogSourcesFile {
                schema_version: 1,
                ..Default::default()
            },
        };
        if let Ok(bytes) = fs::read(&sources_file) {
            if let Ok(parsed) = serde_json::from_slice::<PersistedCatalogSourcesFile>(&bytes) {
                client.persisted = parsed;
                if client.persisted.schema_version == 0 {
                    client.persisted.schema_version = 1;
                }
            }
        }
        client
    }

    pub fn cache_dir(&self) -> Option<&Path> {
        self.cache_dir.as_deref()
    }

    pub fn highest_seen_serial(&self, source_id: &str) -> u64 {
        self.persisted
            .highest_seen_serials
            .get(source_id)
            .copied()
            .unwrap_or(0)
    }

    pub fn latest_synced_at_ms(&self) -> Option<u64> {
        self.persisted.last_synced_at_ms.values().copied().max()
    }

    fn save_sources_file(&self) -> CommandResult<()> {
        let Some(path) = self.sources_file.as_ref() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                CommandError::new(
                    "CATALOG_SOURCES_DIR_FAILED",
                    "Failed to create directory for catalog-sources.json.",
                    err.to_string(),
                )
            })?;
        }
        let bytes = serde_json::to_vec_pretty(&self.persisted).map_err(|err| {
            CommandError::new(
                "CATALOG_SOURCES_SERIALIZE_FAILED",
                "Failed to serialize catalog-sources.json.",
                err.to_string(),
            )
        })?;
        atomic_write_bytes(path, &bytes)
    }

    /// Returns all active + built-in catalog sources.
    pub fn list_sources(&self) -> Vec<CatalogSourceDto> {
        let mut sources = Vec::new();

        sources.push(CatalogSourceDto {
            id: OFFICIAL_SOURCE_ID.to_string(),
            name: "BoomFlow Official Catalog".to_string(),
            index_url: OFFICIAL_PRIMARY_INDEX_URL.to_string(),
            fallback_url: Some(OFFICIAL_FALLBACK_INDEX_URL.to_string()),
            public_key: None,
            enabled: !self
                .persisted
                .disabled_builtin_sources
                .contains(OFFICIAL_SOURCE_ID),
            is_builtin: true,
            source_type: "official".to_string(),
        });

        if let Some(starter_index) = discover_starter_catalog_index(&self.resource_roots) {
            sources.push(CatalogSourceDto {
                id: STARTER_LOCAL_SOURCE_ID.to_string(),
                name: "BoomFlow Starter Catalog (Local)".to_string(),
                index_url: starter_index.to_string_lossy().to_string(),
                fallback_url: None,
                public_key: None,
                enabled: !self
                    .persisted
                    .disabled_builtin_sources
                    .contains(STARTER_LOCAL_SOURCE_ID),
                is_builtin: true,
                source_type: "local_dir".to_string(),
            });
        }

        for custom in &self.persisted.custom_sources {
            sources.push(custom.clone());
        }

        sources
    }

    pub fn add_source(
        &mut self,
        id: Option<String>,
        name: String,
        index_url: String,
        fallback_url: Option<String>,
        public_key: Option<String>,
        source_type: Option<String>,
    ) -> CommandResult<CatalogSourceDto> {
        let name_trimmed = name.trim().to_string();
        if name_trimmed.is_empty() {
            return Err(CommandError::new(
                "CATALOG_SOURCE_INVALID",
                "Catalog source name must not be empty.",
                "",
            ));
        }

        let url_trimmed = index_url.trim().to_string();
        if url_trimmed.is_empty() {
            return Err(CommandError::new(
                "CATALOG_SOURCE_INVALID",
                "Catalog source indexUrl must not be empty.",
                "",
            ));
        }

        let resolved_type = resolve_custom_source_type(&url_trimmed, source_type.as_deref())?;
        if resolved_type == "custom_https" && !is_allowed_http_catalog_url(&url_trimmed) {
            return Err(CommandError::new(
                "CATALOG_URL_UNSAFE",
                "Custom remote catalog URL must use https:// (or http://localhost / http://127.0.0.1 for local development).",
                url_trimmed,
            ));
        }

        let cleaned_fallback = fallback_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref fb) = cleaned_fallback {
            if resolved_type == "custom_https" && !is_allowed_http_catalog_url(fb) {
                return Err(CommandError::new(
                    "CATALOG_URL_UNSAFE",
                    "Fallback catalog URL must use https:// (or localhost http://).",
                    fb.clone(),
                ));
            }
        }

        let raw_id = id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| derive_source_id(&name_trimmed));
        let clean_id = sanitize_segment(&raw_id)?;

        if matches!(
            clean_id.as_str(),
            OFFICIAL_SOURCE_ID | STARTER_LOCAL_SOURCE_ID | "local"
        ) {
            return Err(CommandError::new(
                "CATALOG_SOURCE_ID_RESERVED",
                "Cannot use a reserved built-in catalog source ID.",
                clean_id,
            ));
        }
        if self
            .persisted
            .custom_sources
            .iter()
            .any(|s| s.id == clean_id)
        {
            return Err(CommandError::new(
                "CATALOG_SOURCE_ALREADY_EXISTS",
                "A catalog source with this ID already exists.",
                clean_id,
            ));
        }

        let dto = CatalogSourceDto {
            id: clean_id,
            name: name_trimmed,
            index_url: url_trimmed,
            fallback_url: cleaned_fallback,
            public_key: public_key
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            enabled: true,
            is_builtin: false,
            source_type: resolved_type,
        };

        self.persisted.custom_sources.push(dto.clone());
        self.save_sources_file()?;
        Ok(dto)
    }

    pub fn remove_source(&mut self, source_id: &str) -> CommandResult<bool> {
        let trimmed = source_id.trim();
        if matches!(trimmed, OFFICIAL_SOURCE_ID | STARTER_LOCAL_SOURCE_ID) {
            return Err(CommandError::new(
                "CATALOG_BUILTIN_SOURCE_IMMUTABLE",
                "Built-in catalog sources cannot be removed.",
                trimmed.to_string(),
            ));
        }

        let before = self.persisted.custom_sources.len();
        self.persisted.custom_sources.retain(|s| s.id != trimmed);
        if self.persisted.custom_sources.len() == before {
            return Ok(false);
        }

        self.persisted.highest_seen_serials.remove(trimmed);
        self.persisted.last_synced_at_ms.remove(trimmed);
        self.save_sources_file()?;

        if let Some(cache_dir) = self.cache_dir.as_ref() {
            if let Ok(safe) = sanitize_segment(trimmed) {
                let _ = fs::remove_file(cache_dir.join(format!("{safe}.bundle.json")));
                let _ = fs::remove_file(cache_dir.join(format!("{safe}.meta.json")));
            }
        }
        Ok(true)
    }

    pub fn set_source_enabled(
        &mut self,
        source_id: &str,
        enabled: bool,
    ) -> CommandResult<CatalogSourceDto> {
        let trimmed = source_id.trim();
        if trimmed == OFFICIAL_SOURCE_ID || trimmed == STARTER_LOCAL_SOURCE_ID {
            let exists = self.list_sources().into_iter().any(|s| s.id == trimmed);
            if !exists {
                return Err(CommandError::new(
                    "CATALOG_SOURCE_NOT_FOUND",
                    "Catalog source was not found.",
                    trimmed.to_string(),
                ));
            }
            if enabled {
                self.persisted.disabled_builtin_sources.remove(trimmed);
            } else {
                self.persisted
                    .disabled_builtin_sources
                    .insert(trimmed.to_string());
            }
            self.save_sources_file()?;
            return self
                .list_sources()
                .into_iter()
                .find(|s| s.id == trimmed)
                .ok_or_else(|| {
                    CommandError::new(
                        "CATALOG_SOURCE_NOT_FOUND",
                        "Catalog source was not found.",
                        trimmed.to_string(),
                    )
                });
        }

        let updated = {
            let Some(custom) = self
                .persisted
                .custom_sources
                .iter_mut()
                .find(|s| s.id == trimmed)
            else {
                return Err(CommandError::new(
                    "CATALOG_SOURCE_NOT_FOUND",
                    "Catalog source was not found.",
                    trimmed.to_string(),
                ));
            };
            custom.enabled = enabled;
            custom.clone()
        };

        self.save_sources_file()?;
        Ok(updated)
    }

    /// Reads the cached bundle for a source (if present on disk), checking expiry and anti-rollback.
    pub fn read_cached_bundle(
        &self,
        source_id: &str,
        now_ms: u64,
    ) -> CommandResult<Option<CatalogBundle>> {
        let Some(cache_dir) = self.cache_dir.as_ref() else {
            return Ok(None);
        };
        let safe = sanitize_segment(source_id)?;
        let bundle_path = cache_dir.join(format!("{safe}.bundle.json"));
        if !bundle_path.is_file() {
            return Ok(None);
        }
        let raw = fs::read(&bundle_path).map_err(|err| {
            CommandError::new(
                "CATALOG_CACHE_READ_FAILED",
                "Failed to read cached catalog bundle.",
                format!("{}: {}", bundle_path.display(), err),
            )
        })?;
        let highest = self.highest_seen_serial(source_id);
        let bundle = verify_and_parse_bundle(&raw, None, None, highest, now_ms)?;
        Ok(Some(bundle))
    }

    /// Commits a freshly fetched bundle into `<ext-runtime>/catalog-cache/` and persists
    /// anti-rollback high-water marks in `catalog-sources.json`.
    pub fn commit_fetched_bundle(
        &mut self,
        source_id: &str,
        fetched: &FetchedCatalogResult,
    ) -> CommandResult<()> {
        let prev_serial = self.highest_seen_serial(source_id);
        if fetched.bundle.serial < prev_serial {
            return Err(CommandError::new(
                "CATALOG_ROLLBACK_REJECTED",
                "Rejected catalog bundle with older serial number than previously seen.",
                format!(
                    "source={} incoming={} highestSeen={}",
                    source_id, fetched.bundle.serial, prev_serial
                ),
            ));
        }

        if let Some(cache_dir) = self.cache_dir.as_ref() {
            fs::create_dir_all(cache_dir).map_err(|err| {
                CommandError::new(
                    "CATALOG_CACHE_DIR_FAILED",
                    "Failed to create catalog-cache directory.",
                    err.to_string(),
                )
            })?;
            let safe = sanitize_segment(source_id)?;
            if let Some(ref raw_bytes) = fetched.raw_bytes {
                let bundle_path = cache_dir.join(format!("{safe}.bundle.json"));
                atomic_write_bytes(&bundle_path, raw_bytes)?;
            }
            let meta = CachedCatalogMeta {
                etag: fetched.etag.clone(),
                fetched_url: Some(fetched.fetched_url.clone()),
                fetched_at_ms: fetched.fetched_at_ms,
                serial: fetched.bundle.serial,
            };
            let meta_bytes = serde_json::to_vec_pretty(&meta).map_err(|err| {
                CommandError::new(
                    "CATALOG_CACHE_META_SERIALIZE_FAILED",
                    "Failed to serialize catalog cache metadata.",
                    err.to_string(),
                )
            })?;
            let meta_path = cache_dir.join(format!("{safe}.meta.json"));
            atomic_write_bytes(&meta_path, &meta_bytes)?;
        }

        self.persisted
            .highest_seen_serials
            .insert(source_id.to_string(), fetched.bundle.serial);
        self.persisted
            .last_synced_at_ms
            .insert(source_id.to_string(), fetched.fetched_at_ms);
        self.save_sources_file()?;
        Ok(())
    }

    /// Convenience helper for synchronous refresh of a single source (used in tests and direct callers).
    #[allow(dead_code)]
    pub fn refresh_source_sync(
        &mut self,
        source: &CatalogSourceDto,
        now_ms: u64,
    ) -> CommandResult<CatalogBundle> {
        let highest = self.highest_seen_serial(&source.id);
        let fetched = fetch_catalog_source_blocking(
            source,
            self.cache_dir.as_deref(),
            highest,
            now_ms,
        )?;
        self.commit_fetched_bundle(&source.id, &fetched)?;
        Ok(fetched.bundle)
    }
}

/// Fetches a catalog bundle from either a local directory/file or remote HTTP(S) endpoints
/// with ETag caching and fallback failover.
///
/// Designed to run WITHOUT holding any mutex lock on `ExtensionRuntimeState`.
pub fn fetch_catalog_source_blocking(
    source: &CatalogSourceDto,
    cache_dir: Option<&Path>,
    highest_seen_serial: u64,
    now_ms: u64,
) -> CommandResult<FetchedCatalogResult> {
    if is_http_url(&source.index_url) {
        fetch_remote_catalog_blocking(source, cache_dir, highest_seen_serial, now_ms)
    } else {
        fetch_local_catalog_blocking(source, highest_seen_serial, now_ms)
    }
}

fn fetch_local_catalog_blocking(
    source: &CatalogSourceDto,
    highest_seen_serial: u64,
    now_ms: u64,
) -> CommandResult<FetchedCatalogResult> {
    let index_path = resolve_local_index_path(&source.index_url)?;

    let need_sig = source
        .public_key
        .as_deref()
        .map_or(false, |k| !k.trim().is_empty());

    let (raw_bytes, sig_opt) = read_local_catalog_files_direct(&index_path, need_sig)?;

    let bundle = verify_and_parse_bundle(
        &raw_bytes,
        sig_opt.as_deref(),
        source.public_key.as_deref(),
        highest_seen_serial,
        now_ms,
    )?;

    Ok(FetchedCatalogResult {
        bundle,
        raw_bytes: Some(raw_bytes),
        etag: None,
        fetched_url: index_path.to_string_lossy().to_string(),
        fetched_at_ms: now_ms,
    })
}

fn read_local_catalog_files_direct(
    index_path: &Path,
    include_sig: bool,
) -> CommandResult<(Vec<u8>, Option<String>)> {
    if !index_path.is_file() {
        return Err(CommandError::new(
            "CATALOG_LOCAL_INDEX_NOT_FOUND",
            "Local catalog index.json was not found.",
            index_path.display().to_string(),
        ));
    }
    if is_reparse_point(index_path) {
        return Err(CommandError::new(
            "CATALOG_LOCAL_REPARSE_REJECTED",
            "Local catalog index.json must not be a symlink or reparse point.",
            index_path.display().to_string(),
        ));
    }
    let meta = fs::metadata(index_path).map_err(|err| {
        CommandError::new(
            "CATALOG_LOCAL_READ_FAILED",
            "Failed to inspect local catalog index.json.",
            format!("{}: {}", index_path.display(), err),
        )
    })?;
    if meta.len() > MAX_CATALOG_INDEX_BYTES {
        return Err(CommandError::new(
            "CATALOG_INDEX_TOO_LARGE",
            "Catalog index.json exceeds maximum allowed size.",
            format!("size={} max={}", meta.len(), MAX_CATALOG_INDEX_BYTES),
        ));
    }
    let raw_bytes = fs::read(index_path).map_err(|err| {
        CommandError::new(
            "CATALOG_LOCAL_READ_FAILED",
            "Failed to read local catalog index.json.",
            format!("{}: {}", index_path.display(), err),
        )
    })?;
    let sig_opt = if include_sig {
        let sig_path = PathBuf::from(format!("{}.minisig", index_path.display()));
        if sig_path.is_file() && !is_reparse_point(&sig_path) {
            fs::read_to_string(&sig_path).ok()
        } else {
            None
        }
    } else {
        None
    };
    Ok((raw_bytes, sig_opt))
}

fn fetch_remote_catalog_blocking(
    source: &CatalogSourceDto,
    cache_dir: Option<&Path>,
    highest_seen_serial: u64,
    now_ms: u64,
) -> CommandResult<FetchedCatalogResult> {
    let client = build_catalog_http_client()?;
    let mut urls = vec![source.index_url.clone()];
    if let Some(ref fb) = source.fallback_url {
        let trimmed = fb.trim();
        if !trimmed.is_empty() && !urls.iter().any(|u| u == trimmed) {
            urls.push(trimmed.to_string());
        }
    }

    let cached_meta = load_cached_meta(cache_dir, &source.id);
    let cached_bundle_path = cache_dir
        .and_then(|dir| sanitize_segment(&source.id).ok().map(|s| dir.join(format!("{s}.bundle.json"))));

    let mut last_error: Option<CommandError> = None;

    for url in urls {
        let mut req = client.get(&url);
        if let (Some(ref meta), Some(ref bundle_path)) = (&cached_meta, &cached_bundle_path) {
            if bundle_path.is_file() && meta.fetched_url.as_deref() == Some(url.as_str()) {
                if let Some(ref etag) = meta.etag {
                    req = req.header(reqwest::header::IF_NONE_MATCH, etag);
                }
            }
        }

        let resp = match req.send() {
            Ok(r) => r,
            Err(err) => {
                last_error = Some(CommandError::new(
                    "CATALOG_FETCH_FAILED",
                    "Failed to fetch remote plugin catalog index.",
                    format!("{url}: {err}"),
                ));
                continue;
            }
        };

        if resp.status() == StatusCode::NOT_MODIFIED {
            if let Some(ref bundle_path) = cached_bundle_path {
                if let Ok(raw) = fs::read(bundle_path) {
                    match verify_and_parse_bundle(&raw, None, None, highest_seen_serial, now_ms) {
                        Ok(bundle) => {
                            let etag = cached_meta.as_ref().and_then(|m| m.etag.clone());
                            return Ok(FetchedCatalogResult {
                                bundle,
                                raw_bytes: None,
                                etag,
                                fetched_url: url,
                                fetched_at_ms: now_ms,
                            });
                        }
                        Err(err) => {
                            last_error = Some(err);
                            continue;
                        }
                    }
                }
            }
            last_error = Some(CommandError::new(
                "CATALOG_CACHE_MISSING_ON_304",
                "Server returned 304 Not Modified but local cache file is missing.",
                url,
            ));
            continue;
        }

        if !resp.status().is_success() {
            last_error = Some(CommandError::new(
                "CATALOG_HTTP_STATUS",
                "Remote plugin catalog returned an HTTP error status.",
                format!("{url}: HTTP {}", resp.status().as_u16()),
            ));
            continue;
        }

        let etag = resp
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        let header_sig = resp
            .headers()
            .get("X-BoomFlow-Signature")
            .and_then(|v| v.to_str().ok())
            .map(String::from);

        let raw_bytes = match read_bounded_response(resp, MAX_CATALOG_INDEX_BYTES) {
            Ok(b) => b,
            Err(err) => {
                last_error = Some(err);
                continue;
            }
        };

        let sig_opt = if source
            .public_key
            .as_deref()
            .map_or(false, |k| !k.trim().is_empty())
        {
            if header_sig.is_some() {
                header_sig
            } else {
                let sig_url = format!("{url}.minisig");
                client
                    .get(&sig_url)
                    .send()
                    .ok()
                    .filter(|r| r.status().is_success())
                    .and_then(|r| r.text().ok())
            }
        } else {
            None
        };

        match verify_and_parse_bundle(
            &raw_bytes,
            sig_opt.as_deref(),
            source.public_key.as_deref(),
            highest_seen_serial,
            now_ms,
        ) {
            Ok(bundle) => {
                return Ok(FetchedCatalogResult {
                    bundle,
                    raw_bytes: Some(raw_bytes),
                    etag,
                    fetched_url: url,
                    fetched_at_ms: now_ms,
                });
            }
            Err(err) => {
                last_error = Some(err);
                continue;
            }
        }
    }

    Err(last_error.unwrap_or_else(|| {
        CommandError::new(
            "CATALOG_FETCH_FAILED",
            "Failed to fetch plugin catalog from all configured URLs.",
            source.id.clone(),
        )
    }))
}

/// Pure validation & signature verification pipeline for a raw `CatalogBundle` payload:
/// 1. Optional `minisign` cryptographic verification when `public_key` is provided.
/// 2. JSON deserialization & schema version validation.
/// 3. Expiry enforcement (`expires_at_ms == 0 || now_ms <= expires_at_ms`).
/// 4. Anti-rollback enforcement (`bundle.serial >= highest_seen_serial`).
pub fn verify_and_parse_bundle(
    raw_bytes: &[u8],
    signature_str: Option<&str>,
    public_key_str: Option<&str>,
    highest_seen_serial: u64,
    now_ms: u64,
) -> CommandResult<CatalogBundle> {
    if let Some(pk) = public_key_str.map(str::trim).filter(|s| !s.is_empty()) {
        let sig = signature_str
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                CommandError::new(
                    "CATALOG_SIGNATURE_MISSING",
                    "Catalog source requires a minisign signature, but none was found.",
                    "",
                )
            })?;
        verify_minisign_signature(raw_bytes, pk, sig).map_err(|err| {
            CommandError::new(
                "CATALOG_SIGNATURE_INVALID",
                "Catalog bundle failed minisign signature verification.",
                err.to_string(),
            )
        })?;
    }

    let bundle: CatalogBundle = serde_json::from_slice(raw_bytes).map_err(|err| {
        CommandError::new(
            "CATALOG_PARSE_FAILED",
            "Failed to parse catalog index.json.",
            err.to_string(),
        )
    })?;

    if bundle.schema_version == 0 || bundle.schema_version > 1 {
        return Err(CommandError::new(
            "CATALOG_SCHEMA_UNSUPPORTED",
            "Unsupported catalog schemaVersion.",
            format!("schemaVersion={}", bundle.schema_version),
        ));
    }

    if bundle.expires_at_ms != 0 && now_ms > bundle.expires_at_ms {
        return Err(CommandError::new(
            "CATALOG_EXPIRED",
            "Catalog bundle has expired and was rejected.",
            format!("expiresAtMs={} nowMs={}", bundle.expires_at_ms, now_ms),
        ));
    }

    if bundle.serial < highest_seen_serial {
        return Err(CommandError::new(
            "CATALOG_ROLLBACK_REJECTED",
            "Catalog bundle serial is older than the highest previously verified serial.",
            format!(
                "incoming={} highestSeen={}",
                bundle.serial, highest_seen_serial
            ),
        ));
    }

    Ok(bundle)
}

pub fn build_catalog_http_client() -> CommandResult<reqwest::blocking::Client> {
    reqwest::blocking::Client::builder()
        .connect_timeout(CATALOG_CONNECT_TIMEOUT)
        .timeout(CATALOG_READ_TIMEOUT)
        .user_agent(concat!("BoomFlow/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|err| {
            CommandError::new(
                "CATALOG_HTTP_CLIENT_FAILED",
                "Failed to initialize HTTP client for plugin catalog.",
                err.to_string(),
            )
        })
}

fn read_bounded_response(
    resp: reqwest::blocking::Response,
    max_bytes: u64,
) -> CommandResult<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = resp.take(max_bytes.saturating_add(1));
    limited.read_to_end(&mut out).map_err(|err| {
        CommandError::new(
            "CATALOG_READ_BODY_FAILED",
            "Failed to read remote catalog response body.",
            err.to_string(),
        )
    })?;
    if out.len() as u64 > max_bytes {
        return Err(CommandError::new(
            "CATALOG_INDEX_TOO_LARGE",
            "Remote catalog index.json exceeds maximum size limit.",
            format!("limitBytes={max_bytes}"),
        ));
    }
    Ok(out)
}

fn load_cached_meta(cache_dir: Option<&Path>, source_id: &str) -> Option<CachedCatalogMeta> {
    let dir = cache_dir?;
    let safe = sanitize_segment(source_id).ok()?;
    let meta_path = dir.join(format!("{safe}.meta.json"));
    let bytes = fs::read(meta_path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn is_http_url(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

fn is_allowed_http_catalog_url(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("https://")
        || lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://localhost")
}

fn resolve_custom_source_type(index_url: &str, explicit: Option<&str>) -> CommandResult<String> {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return match raw {
            "local_dir" | "custom_https" => Ok(raw.to_string()),
            other => Err(CommandError::new(
                "CATALOG_SOURCE_TYPE_INVALID",
                "Unsupported custom catalog sourceType; expected 'local_dir' or 'custom_https'.",
                other.to_string(),
            )),
        };
    }
    if is_http_url(index_url) {
        Ok("custom_https".to_string())
    } else {
        Ok("local_dir".to_string())
    }
}

fn derive_source_id(name: &str) -> String {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 32 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.len() >= 2
        && !matches!(
            trimmed,
            OFFICIAL_SOURCE_ID | STARTER_LOCAL_SOURCE_ID | "local"
        )
    {
        trimmed.to_string()
    } else {
        let suffix: String = uuid::Uuid::new_v4().simple().to_string().chars().take(8).collect();
        format!("custom-{suffix}")
    }
}

/// Resolves a local directory path, file path, UNC share, or `file://` URL to its `index.json` file.
pub fn resolve_local_index_path(raw: &str) -> CommandResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "CATALOG_LOCAL_PATH_EMPTY",
            "Local catalog path must not be empty.",
            "",
        ));
    }

    let cleaned = if let Some(rest) = trimmed
        .strip_prefix("file:///")
        .or_else(|| trimmed.strip_prefix("FILE:///"))
    {
        rest.replace('/', "\\")
    } else if let Some(rest) = trimmed
        .strip_prefix("file://")
        .or_else(|| trimmed.strip_prefix("FILE://"))
    {
        format!(r"\\{}", rest.replace('/', "\\"))
    } else {
        trimmed.to_string()
    };

    let path = PathBuf::from(&cleaned);
    if path.is_dir() {
        Ok(path.join("index.json"))
    } else if path.extension().is_none() && !path.is_file() {
        // Treat non-existent extensionless path as a directory containing index.json
        Ok(path.join("index.json"))
    } else {
        Ok(path)
    }
}

/// Auto-discovers `<root>/plugins-catalog/index.json` across configured resource roots and
/// local development workspace roots.
pub fn discover_starter_catalog_index(resource_roots: &[PathBuf]) -> Option<PathBuf> {
    for root in resource_roots {
        let candidate = root.join("plugins-catalog").join("index.json");
        if candidate.is_file() && !is_reparse_point(&candidate) {
            return Some(candidate);
        }
    }

    if cfg!(debug_assertions) && resource_roots.is_empty() {
        let repo_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins-catalog")
            .join("index.json");
        if repo_candidate.is_file() && !is_reparse_point(&repo_candidate) {
            return Some(repo_candidate);
        }
    }

    None
}

pub fn current_epoch_ms() -> u64 {
    now_epoch_ms()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_bundle_json(serial: u64, expires_at_ms: u64) -> Vec<u8> {
        let bundle = CatalogBundle {
            schema_version: 1,
            serial,
            issued_at_ms: 1_000,
            expires_at_ms,
            plugins: vec![],
            revocations: vec![],
        };
        serde_json::to_vec(&bundle).unwrap()
    }

    #[test]
    fn enforces_anti_rollback_and_expiry_checks() {
        let raw_s5 = sample_bundle_json(5, 10_000);

        // Valid when serial >= highest_seen and now <= expires_at_ms
        let ok = verify_and_parse_bundle(&raw_s5, None, None, 5, 9_000).unwrap();
        assert_eq!(ok.serial, 5);

        // Rejects rollback serial < highest_seen
        let rollback = verify_and_parse_bundle(&raw_s5, None, None, 6, 9_000).unwrap_err();
        assert_eq!(rollback.code, "CATALOG_ROLLBACK_REJECTED");

        // Rejects expired bundle
        let expired = verify_and_parse_bundle(&raw_s5, None, None, 0, 10_001).unwrap_err();
        assert_eq!(expired.code, "CATALOG_EXPIRED");

        // expires_at_ms == 0 never expires
        let no_exp = sample_bundle_json(7, 0);
        let parsed = verify_and_parse_bundle(&no_exp, None, None, 5, u64::MAX - 1).unwrap();
        assert_eq!(parsed.serial, 7);

        // Missing signature rejected when public_key is set
        let missing_sig = verify_and_parse_bundle(
            &raw_s5,
            None,
            Some("RWTfakePublicKeyForTest"),
            0,
            5_000,
        )
        .unwrap_err();
        assert_eq!(missing_sig.code, "CATALOG_SIGNATURE_MISSING");
    }

    #[test]
    fn custom_source_crud_persists_and_enforces_anti_rollback_across_reloads() {
        let root = std::env::temp_dir().join(format!(
            "bf_catalog_crud_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let runtime_root = root.join("runtime");
        let local_cat_dir = root.join("local-catalog");
        fs::create_dir_all(&local_cat_dir).unwrap();
        fs::write(local_cat_dir.join("index.json"), sample_bundle_json(3, 0)).unwrap();

        let paths = PluginStoragePaths::from_root(runtime_root, "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let mut client = CatalogClient::load_from_paths(&paths, vec![]);
        let added = client
            .add_source(
                Some("local-share".to_string()),
                "Local Catalog Share".to_string(),
                local_cat_dir.to_string_lossy().to_string(),
                None,
                None,
                Some("local_dir".to_string()),
            )
            .unwrap();
        assert_eq!(added.id, "local-share");
        assert_eq!(added.source_type, "local_dir");
        assert!(!added.is_builtin);

        // Built-in sources cannot be removed
        assert_eq!(
            client.remove_source(OFFICIAL_SOURCE_ID).unwrap_err().code,
            "CATALOG_BUILTIN_SOURCE_IMMUTABLE"
        );

        // Refresh local catalog serial=3 succeeds and persists highest_seen_serial=3
        let bundle = client.refresh_source_sync(&added, 5_000).unwrap();
        assert_eq!(bundle.serial, 3);

        // Reload client from disk and downgrade index.json to serial=2 -> MUST reject rollback!
        fs::write(local_cat_dir.join("index.json"), sample_bundle_json(2, 0)).unwrap();
        let mut reloaded = CatalogClient::load_from_paths(&paths, vec![]);
        let sources = reloaded.list_sources();
        assert!(sources.iter().any(|s| s.id == "local-share"));
        let err = reloaded.refresh_source_sync(&added, 6_000).unwrap_err();
        assert_eq!(err.code, "CATALOG_ROLLBACK_REJECTED");

        // Removing custom source succeeds
        assert!(reloaded.remove_source("local-share").unwrap());
        assert!(!reloaded.remove_source("local-share").unwrap());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn toggle_source_enabled_persists_for_builtin_and_custom_sources() {
        let root = std::env::temp_dir().join(format!(
            "bf_catalog_toggle_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let runtime_root = root.join("runtime");
        let resource_root = root.join("resources");
        let starter_dir = resource_root.join("plugins-catalog");
        let custom_dir = root.join("custom-catalog");
        fs::create_dir_all(&starter_dir).unwrap();
        fs::create_dir_all(&custom_dir).unwrap();
        fs::write(starter_dir.join("index.json"), sample_bundle_json(1, 0)).unwrap();
        fs::write(custom_dir.join("index.json"), sample_bundle_json(1, 0)).unwrap();

        let paths = PluginStoragePaths::from_root(runtime_root, "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let mut client = CatalogClient::load_from_paths(&paths, vec![resource_root.clone()]);
        client
            .add_source(
                Some("team-local".to_string()),
                "Team Local".to_string(),
                custom_dir.to_string_lossy().to_string(),
                None,
                None,
                Some("local_dir".to_string()),
            )
            .unwrap();

        // Disable official, starter-local, and custom source
        assert!(!client.set_source_enabled(OFFICIAL_SOURCE_ID, false).unwrap().enabled);
        assert!(
            !client
                .set_source_enabled(STARTER_LOCAL_SOURCE_ID, false)
                .unwrap()
                .enabled
        );
        assert!(!client.set_source_enabled("team-local", false).unwrap().enabled);

        // Reload from disk and verify disabled state persisted
        let mut reloaded = CatalogClient::load_from_paths(&paths, vec![resource_root.clone()]);
        let sources = reloaded.list_sources();
        assert!(!sources.iter().find(|s| s.id == OFFICIAL_SOURCE_ID).unwrap().enabled);
        assert!(
            !sources
                .iter()
                .find(|s| s.id == STARTER_LOCAL_SOURCE_ID)
                .unwrap()
                .enabled
        );
        assert!(!sources.iter().find(|s| s.id == "team-local").unwrap().enabled);

        // Re-enable official and custom source
        assert!(reloaded.set_source_enabled(OFFICIAL_SOURCE_ID, true).unwrap().enabled);
        assert!(reloaded.set_source_enabled("team-local", true).unwrap().enabled);

        // Unknown source returns CATALOG_SOURCE_NOT_FOUND
        assert_eq!(
            reloaded.set_source_enabled("missing-source", false).unwrap_err().code,
            "CATALOG_SOURCE_NOT_FOUND"
        );

        let reloaded2 = CatalogClient::load_from_paths(&paths, vec![resource_root]);
        let sources2 = reloaded2.list_sources();
        assert!(sources2.iter().find(|s| s.id == OFFICIAL_SOURCE_ID).unwrap().enabled);
        assert!(
            !sources2
                .iter()
                .find(|s| s.id == STARTER_LOCAL_SOURCE_ID)
                .unwrap()
                .enabled
        );
        assert!(sources2.iter().find(|s| s.id == "team-local").unwrap().enabled);

        let _ = fs::remove_dir_all(&root);
    }
}
