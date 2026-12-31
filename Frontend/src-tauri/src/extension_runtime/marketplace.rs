//! Unified Marketplace Listing, Refresh, and One-Click Installer (P1).
//!
//! Coordinates `CatalogClient` and `PluginRegistry` to:
//! - List enriched marketplace items (installed/update/compatibility status) from
//!   cached remote bundles and fast offline local catalogs without blocking on network I/O.
//! - Refresh remote/local catalog bundles with ETag caching, fallback URLs, anti-rollback,
//!   expiry checks, optional minisign verification, and automatic revocation enforcement.
//! - Perform one-click verified `.bfpkg` installation (local path or HTTP(S) with fallbacks),
//!   strictly verifying SHA-256 and manifest identity BEFORE unpacking into immutable storage.

use std::{
    cmp::Ordering,
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

use plugin_core::{
    check_capabilities, compute_file_sha256, inspect_bfpkg, LocalizedText, PluginHost,
    SafeUnpackLimits, SurfaceRenderer, PLUGIN_API_VERSION,
};
use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

use super::{
    catalog::{
        build_catalog_http_client, current_epoch_ms, fetch_catalog_source_blocking, is_http_url,
        resolve_local_index_path, CatalogBundle, CatalogPluginEntry, CatalogSourceDto,
    },
    paths::is_reparse_point,
    registry::{InstalledPluginRecord, PluginInstallStatus},
    ExtensionRuntimeState,
};

const MAX_MARKETPLACE_DOWNLOAD_BYTES: u64 = 50 * 1024 * 1024; // 50 MiB (matches SafeUnpackLimits)

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceItemDto {
    #[serde(flatten)]
    pub entry: CatalogPluginEntry,
    pub source_id: String,
    pub source_name: String,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub installed_status: Option<PluginInstallStatus>,
    pub mcp_enabled: bool,
    pub update_available: bool,
    pub compatible: bool,
    pub missing_capabilities: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceListResponse {
    pub items: Vec<MarketplaceItemDto>,
    pub sources: Vec<CatalogSourceDto>,
    pub safe_mode: bool,
    pub last_synced_at_ms: Option<u64>,
    pub warnings: Vec<String>,
}

/// Lists marketplace plugins from cached remote catalogs and live local directory catalogs,
/// enriched with installed/update/compatibility/policy metadata, filtered, and sorted by
/// `qualityScore` descending.
pub fn list_marketplace_items(
    state: &ExtensionRuntimeState,
    query: Option<&str>,
    category: Option<&str>,
    source_id: Option<&str>,
) -> CommandResult<MarketplaceListResponse> {
    let host_caps: HashSet<String> = state.host_capabilities().into_iter().collect();
    let safe_mode = state.is_safe_mode();
    let now_ms = current_epoch_ms();
    let source_filter = source_id.map(str::trim).filter(|s| !s.is_empty());

    let (sources, cache_dir, serial_snapshot, last_synced_at_ms) = {
        let cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        let srcs = cat.list_sources();
        let serials: HashMap<String, u64> = srcs
            .iter()
            .map(|s| (s.id.clone(), cat.highest_seen_serial(&s.id)))
            .collect();
        (
            srcs,
            cat.cache_dir().map(Path::to_path_buf),
            serials,
            cat.latest_synced_at_ms(),
        )
    };

    let mut warnings = Vec::new();
    let mut loaded_bundles: Vec<(CatalogSourceDto, CatalogBundle)> = Vec::new();
    let mut bundles_to_commit = Vec::new();
    let mut pending_revocations = Vec::new();

    for source in &sources {
        if let Some(target) = source_filter {
            if source.id != target {
                continue;
            }
        }
        if !source.enabled {
            continue;
        }

        if source.source_type == "local_dir" || !is_http_url(&source.index_url) {
            let highest = serial_snapshot.get(&source.id).copied().unwrap_or(0);
            match fetch_catalog_source_blocking(
                source,
                cache_dir.as_deref(),
                highest,
                now_ms,
            ) {
                Ok(fetched) => {
                    if !fetched.bundle.revocations.is_empty() {
                        pending_revocations.push((
                            source.id.clone(),
                            fetched.bundle.serial,
                            fetched.bundle.revocations.clone(),
                        ));
                    }
                    loaded_bundles.push((source.clone(), fetched.bundle.clone()));
                    bundles_to_commit.push((source.id.clone(), fetched));
                }
                Err(err) => {
                    warnings.push(format!(
                        "[{}] {} ({}): {}",
                        source.id, err.code, err.message, err.detail
                    ));
                }
            }
        } else {
            let cached = {
                let cat = state.catalog.lock().map_err(|_| {
                    CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
                })?;
                cat.read_cached_bundle(&source.id, now_ms)
            };
            match cached {
                Ok(Some(bundle)) => {
                    loaded_bundles.push((source.clone(), bundle));
                }
                Ok(None) => {}
                Err(err) => {
                    warnings.push(format!(
                        "[{}] Cached catalog unavailable ({}): {}",
                        source.id, err.code, err.detail
                    ));
                }
            }
        }
    }

    if !bundles_to_commit.is_empty() {
        let mut cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        for (sid, fetched) in bundles_to_commit {
            if let Err(err) = cat.commit_fetched_bundle(&sid, &fetched) {
                warnings.push(format!(
                    "[{}] Failed to update catalog metadata ({}): {}",
                    sid, err.code, err.detail
                ));
            }
        }
    }

    if !pending_revocations.is_empty() {
        apply_catalog_revocations(state, pending_revocations, &mut warnings);
    }

    let installed_map: HashMap<String, InstalledPluginRecord> = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.list_plugins()
            .into_iter()
            .map(|p| (p.plugin_id.clone(), p))
            .collect()
    };

    let updated_last_synced = state
        .catalog
        .lock()
        .ok()
        .and_then(|c| c.latest_synced_at_ms())
        .or(last_synced_at_ms);

    let items = build_filtered_items(
        &loaded_bundles,
        &installed_map,
        &host_caps,
        query,
        category,
        source_filter,
    );

    Ok(MarketplaceListResponse {
        items,
        sources,
        safe_mode,
        last_synced_at_ms: updated_last_synced,
        warnings,
    })
}

/// Actively refreshes remote (with fallback URLs + ETag) and local catalog sources, enforces
/// anti-rollback/expiry/signatures, applies revocations into `PluginRegistry`, and returns the
/// refreshed marketplace listing.
pub fn refresh_marketplace(
    state: &ExtensionRuntimeState,
    source_id: Option<&str>,
) -> CommandResult<MarketplaceListResponse> {
    let host_caps: HashSet<String> = state.host_capabilities().into_iter().collect();
    let safe_mode = state.is_safe_mode();
    let now_ms = current_epoch_ms();
    let source_filter = source_id.map(str::trim).filter(|s| !s.is_empty());

    let (sources, cache_dir, serial_snapshot) = {
        let cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        let srcs = cat.list_sources();
        let serials: HashMap<String, u64> = srcs
            .iter()
            .map(|s| (s.id.clone(), cat.highest_seen_serial(&s.id)))
            .collect();
        (srcs, cat.cache_dir().map(Path::to_path_buf), serials)
    };

    if let Some(target) = source_filter {
        if !sources.iter().any(|s| s.id == target) {
            return Err(CommandError::new(
                "CATALOG_SOURCE_NOT_FOUND",
                "Requested catalog source does not exist.",
                target.to_string(),
            ));
        }
    }

    let mut warnings = Vec::new();
    let mut loaded_bundles: Vec<(CatalogSourceDto, CatalogBundle)> = Vec::new();
    let mut bundles_to_commit = Vec::new();
    let mut pending_revocations = Vec::new();

    for source in &sources {
        if let Some(target) = source_filter {
            if source.id != target {
                continue;
            }
        }
        if !source.enabled {
            if source_filter.is_some() {
                warnings.push(format!("[{}] Catalog source is disabled.", source.id));
            }
            continue;
        }

        let highest = serial_snapshot.get(&source.id).copied().unwrap_or(0);
        match fetch_catalog_source_blocking(
            source,
            cache_dir.as_deref(),
            highest,
            now_ms,
        ) {
            Ok(fetched) => {
                if !fetched.bundle.revocations.is_empty() {
                    pending_revocations.push((
                        source.id.clone(),
                        fetched.bundle.serial,
                        fetched.bundle.revocations.clone(),
                    ));
                }
                loaded_bundles.push((source.clone(), fetched.bundle.clone()));
                bundles_to_commit.push((source.id.clone(), fetched));
            }
            Err(err) => {
                warnings.push(format!(
                    "[{}] Refresh failed ({}): {} {}",
                    source.id, err.code, err.message, err.detail
                ));
                // Fall back to still-valid cached bundle on transient network outage
                let fallback_cached = state
                    .catalog
                    .lock()
                    .ok()
                    .and_then(|c| c.read_cached_bundle(&source.id, now_ms).ok().flatten());
                if let Some(bundle) = fallback_cached {
                    loaded_bundles.push((source.clone(), bundle));
                }
            }
        }
    }

    if !bundles_to_commit.is_empty() {
        let mut cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        for (sid, fetched) in bundles_to_commit {
            if let Err(err) = cat.commit_fetched_bundle(&sid, &fetched) {
                warnings.push(format!(
                    "[{}] Failed to commit refreshed catalog ({}): {}",
                    sid, err.code, err.detail
                ));
            }
        }
    }

    if !pending_revocations.is_empty() {
        apply_catalog_revocations(state, pending_revocations, &mut warnings);
    }

    let installed_map: HashMap<String, InstalledPluginRecord> = {
        let reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        reg.list_plugins()
            .into_iter()
            .map(|p| (p.plugin_id.clone(), p))
            .collect()
    };

    let last_synced_at_ms = state
        .catalog
        .lock()
        .ok()
        .and_then(|c| c.latest_synced_at_ms());

    let items = build_filtered_items(
        &loaded_bundles,
        &installed_map,
        &host_caps,
        None,
        None,
        source_filter,
    );

    Ok(MarketplaceListResponse {
        items,
        sources,
        safe_mode,
        last_synced_at_ms,
        warnings,
    })
}

/// Downloads/resolves, SHA-256 verifies, and installs a plugin from a catalog source.
pub fn install_from_marketplace(
    state: &ExtensionRuntimeState,
    source_id: &str,
    plugin_id: &str,
    version: Option<&str>,
    consent_confirmed: bool,
) -> CommandResult<InstalledPluginRecord> {
    let paths = state.storage_paths()?;
    paths.ensure_all_dirs()?;
    let now_ms = current_epoch_ms();

    let (source, cache_dir, highest_serial, maybe_cached) = {
        let cat = state.catalog.lock().map_err(|_| {
            CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
        })?;
        let sources = cat.list_sources();
        let src = sources
            .into_iter()
            .find(|s| s.id == source_id)
            .ok_or_else(|| {
                CommandError::new(
                    "CATALOG_SOURCE_NOT_FOUND",
                    "Catalog source was not found.",
                    source_id.to_string(),
                )
            })?;
        let highest = cat.highest_seen_serial(&src.id);
        let cached = if src.source_type == "local_dir" || !is_http_url(&src.index_url) {
            None
        } else {
            cat.read_cached_bundle(&src.id, now_ms).ok().flatten()
        };
        (src, cat.cache_dir().map(Path::to_path_buf), highest, cached)
    };

    if !source.enabled {
        return Err(CommandError::new(
            "MARKETPLACE_SOURCE_DISABLED",
            "Target catalog source is disabled.",
            source.id.clone(),
        ));
    }

    let bundle = match maybe_cached {
        Some(b) => b,
        None => {
            let fetched = fetch_catalog_source_blocking(
                &source,
                cache_dir.as_deref(),
                highest_serial,
                now_ms,
            )?;
            let bundle_clone = fetched.bundle.clone();
            {
                let mut cat = state.catalog.lock().map_err(|_| {
                    CommandError::new("CATALOG_LOCK_POISONED", "Catalog client lock poisoned.", "")
                })?;
                cat.commit_fetched_bundle(&source.id, &fetched)?;
            }
            if !bundle_clone.revocations.is_empty() {
                let mut ignored_warnings = Vec::new();
                apply_catalog_revocations(
                    state,
                    vec![(
                        source.id.clone(),
                        bundle_clone.serial,
                        bundle_clone.revocations.clone(),
                    )],
                    &mut ignored_warnings,
                );
            }
            bundle_clone
        }
    };

    let target_version = version.map(str::trim).filter(|s| !s.is_empty());
    let entry = select_catalog_entry(&bundle.plugins, plugin_id, target_version).ok_or_else(|| {
        CommandError::new(
            "MARKETPLACE_PLUGIN_NOT_FOUND",
            "Requested plugin or version was not found in the catalog source.",
            format!(
                "source={} pluginId={} version={}",
                source.id,
                plugin_id,
                target_version.unwrap_or("latest")
            ),
        )
    })?;

    let expected_sha256 = entry.download_sha256.trim().to_ascii_lowercase();
    if expected_sha256.len() != 64 || !expected_sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CommandError::new(
            "MARKETPLACE_SHA256_INVALID",
            "Catalog entry has an invalid or missing SHA-256 digest.",
            format!("pluginId={} sha256={}", entry.id, entry.download_sha256),
        ));
    }

    let staged_bfpkg = paths
        .root_dir
        .join(format!(".dl_{}.bfpkg", uuid::Uuid::new_v4().simple()));

    let stage_res = stage_entry_bfpkg(&source, entry, &staged_bfpkg);
    if let Err(err) = stage_res {
        let _ = fs::remove_file(&staged_bfpkg);
        return Err(err);
    }

    let install_res = (|| -> CommandResult<InstalledPluginRecord> {
        // 1. Verify SHA-256 BEFORE unpacking!
        let actual_sha256 = compute_file_sha256(&staged_bfpkg).map_err(|err| {
            CommandError::new(
                "MARKETPLACE_HASH_FAILED",
                "Failed to compute SHA-256 of downloaded .bfpkg package.",
                err.to_string(),
            )
        })?;
        if !actual_sha256.eq_ignore_ascii_case(&expected_sha256) {
            return Err(CommandError::new(
                "MARKETPLACE_SHA256_MISMATCH",
                "Downloaded plugin package SHA-256 does not match the signed catalog digest.",
                format!(
                    "pluginId={} expected={} actual={}",
                    entry.id, expected_sha256, actual_sha256
                ),
            ));
        }

        // 2. Non-destructively verify manifest id/version matches the catalog entry.
        let inspected = inspect_bfpkg(&staged_bfpkg, &SafeUnpackLimits::default()).map_err(|err| {
            CommandError::new(err.code(), err.to_string(), "")
        })?;
        let manifest = inspected.manifest.ok_or_else(|| {
            CommandError::new(
                "PLUGIN_MANIFEST_MISSING",
                "Package is missing a valid boomflow-plugin.json manifest.",
                entry.id.clone(),
            )
        })?;
        if manifest.id != entry.id || manifest.version != entry.version {
            return Err(CommandError::new(
                "MARKETPLACE_MANIFEST_MISMATCH",
                "Package manifest ID or version does not match the catalog entry.",
                format!(
                    "expected={}@{} actual={}@{}",
                    entry.id, entry.version, manifest.id, manifest.version
                ),
            ));
        }

        // 3. Install into immutable versioned storage via PluginRegistry.
        let publisher_id = if entry.publisher_id.trim().is_empty() {
            entry.publisher.as_str()
        } else {
            entry.publisher_id.as_str()
        };

        let mut reg = state.registry.lock().map_err(|_| {
            CommandError::new("PLUGIN_REGISTRY_LOCKED", "Plugin registry lock poisoned.", "")
        })?;
        let record = reg.install_bfpkg(
            &paths,
            &staged_bfpkg,
            &source.id,
            publisher_id,
            entry.trust_tier,
        )?;

        if consent_confirmed && record.status == PluginInstallStatus::PendingConsent {
            return reg.enable_plugin(&paths, &record.plugin_id, true);
        }
        Ok(record)
    })();

    let _ = fs::remove_file(&staged_bfpkg);
    install_res
}

fn resolve_http_relative_download_url(base_index_url: &str, raw_download: &str) -> CommandResult<String> {
    let trimmed = raw_download.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "MARKETPLACE_UNSAFE_DOWNLOAD_PATH",
            "Catalog downloadUrl must not be empty.",
            "",
        ));
    }
    if is_http_url(trimmed) {
        return Ok(trimmed.to_string());
    }
    if trimmed.starts_with("//") {
        return Err(CommandError::new(
            "MARKETPLACE_UNSAFE_DOWNLOAD_PATH",
            "Protocol-relative catalog downloadUrl is not allowed.",
            trimmed.to_string(),
        ));
    }
    if trimmed
        .split(['/', '\\'])
        .any(|seg| seg == "..")
    {
        return Err(CommandError::new(
            "MARKETPLACE_UNSAFE_DOWNLOAD_PATH",
            "Relative catalog downloadUrl must not contain '..' path traversal.",
            trimmed.to_string(),
        ));
    }

    let base_no_query = base_index_url
        .split(['?', '#'])
        .next()
        .unwrap_or(base_index_url);
    let scheme_pos = base_no_query.find("://").ok_or_else(|| {
        CommandError::new(
            "MARKETPLACE_RELATIVE_URL_UNRESOLVABLE",
            "Catalog index URL is missing scheme.",
            base_index_url.to_string(),
        )
    })?;
    let after_scheme = &base_no_query[scheme_pos + 3..];
    let origin_end = after_scheme
        .find('/')
        .map(|i| scheme_pos + 3 + i)
        .unwrap_or(base_no_query.len());
    let origin = &base_no_query[..origin_end];

    if trimmed.starts_with('/') {
        return Ok(format!("{origin}{trimmed}"));
    }

    let cleaned = trimmed.trim_start_matches("./").replace('\\', "/");
    let dir_base = match base_no_query.rfind('/') {
        Some(idx) if idx >= origin_end => &base_no_query[..=idx],
        _ => base_no_query,
    };
    let sep = if dir_base.ends_with('/') { "" } else { "/" };
    Ok(format!("{dir_base}{sep}{cleaned}"))
}

fn expand_download_candidates(source: &CatalogSourceDto, entry: &CatalogPluginEntry) -> CommandResult<Vec<String>> {
    let mut raw_candidates = vec![entry.download_url.clone()];
    for fb in &entry.fallback_urls {
        let trimmed = fb.trim();
        if !trimmed.is_empty() && !raw_candidates.iter().any(|c| c == trimmed) {
            raw_candidates.push(trimmed.to_string());
        }
    }

    if !is_http_url(&source.index_url) {
        return Ok(raw_candidates);
    }

    let mut resolved = Vec::new();
    let mut push_unique = |u: String| {
        if !resolved.iter().any(|existing: &String| existing == &u) {
            resolved.push(u);
        }
    };

    for raw in raw_candidates {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_http_url(trimmed) {
            push_unique(trimmed.to_string());
            continue;
        }
        push_unique(resolve_http_relative_download_url(&source.index_url, trimmed)?);
        if let Some(ref fb_index) = source.fallback_url {
            let fb_trimmed = fb_index.trim();
            if is_http_url(fb_trimmed) {
                if let Ok(fb_resolved) = resolve_http_relative_download_url(fb_trimmed, trimmed) {
                    push_unique(fb_resolved);
                }
            }
        }
    }
    Ok(resolved)
}

fn stage_entry_bfpkg(
    source: &CatalogSourceDto,
    entry: &CatalogPluginEntry,
    dest_path: &Path,
) -> CommandResult<()> {
    let candidates = expand_download_candidates(source, entry)?;

    let local_base_dir = if !is_http_url(&source.index_url) {
        resolve_local_index_path(&source.index_url)
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    } else {
        None
    };

    let mut last_error: Option<CommandError> = None;

    for raw_url in candidates {
        let trimmed = raw_url.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_http_url(trimmed) {
            match download_http_bfpkg(trimmed, dest_path) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    last_error = Some(err);
                    continue;
                }
            }
        } else {
            match copy_local_bfpkg(trimmed, local_base_dir.as_deref(), dest_path) {
                Ok(()) => return Ok(()),
                Err(err) => {
                    last_error = Some(err);
                    continue;
                }
            }
        }
    }

    Err(last_error.unwrap_or_else(|| {
        CommandError::new(
            "MARKETPLACE_DOWNLOAD_FAILED",
            "Failed to acquire .bfpkg from all download URLs.",
            entry.id.clone(),
        )
    }))
}

fn download_http_bfpkg(url: &str, dest_path: &Path) -> CommandResult<()> {
    let client = build_catalog_http_client()?;
    let resp = client.get(url).send().map_err(|err| {
        CommandError::new(
            "MARKETPLACE_DOWNLOAD_FAILED",
            "Failed to download .bfpkg package from remote server.",
            format!("{url}: {err}"),
        )
    })?;
    if !resp.status().is_success() {
        return Err(CommandError::new(
            "MARKETPLACE_DOWNLOAD_HTTP_ERROR",
            "Remote server returned an error while downloading .bfpkg package.",
            format!("{url}: HTTP {}", resp.status().as_u16()),
        ));
    }

    let mut out = File::create(dest_path).map_err(|err| {
        CommandError::new(
            "MARKETPLACE_STAGING_WRITE_FAILED",
            "Failed to create staging .bfpkg file.",
            err.to_string(),
        )
    })?;
    let mut reader = resp.take(MAX_MARKETPLACE_DOWNLOAD_BYTES.saturating_add(1));
    let mut buf = [0u8; 16 * 1024];
    let mut total: u64 = 0;

    loop {
        let n = reader.read(&mut buf).map_err(|err| {
            CommandError::new(
                "MARKETPLACE_DOWNLOAD_READ_FAILED",
                "Interrupted while streaming .bfpkg package.",
                format!("{url}: {err}"),
            )
        })?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_MARKETPLACE_DOWNLOAD_BYTES {
            return Err(CommandError::new(
                "MARKETPLACE_PACKAGE_TOO_LARGE",
                "Downloaded .bfpkg package exceeds maximum allowed size (50 MiB).",
                format!("{url}: bytes>{MAX_MARKETPLACE_DOWNLOAD_BYTES}"),
            ));
        }
        out.write_all(&buf[..n]).map_err(|err| {
            CommandError::new(
                "MARKETPLACE_STAGING_WRITE_FAILED",
                "Failed writing downloaded .bfpkg bytes.",
                err.to_string(),
            )
        })?;
    }
    out.flush().map_err(|err| {
        CommandError::new(
            "MARKETPLACE_STAGING_WRITE_FAILED",
            "Failed flushing downloaded .bfpkg file.",
            err.to_string(),
        )
    })?;
    Ok(())
}

fn copy_local_bfpkg(
    raw_path: &str,
    local_base_dir: Option<&Path>,
    dest_path: &Path,
) -> CommandResult<()> {
    let resolved = resolve_local_download_path(raw_path, local_base_dir)?;
    if !resolved.is_file() {
        return Err(CommandError::new(
            "MARKETPLACE_LOCAL_PACKAGE_NOT_FOUND",
            "Local catalog .bfpkg file does not exist.",
            resolved.display().to_string(),
        ));
    }
    if is_reparse_point(&resolved) {
        return Err(CommandError::new(
            "MARKETPLACE_LOCAL_REPARSE_REJECTED",
            "Local .bfpkg package must not be a symlink or reparse point.",
            resolved.display().to_string(),
        ));
    }
    let meta = fs::metadata(&resolved).map_err(|err| {
        CommandError::new(
            "MARKETPLACE_LOCAL_READ_FAILED",
            "Failed to inspect local .bfpkg file.",
            format!("{}: {}", resolved.display(), err),
        )
    })?;
    if meta.len() > MAX_MARKETPLACE_DOWNLOAD_BYTES {
        return Err(CommandError::new(
            "MARKETPLACE_PACKAGE_TOO_LARGE",
            "Local .bfpkg package exceeds maximum allowed size (50 MiB).",
            format!("bytes={} max={}", meta.len(), MAX_MARKETPLACE_DOWNLOAD_BYTES),
        ));
    }
    fs::copy(&resolved, dest_path).map_err(|err| {
        CommandError::new(
            "MARKETPLACE_STAGING_COPY_FAILED",
            "Failed to copy local .bfpkg file into staging.",
            format!("{}: {}", resolved.display(), err),
        )
    })?;
    Ok(())
}

fn resolve_local_download_path(
    raw_path: &str,
    local_base_dir: Option<&Path>,
) -> CommandResult<PathBuf> {
    let trimmed = raw_path.trim();
    if let Some(rest) = trimmed
        .strip_prefix("file:///")
        .or_else(|| trimmed.strip_prefix("FILE:///"))
    {
        return Ok(PathBuf::from(rest.replace('/', "\\")));
    }
    if let Some(rest) = trimmed
        .strip_prefix("file://")
        .or_else(|| trimmed.strip_prefix("FILE://"))
    {
        return Ok(PathBuf::from(format!(r"\\{}", rest.replace('/', "\\"))));
    }

    let candidate = PathBuf::from(trimmed);
    if candidate.is_absolute() || trimmed.starts_with(r"\\") {
        return Ok(candidate);
    }

    let cleaned = trimmed.trim_start_matches("./").trim_start_matches(".\\");
    if cleaned.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(CommandError::new(
            "MARKETPLACE_UNSAFE_DOWNLOAD_PATH",
            "Relative catalog downloadUrl must not contain '..' path traversal.",
            trimmed.to_string(),
        ));
    }

    let base = local_base_dir.ok_or_else(|| {
        CommandError::new(
            "MARKETPLACE_RELATIVE_URL_UNRESOLVABLE",
            "Cannot resolve relative downloadUrl without a local catalog base directory.",
            trimmed.to_string(),
        )
    })?;
    Ok(base.join(cleaned))
}

fn select_catalog_entry<'a>(
    entries: &'a [CatalogPluginEntry],
    plugin_id: &str,
    version: Option<&str>,
) -> Option<&'a CatalogPluginEntry> {
    if let Some(ver) = version {
        return entries
            .iter()
            .find(|e| e.id == plugin_id && e.version == ver);
    }
    let mut matches: Vec<&CatalogPluginEntry> =
        entries.iter().filter(|e| e.id == plugin_id).collect();
    matches.sort_by(|a, b| compare_semver(&b.version, &a.version));
    matches.into_iter().next()
}

fn apply_catalog_revocations(
    state: &ExtensionRuntimeState,
    batches: Vec<(String, u64, Vec<super::registry::RevocationEntry>)>,
    warnings: &mut Vec<String>,
) {
    let Ok(paths) = state.storage_paths() else {
        return;
    };
    let mut newly_revoked_all = Vec::new();
    {
        let Ok(mut reg) = state.registry.lock() else {
            warnings.push(
                "Failed to lock plugin registry while applying catalog revocations.".to_string(),
            );
            return;
        };
        for (source_id, serial, entries) in batches {
            let effective_serial = serial.max(reg.highest_revocation_serial());
            match reg.apply_revocations(&paths, effective_serial, entries) {
                Ok(revoked) => newly_revoked_all.extend(revoked),
                Err(err) => warnings.push(format!(
                    "[{}] Failed to apply catalog revocations ({}): {}",
                    source_id, err.code, err.detail
                )),
            }
        }
    }
    if !newly_revoked_all.is_empty() {
        if let Ok(mut webui) = state.webui.lock() {
            for pid in &newly_revoked_all {
                webui.revoke_plugin_sessions(pid);
            }
        }
    }
}

fn synthesize_installed_catalog_entry(rec: &InstalledPluginRecord) -> CatalogPluginEntry {
    let manifest = &rec.manifest;
    let is_pure_asset = !manifest.contributes.assets.is_empty()
        && manifest.contributes.commands.is_empty()
        && manifest.contributes.hooks.is_empty();
    let has_webui = manifest
        .contributes
        .surfaces
        .iter()
        .any(|s| s.renderer == SurfaceRenderer::Webui);
    let has_native = manifest
        .contributes
        .commands
        .iter()
        .any(|c| c.runtime.is_native());

    let category = if is_pure_asset {
        "asset"
    } else if has_webui {
        "webui"
    } else if has_native {
        "script"
    } else {
        "managed"
    }
    .to_string();

    let slot = manifest
        .contributes
        .assets
        .first()
        .map(|a| a.slot.as_str().to_string());

    let mut host_set = BTreeSet::new();
    for cmd in &manifest.contributes.commands {
        let host_name = match cmd.host {
            PluginHost::Allegro => "allegro",
            PluginHost::Capture => "capture",
            PluginHost::Standalone => "standalone",
        };
        host_set.insert(host_name.to_string());
    }
    if host_set.is_empty() {
        if manifest.engines.allegro.is_some() {
            host_set.insert("allegro".to_string());
        }
        if manifest.engines.capture.is_some() {
            host_set.insert("capture".to_string());
        }
    }
    let hosts: Vec<String> = host_set.into_iter().collect();

    let mut runtime_set = BTreeSet::new();
    for cmd in &manifest.contributes.commands {
        runtime_set.insert(cmd.runtime.as_str().to_string());
    }
    let runtimes: Vec<String> = runtime_set.into_iter().collect();

    let mut tag_set = BTreeSet::new();
    tag_set.insert(category.clone());
    for h in &hosts {
        tag_set.insert(h.clone());
    }
    for r in &runtimes {
        tag_set.insert(r.clone());
    }
    for surface in &manifest.contributes.surfaces {
        if let Some(ref aliases) = surface.search_aliases {
            for token in aliases.split_whitespace().take(12) {
                let clean = token.trim();
                if !clean.is_empty() {
                    tag_set.insert(clean.to_string());
                }
            }
        }
    }

    CatalogPluginEntry {
        id: rec.plugin_id.clone(),
        publisher: manifest.publisher.clone(),
        publisher_id: rec.publisher_id.clone(),
        version: rec.version.clone(),
        display_name: manifest.display_name.clone(),
        description: manifest.description.clone(),
        category,
        slot,
        hosts,
        runtimes,
        trust_tier: rec.trust_tier,
        risk_level: rec.risk_level,
        is_opaque: rec.is_opaque,
        license: manifest.license.clone().unwrap_or_default(),
        repository: manifest.repository.clone(),
        engines: manifest.engines.clone(),
        requires_capabilities: manifest.requires_capabilities.clone(),
        permissions: manifest.permissions.granted_names().into_iter().collect(),
        download_url: String::new(),
        fallback_urls: Vec::new(),
        download_sha256: rec.package_digest.clone(),
        size_bytes: 0,
        quality_score: 0.0,
        tags: tag_set.into_iter().collect(),
        replaces: Vec::new(),
    }
}

fn build_filtered_items(
    bundles: &[(CatalogSourceDto, CatalogBundle)],
    installed_map: &HashMap<String, InstalledPluginRecord>,
    host_caps: &HashSet<String>,
    query: Option<&str>,
    category: Option<&str>,
    source_filter: Option<&str>,
) -> Vec<MarketplaceItemDto> {
    let q_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let cat_filter = category
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));

    let mut items = Vec::new();
    let mut seen_catalog_plugin_ids: HashSet<String> = HashSet::new();
    for (source, bundle) in bundles {
        for entry in &bundle.plugins {
            seen_catalog_plugin_ids.insert(entry.id.clone());
            if let Some(cat) = cat_filter {
                let matches_cat = entry.category.eq_ignore_ascii_case(cat)
                    || entry
                        .slot
                        .as_deref()
                        .map(|s| s.eq_ignore_ascii_case(cat))
                        .unwrap_or(false);
                if !matches_cat {
                    continue;
                }
            }
            if let Some(ref q) = q_lower {
                if !entry_matches_query(entry, q) {
                    continue;
                }
            }

            let (installed, installed_version, installed_status, mcp_enabled, update_available) =
                match installed_map.get(&entry.id) {
                    Some(rec) => (
                        true,
                        Some(rec.version.clone()),
                        Some(rec.status),
                        rec.mcp_enabled,
                        is_newer_semver(&entry.version, &rec.version),
                    ),
                    None => (false, None, None, false, false),
                };

            let missing_capabilities = check_capabilities(&entry.requires_capabilities, host_caps);
            let compatible =
                missing_capabilities.is_empty() && entry.engines.plugin_api == PLUGIN_API_VERSION;

            items.push(MarketplaceItemDto {
                entry: entry.clone(),
                source_id: source.id.clone(),
                source_name: source.name.clone(),
                installed,
                installed_version,
                installed_status,
                mcp_enabled,
                update_available,
                compatible,
                missing_capabilities,
            });
        }
    }

    // Include locally imported (.bfpkg) or offline installed plugins not present in any loaded catalog.
    for rec in installed_map.values() {
        if seen_catalog_plugin_ids.contains(&rec.plugin_id) {
            continue;
        }
        if let Some(target_source) = source_filter {
            if rec.source_id != target_source {
                continue;
            }
        }

        let entry = synthesize_installed_catalog_entry(rec);
        if let Some(cat) = cat_filter {
            let matches_cat = entry.category.eq_ignore_ascii_case(cat)
                || entry
                    .slot
                    .as_deref()
                    .map(|s| s.eq_ignore_ascii_case(cat))
                    .unwrap_or(false);
            if !matches_cat {
                continue;
            }
        }
        if let Some(ref q) = q_lower {
            if !entry_matches_query(&entry, q) {
                continue;
            }
        }

        let missing_capabilities = check_capabilities(&entry.requires_capabilities, host_caps);
        let compatible =
            missing_capabilities.is_empty() && entry.engines.plugin_api == PLUGIN_API_VERSION;
        let source_name = if rec.source_id == "local" {
            "Local .bfpkg".to_string()
        } else {
            rec.source_id.clone()
        };

        items.push(MarketplaceItemDto {
            entry,
            source_id: rec.source_id.clone(),
            source_name,
            installed: true,
            installed_version: Some(rec.version.clone()),
            installed_status: Some(rec.status),
            mcp_enabled: rec.mcp_enabled,
            update_available: false,
            compatible,
            missing_capabilities,
        });
    }

    items.sort_by(|a, b| {
        b.entry
            .quality_score
            .total_cmp(&a.entry.quality_score)
            .then_with(|| a.entry.id.cmp(&b.entry.id))
            .then_with(|| a.source_id.cmp(&b.source_id))
    });
    items
}

fn entry_matches_query(entry: &CatalogPluginEntry, q_lower: &str) -> bool {
    if entry.id.to_ascii_lowercase().contains(q_lower)
        || entry.publisher.to_ascii_lowercase().contains(q_lower)
        || entry.category.to_ascii_lowercase().contains(q_lower)
        || localized_contains(&entry.display_name, q_lower)
        || localized_contains(&entry.description, q_lower)
    {
        return true;
    }
    if let Some(ref slot) = entry.slot {
        if slot.to_ascii_lowercase().contains(q_lower) {
            return true;
        }
    }
    entry
        .tags
        .iter()
        .chain(entry.hosts.iter())
        .chain(entry.runtimes.iter())
        .chain(entry.replaces.iter())
        .any(|item| item.to_ascii_lowercase().contains(q_lower))
}

fn localized_contains(text: &LocalizedText, q_lower: &str) -> bool {
    match text {
        LocalizedText::Plain(s) => s.to_ascii_lowercase().contains(q_lower),
        LocalizedText::Localized { zh, en, extra } => {
            zh.as_deref()
                .map(|s| s.to_ascii_lowercase().contains(q_lower))
                .unwrap_or(false)
                || en
                    .as_deref()
                    .map(|s| s.to_ascii_lowercase().contains(q_lower))
                    .unwrap_or(false)
                || extra
                    .values()
                    .any(|s| s.to_ascii_lowercase().contains(q_lower))
        }
    }
}

/// SemVer 2.0 comparison (`true` iff `candidate > installed`).
pub fn is_newer_semver(candidate: &str, installed: &str) -> bool {
    compare_semver(candidate, installed) == Ordering::Greater
}

fn compare_semver(a: &str, b: &str) -> Ordering {
    let pa = parse_semver_parts(a);
    let pb = parse_semver_parts(b);
    match (pa, pb) {
        (Some((amaj, amin, apat, apre)), Some((bmaj, bmin, bpat, bpre))) => {
            (amaj, amin, apat)
                .cmp(&(bmaj, bmin, bpat))
                .then_with(|| compare_prerelease(apre, bpre))
        }
        _ => a.cmp(b),
    }
}

fn parse_semver_parts(raw: &str) -> Option<(u64, u64, u64, Option<&str>)> {
    let no_build = raw.trim().split('+').next()?;
    let (core, pre) = match no_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (no_build, None),
    };
    let mut parts = core.split('.');
    let maj = parts.next()?.parse::<u64>().ok()?;
    let min = parts.next()?.parse::<u64>().ok()?;
    let pat = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((maj, min, pat, pre))
}

fn compare_prerelease(a: Option<&str>, b: Option<&str>) -> Ordering {
    match (a, b) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(ap), Some(bp)) => {
            let mut ai = ap.split('.');
            let mut bi = bp.split('.');
            loop {
                match (ai.next(), bi.next()) {
                    (None, None) => return Ordering::Equal,
                    (None, Some(_)) => return Ordering::Less,
                    (Some(_), None) => return Ordering::Greater,
                    (Some(x), Some(y)) => {
                        let ord = match (x.parse::<u64>(), y.parse::<u64>()) {
                            (Ok(xn), Ok(yn)) => xn.cmp(&yn),
                            (Ok(_), Err(_)) => Ordering::Less,
                            (Err(_), Ok(_)) => Ordering::Greater,
                            (Err(_), Err(_)) => x.cmp(y),
                        };
                        if ord != Ordering::Equal {
                            return ord;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extension_runtime::paths::PluginStoragePaths;
    use plugin_core::{
        pack_plugin_dir, scaffold_plugin, EnginesSpec, PluginTemplateKind, RiskLevel, TrustTier,
    };

    fn make_entry(
        id: &str,
        publisher: &str,
        version: &str,
        category: &str,
        slot: Option<&str>,
        download_url: &str,
        sha256: &str,
        size_bytes: u64,
        quality_score: f64,
        requires_capabilities: Vec<String>,
    ) -> CatalogPluginEntry {
        CatalogPluginEntry {
            id: id.to_string(),
            publisher: publisher.to_string(),
            publisher_id: format!("pub-{publisher}"),
            version: version.to_string(),
            display_name: LocalizedText::new(format!("{id} 中文"), format!("{id} EN")),
            description: LocalizedText::new("描述", "Description"),
            category: category.to_string(),
            slot: slot.map(String::from),
            hosts: vec!["allegro".to_string()],
            runtimes: vec!["quickjs".to_string()],
            trust_tier: TrustTier::Verified,
            risk_level: RiskLevel::Low,
            is_opaque: false,
            license: "MIT".to_string(),
            repository: None,
            engines: EnginesSpec {
                boomflow: ">=0.4.0".to_string(),
                plugin_api: PLUGIN_API_VERSION,
                allegro: Some(">=16.6 <=25.1".to_string()),
                capture: None,
            },
            requires_capabilities,
            permissions: vec!["allegro.read".to_string()],
            download_url: download_url.to_string(),
            fallback_urls: vec![],
            download_sha256: sha256.to_string(),
            size_bytes,
            quality_score,
            tags: vec!["pcb".to_string(), "demo".to_string()],
            replaces: vec![],
        }
    }

    #[test]
    fn semver_comparison_handles_numeric_and_prerelease() {
        assert!(is_newer_semver("1.10.0", "1.2.0"));
        assert!(is_newer_semver("1.0.0", "1.0.0-beta.2"));
        assert!(is_newer_semver("1.0.0-beta.10", "1.0.0-beta.2"));
        assert!(!is_newer_semver("1.0.0", "1.0.0"));
        assert!(!is_newer_semver("0.9.9", "1.0.0"));
    }

    #[test]
    fn end_to_end_local_catalog_list_install_enable_and_sha256_mismatch_rejection() {
        let root = std::env::temp_dir().join(format!(
            "bf_marketplace_e2e_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let runtime_root = root.join("runtime");
        let catalog_dir = root.join("plugins-catalog");
        let packages_dir = catalog_dir.join("packages");
        let plugin_src = root.join("src_logic");
        let asset_src = root.join("src_asset");
        fs::create_dir_all(&packages_dir).unwrap();

        // 1. Scaffold and pack a LogicQuickJs plugin + an Asset plugin
        scaffold_plugin(&plugin_src, PluginTemplateKind::LogicQuickJs, "acme", "runner").unwrap();
        let logic_pkg = packages_dir.join("acme.runner-0.1.0.bfpkg");
        let logic_pack = pack_plugin_dir(&plugin_src, &logic_pkg).unwrap();

        scaffold_plugin(&asset_src, PluginTemplateKind::Asset, "acme", "midnight").unwrap();
        let asset_pkg = packages_dir.join("acme.midnight-0.1.0.bfpkg");
        let asset_pack = pack_plugin_dir(&asset_src, &asset_pkg).unwrap();

        // 2. Write local plugins-catalog/index.json (auto-discovered via resource_roots!)
        let bundle = CatalogBundle {
            schema_version: 1,
            serial: 1,
            issued_at_ms: 1_700_000_000_000,
            expires_at_ms: 0,
            plugins: vec![
                make_entry(
                    "acme.runner",
                    "acme",
                    "0.1.0",
                    "allegro",
                    None,
                    "packages/acme.runner-0.1.0.bfpkg",
                    &logic_pack.package_sha256,
                    logic_pack.total_bytes,
                    92.5,
                    vec!["bridge.named_pipe.v2".to_string()],
                ),
                make_entry(
                    "acme.midnight",
                    "acme",
                    "0.1.0",
                    "asset",
                    Some("colorTheme"),
                    "packages/acme.midnight-0.1.0.bfpkg",
                    &asset_pack.package_sha256,
                    asset_pack.total_bytes,
                    88.0,
                    vec!["assets.colorTheme.v1".to_string()],
                ),
                make_entry(
                    "acme.badhash",
                    "acme",
                    "0.1.0",
                    "allegro",
                    None,
                    "packages/acme.runner-0.1.0.bfpkg",
                    &"0".repeat(64),
                    logic_pack.total_bytes,
                    10.0,
                    vec![],
                ),
            ],
            revocations: vec![],
        };
        fs::write(
            catalog_dir.join("index.json"),
            serde_json::to_vec_pretty(&bundle).unwrap(),
        )
        .unwrap();

        let paths = PluginStoragePaths::from_root(runtime_root, "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let state = ExtensionRuntimeState::new();
        state.initialize_for_test(paths, vec![root.clone()]);

        // 3. List marketplace items -> auto-discovered starter-local sorted by qualityScore desc
        let listed = list_marketplace_items(&state, None, None, Some("starter-local")).unwrap();
        assert_eq!(listed.items.len(), 3);
        assert_eq!(listed.items[0].entry.id, "acme.runner");
        assert_eq!(listed.items[1].entry.id, "acme.midnight");
        assert!(listed.items[0].compatible);
        assert!(listed.items[1].compatible);
        assert!(!listed.items[0].installed);

        // Query + category filter
        let filtered = list_marketplace_items(&state, Some("midnight"), Some("colorTheme"), None).unwrap();
        assert_eq!(filtered.items.len(), 1);
        assert_eq!(filtered.items[0].entry.id, "acme.midnight");

        // 4. SHA-256 mismatch MUST be rejected BEFORE unpacking!
        let bad_err = install_from_marketplace(
            &state,
            "starter-local",
            "acme.badhash",
            Some("0.1.0"),
            true,
        )
        .unwrap_err();
        assert_eq!(bad_err.code, "MARKETPLACE_SHA256_MISMATCH");

        // 5. Install logic plugin with consent_confirmed=true -> Installed & Enabled!
        let installed = install_from_marketplace(
            &state,
            "starter-local",
            "acme.runner",
            Some("0.1.0"),
            true,
        )
        .unwrap();
        assert_eq!(installed.plugin_id, "acme.runner");
        assert_eq!(installed.source_id, "starter-local");
        assert_eq!(installed.publisher_id, "pub-acme");
        assert_eq!(installed.trust_tier, TrustTier::Verified);
        assert_eq!(installed.status, PluginInstallStatus::Enabled);

        // 6. Install pure asset plugin -> automatically Enabled and shows up in AssetRegistry!
        let asset_rec = install_from_marketplace(
            &state,
            "starter-local",
            "acme.midnight",
            None,
            false,
        )
        .unwrap();
        assert_eq!(asset_rec.status, PluginInstallStatus::Enabled);

        let plugins = state.registry.lock().unwrap().list_plugins();
        let assets = state
            .assets
            .lock()
            .unwrap()
            .list_registered_assets(&plugins, Some("colorTheme"));
        assert_eq!(assets.len(), 1);
        assert_eq!(assets[0].plugin_id, "acme.midnight");
        assert!(assets[0].valid);
        assert!(assets[0].validation_errors.is_empty());

        // 7. Re-listing marketplace reflects installed status
        let listed_after =
            list_marketplace_items(&state, Some("runner"), None, Some("starter-local")).unwrap();
        assert_eq!(listed_after.items.len(), 1);
        assert!(listed_after.items[0].installed);
        assert_eq!(
            listed_after.items[0].installed_version.as_deref(),
            Some("0.1.0")
        );
        assert_eq!(
            listed_after.items[0].installed_status,
            Some(PluginInstallStatus::Enabled)
        );
        assert!(!listed_after.items[0].update_available);

        // 8. Refresh with a newer serial containing a revocation MUST revoke acme.runner!
        let revoked_bundle = CatalogBundle {
            schema_version: 1,
            serial: 2,
            issued_at_ms: 1_700_000_001_000,
            expires_at_ms: 0,
            plugins: bundle.plugins,
            revocations: vec![crate::extension_runtime::registry::RevocationEntry {
                plugin_id: "acme.runner".to_string(),
                package_digest: None,
                version: Some("0.1.0".to_string()),
                reason: "security advisory test".to_string(),
                serial: 2,
                issued_at_ms: 1_700_000_001_000,
            }],
        };
        fs::write(
            catalog_dir.join("index.json"),
            serde_json::to_vec_pretty(&revoked_bundle).unwrap(),
        )
        .unwrap();

        let refreshed = refresh_marketplace(&state, Some("starter-local")).unwrap();
        assert!(refreshed.warnings.is_empty());
        let runner_item = refreshed
            .items
            .iter()
            .find(|i| i.entry.id == "acme.runner")
            .unwrap();
        assert_eq!(
            runner_item.installed_status,
            Some(PluginInstallStatus::Revoked)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn repo_starter_catalog_loads_installs_and_validates_all_assets_if_present() {
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..");
        let starter_index = repo_root.join("plugins-catalog").join("index.json");
        if !starter_index.is_file() {
            return;
        }

        let runtime_root = std::env::temp_dir().join(format!(
            "bf_starter_catalog_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let paths = PluginStoragePaths::from_root(runtime_root.clone(), "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let state = ExtensionRuntimeState::new();
        state.initialize_for_test(paths, vec![repo_root]);

        let listed = list_marketplace_items(&state, None, None, Some("starter-local")).unwrap();
        assert!(
            listed.warnings.is_empty(),
            "unexpected starter catalog warnings: {:?}",
            listed.warnings
        );
        assert!(
            !listed.items.is_empty(),
            "starter catalog should contain plugins"
        );

        let replaced_lookup = list_marketplace_items(
            &state,
            Some("zanford.capture-quick-drc"),
            None,
            Some("starter-local"),
        )
        .unwrap();
        assert!(
            replaced_lookup
                .items
                .iter()
                .any(|item| item.entry.id == "zanford.schematic-quick-tools"
                    && item
                        .entry
                        .replaces
                        .iter()
                        .any(|old| old == "zanford.capture-quick-drc")),
            "searching legacy replaced plugin ID should resolve its replacement entry"
        );

        for item in &listed.items {
            assert!(
                item.compatible,
                "starter plugin '{}' missing capabilities: {:?}",
                item.entry.id, item.missing_capabilities
            );
            let rec = install_from_marketplace(
                &state,
                "starter-local",
                &item.entry.id,
                Some(&item.entry.version),
                true,
            )
            .unwrap_or_else(|e| panic!("failed to install {}: {:?}", item.entry.id, e));
            assert_eq!(rec.status, PluginInstallStatus::Enabled);
        }

        let plugins = state.registry.lock().unwrap().list_plugins();
        let assets = state
            .assets
            .lock()
            .unwrap()
            .list_registered_assets(&plugins, None);
        let expected_asset_plugins = listed
            .items
            .iter()
            .filter(|item| item.entry.category == "asset")
            .count();
        assert!(
            assets.len() >= expected_asset_plugins,
            "expected at least {} registered starter assets, got {}",
            expected_asset_plugins,
            assets.len()
        );
        for asset in &assets {
            assert!(
                asset.valid,
                "starter asset '{}:{}' (slot={}) failed validation: {:?}",
                asset.plugin_id, asset.asset_id, asset.slot, asset.validation_errors
            );
        }

        let _ = fs::remove_dir_all(&runtime_root);
    }

    #[test]
    fn http_relative_download_url_resolution_handles_root_and_dir_and_fallback() {
        let root_rel = resolve_http_relative_download_url(
            "https://flow.boooom.cn/plugins/index.json",
            "/plugins/packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg",
        )
        .unwrap();
        assert_eq!(
            root_rel,
            "https://flow.boooom.cn/plugins/packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg"
        );

        let dir_rel = resolve_http_relative_download_url(
            "https://cdn.jsdelivr.net/gh/boooomkoko/BoomFlow@main/plugins-catalog/index.json",
            "packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg",
        )
        .unwrap();
        assert_eq!(
            dir_rel,
            "https://cdn.jsdelivr.net/gh/boooomkoko/BoomFlow@main/plugins-catalog/packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg"
        );

        assert!(resolve_http_relative_download_url(
            "https://flow.boooom.cn/plugins/index.json",
            "../secrets.txt"
        )
        .is_err());

        assert!(resolve_http_relative_download_url(
            "https://flow.boooom.cn/plugins/index.json",
            "//evil.example/pkg.bfpkg"
        )
        .is_err());

        let source = CatalogSourceDto {
            id: "official".to_string(),
            name: "Official".to_string(),
            index_url: "https://flow.boooom.cn/plugins/index.json".to_string(),
            fallback_url: Some(
                "https://cdn.jsdelivr.net/gh/boooomkoko/BoomFlow@main/plugins-catalog/index.json"
                    .to_string(),
            ),
            public_key: None,
            enabled: true,
            is_builtin: true,
            source_type: "official".to_string(),
        };
        let entry = CatalogPluginEntry {
            id: "boomflow.demo".to_string(),
            publisher: "boomflow".to_string(),
            publisher_id: "official:boomflow".to_string(),
            version: "1.0.0".to_string(),
            display_name: LocalizedText::Plain("Demo".to_string()),
            description: LocalizedText::Plain("Demo".to_string()),
            category: "asset".to_string(),
            slot: Some("colorTheme".to_string()),
            hosts: vec!["allegro".to_string()],
            runtimes: vec!["none".to_string()],
            trust_tier: plugin_core::TrustTier::Official,
            risk_level: plugin_core::RiskLevel::Low,
            is_opaque: false,
            license: "MIT".to_string(),
            repository: None,
            engines: plugin_core::EnginesSpec {
                boomflow: ">=0.3.28".to_string(),
                plugin_api: PLUGIN_API_VERSION,
                allegro: None,
                capture: None,
            },
            requires_capabilities: vec![],
            permissions: vec![],
            download_url: "packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg".to_string(),
            fallback_urls: vec![],
            download_sha256: "a".repeat(64),
            size_bytes: 100,
            quality_score: 90.0,
            tags: vec![],
            replaces: vec![],
        };
        let expanded = expand_download_candidates(&source, &entry).unwrap();
        assert_eq!(expanded.len(), 2);
        assert_eq!(
            expanded[0],
            "https://flow.boooom.cn/plugins/packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg"
        );
        assert_eq!(
            expanded[1],
            "https://cdn.jsdelivr.net/gh/boooomkoko/BoomFlow@main/plugins-catalog/packages/boomflow.demo/1.0.0/boomflow.demo-1.0.0.bfpkg"
        );
    }

    #[test]
    fn locally_installed_bfpkg_appears_in_marketplace_list_even_without_catalog_entry() {
        let root = std::env::temp_dir().join(format!(
            "bf_marketplace_local_installed_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let runtime_root = root.join("runtime");
        let plugin_src = root.join("src_local");
        let pkg_path = root.join("acme.sideload-0.1.0.bfpkg");
        fs::create_dir_all(&runtime_root).unwrap();

        scaffold_plugin(&plugin_src, PluginTemplateKind::Declarative, "acme", "sideload").unwrap();
        pack_plugin_dir(&plugin_src, &pkg_path).unwrap();

        let paths = PluginStoragePaths::from_root(runtime_root, "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let state = ExtensionRuntimeState::new();
        state.initialize_for_test(paths.clone(), vec![]);

        let installed = state
            .registry
            .lock()
            .unwrap()
            .install_bfpkg(&paths, &pkg_path, "local", "local:sideload", TrustTier::Local)
            .unwrap();
        assert_eq!(installed.plugin_id, "acme.sideload");

        // Sideloaded local .bfpkg plugin MUST appear in the unified listing even though it is not in any catalog.
        let listed = list_marketplace_items(&state, None, None, None).unwrap();
        let sideloaded = listed
            .items
            .iter()
            .find(|i| i.entry.id == "acme.sideload")
            .expect("locally installed .bfpkg must appear in marketplace list");
        assert_eq!(sideloaded.source_id, "local");
        assert!(sideloaded.installed);
        assert_eq!(sideloaded.installed_version.as_deref(), Some("0.1.0"));

        // Filtering explicitly by source="local" returns only the sideloaded plugin.
        let local_only = list_marketplace_items(&state, None, None, Some("local")).unwrap();
        assert_eq!(local_only.items.len(), 1);
        assert_eq!(local_only.items[0].entry.id, "acme.sideload");

        // Query filtering works on synthesized local entries too.
        let queried = list_marketplace_items(&state, Some("sideload"), None, None).unwrap();
        assert_eq!(queried.items.len(), 1);
        let non_matching = list_marketplace_items(&state, Some("nonexistent"), None, None).unwrap();
        assert!(non_matching.items.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn disabled_catalog_source_is_skipped_in_list_and_refresh() {
        let root = std::env::temp_dir().join(format!(
            "bf_marketplace_disabled_source_{}",
            uuid::Uuid::new_v4().simple()
        ));
        let runtime_root = root.join("runtime");
        let resource_root = root.join("resources");
        let catalog_dir = resource_root.join("plugins-catalog");
        let plugin_src = root.join("src_toggle");
        let pkg_path = catalog_dir.join("acme.toggle-1.0.0.bfpkg");
        fs::create_dir_all(&catalog_dir).unwrap();

        scaffold_plugin(&plugin_src, PluginTemplateKind::Declarative, "acme", "toggle").unwrap();
        pack_plugin_dir(&plugin_src, &pkg_path).unwrap();
        let pkg_sha = compute_file_sha256(&pkg_path).unwrap();

        let bundle = CatalogBundle {
            schema_version: 1,
            serial: 1,
            issued_at_ms: 1_000,
            expires_at_ms: 0,
            plugins: vec![CatalogPluginEntry {
                id: "acme.toggle".to_string(),
                publisher: "Acme".to_string(),
                publisher_id: "acme".to_string(),
                version: "1.0.0".to_string(),
                display_name: LocalizedText::Plain("Toggle Test".to_string()),
                description: LocalizedText::Plain("Source toggle test".to_string()),
                category: "managed".to_string(),
                slot: None,
                hosts: vec!["allegro".to_string()],
                runtimes: vec!["quickjs".to_string()],
                trust_tier: TrustTier::Community,
                risk_level: plugin_core::RiskLevel::Low,
                is_opaque: false,
                license: "MIT".to_string(),
                repository: None,
                engines: plugin_core::EnginesSpec {
                    boomflow: ">=0.3.28".to_string(),
                    plugin_api: PLUGIN_API_VERSION,
                    allegro: None,
                    capture: None,
                },
                requires_capabilities: vec![],
                permissions: vec![],
                download_url: "acme.toggle-1.0.0.bfpkg".to_string(),
                fallback_urls: vec![],
                download_sha256: pkg_sha,
                size_bytes: fs::metadata(&pkg_path).unwrap().len(),
                quality_score: 80.0,
                tags: vec![],
                replaces: vec![],
            }],
            revocations: vec![],
        };
        fs::write(
            catalog_dir.join("index.json"),
            serde_json::to_vec_pretty(&bundle).unwrap(),
        )
        .unwrap();

        let paths = PluginStoragePaths::from_root(runtime_root, "custom", true, vec![]);
        paths.ensure_all_dirs().unwrap();

        let state = ExtensionRuntimeState::new();
        state.initialize_for_test(paths, vec![resource_root]);

        // Disable official remote source so refresh stays completely offline & deterministic
        state
            .catalog
            .lock()
            .unwrap()
            .set_source_enabled(super::super::catalog::OFFICIAL_SOURCE_ID, false)
            .unwrap();

        let listed_enabled = list_marketplace_items(&state, None, None, None).unwrap();
        assert!(listed_enabled.items.iter().any(|i| i.entry.id == "acme.toggle"));

        // Disable starter-local -> item disappears and unfiltered refresh emits no disabled warning
        state
            .catalog
            .lock()
            .unwrap()
            .set_source_enabled(super::super::catalog::STARTER_LOCAL_SOURCE_ID, false)
            .unwrap();

        let listed_disabled = list_marketplace_items(&state, None, None, None).unwrap();
        assert!(listed_disabled.items.is_empty());

        let refreshed_disabled = refresh_marketplace(&state, None).unwrap();
        assert!(refreshed_disabled.items.is_empty());
        assert!(refreshed_disabled.warnings.is_empty());

        // Re-enable starter-local -> item returns
        state
            .catalog
            .lock()
            .unwrap()
            .set_source_enabled(super::super::catalog::STARTER_LOCAL_SOURCE_ID, true)
            .unwrap();

        let refreshed_reenabled = refresh_marketplace(&state, None).unwrap();
        assert_eq!(refreshed_reenabled.items.len(), 1);
        assert_eq!(refreshed_reenabled.items[0].entry.id, "acme.toggle");

        let _ = fs::remove_dir_all(&root);
    }
}
