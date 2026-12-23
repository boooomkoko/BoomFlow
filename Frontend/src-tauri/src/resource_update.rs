use std::{
    cmp::Ordering,
    env,
    error::Error as StdError,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{target as updater_target, Update, UpdaterExt};

use crate::{
    error::{CommandError, CommandResult},
    models::ResourceUpdateStatus,
};

const DEFAULT_PRIMARY_OTA_BASE_URL: &str = "https://ota.flow.boooom.cn";
const DEFAULT_GITHUB_REPO: &str = "boooomkoko/BoomFlow";
const DEFAULT_OTA_CHANNEL: &str = "stable";
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const FALLBACK_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const PRIMARY_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const FINAL_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const REASON_ERROR: &str = "error";
const REASON_ANTIVIRUS_BLOCKED: &str = "antivirus-blocked";
const WIN_ERROR_VIRUS_INFECTED: i32 = 225;
const WIN_ERROR_VIRUS_DELETED: i32 = 226;
const EMBEDDED_CURRENT_RELEASE_NOTES: &str =
    include_str!(concat!(env!("OUT_DIR"), "/current_release_notes.txt"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PendingUpdateMeta {
    version: String,
    signature: String,
    sha256: String,
}

#[derive(Clone)]
pub struct ResourceUpdateManager {
    inner: Arc<Mutex<ResourceUpdateRuntime>>,
}

#[derive(Clone)]
struct ResourceUpdateConfig {
    enabled: bool,
    feed_url_templates: Vec<String>,
    feed_url_template: String,
    manifest_url: String,
    github_repo: String,
    app_version: String,
    current_release_notes: Option<String>,
    current_release_url: Option<String>,
    current_release_date: Option<String>,
    auto_check_on_start: bool,
    auto_download: bool,
    auto_apply_on_next_start: bool,
    portable_mode: bool,
    pubkey: String,
}

struct ResourceUpdateRuntime {
    config: ResourceUpdateConfig,
    status: ResourceUpdateStatus,
    active_endpoint_index: usize,
    available_update: Option<Update>,
    downloaded_update: Option<Update>,
    downloaded_file: Option<PathBuf>,
    running_action: Option<&'static str>,
}

#[derive(Clone)]
struct ResourceUpdateFields {
    phase: &'static str,
    message: String,
    reason: String,
    available_version: Option<String>,
    pending_version: Option<String>,
    release_notes: Option<String>,
    release_url: Option<String>,
    release_date: Option<String>,
    download_percent: Option<f64>,
    transferred_bytes: Option<u64>,
    total_bytes: Option<u64>,
    last_checked_at: Option<u64>,
    last_applied_at: Option<u64>,
    last_error: Option<String>,
}

impl ResourceUpdateManager {
    pub fn new(app_version: &str) -> Self {
        let config = ResourceUpdateConfig::new(app_version);
        let status = build_status_snapshot(
            &config,
            ResourceUpdateFields {
                phase: if config.enabled { "idle" } else { "disabled" },
                message: if config.enabled {
                    if config.portable_mode {
                        "Portable mode: checks for updates and guides manual portable download."
                            .to_string()
                    } else {
                        "App updater is ready.".to_string()
                    }
                } else {
                    "App updater is disabled because the updater public key is not configured."
                        .to_string()
                },
                reason: if config.enabled {
                    "ready".to_string()
                } else {
                    "not-configured".to_string()
                },
                available_version: None,
                pending_version: None,
                release_notes: None,
                release_url: None,
                release_date: None,
                download_percent: None,
                transferred_bytes: None,
                total_bytes: None,
                last_checked_at: None,
                last_applied_at: None,
                last_error: None,
            },
        );

        Self {
            inner: Arc::new(Mutex::new(ResourceUpdateRuntime {
                config,
                status,
                active_endpoint_index: 0,
                available_update: None,
                downloaded_update: None,
                downloaded_file: None,
                running_action: None,
            })),
        }
    }

    pub fn initialize(&self, app: &AppHandle) {
        self.emit_status(app);
        let should_auto_check = self
            .inner
            .lock()
            .map(|runtime| runtime.config.enabled && runtime.config.auto_check_on_start)
            .unwrap_or(false);
        if should_auto_check {
            let manager = self.clone();
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = manager.start_background_action(handle, "check").await;
            });
        }
    }

    pub fn get_status(&self, app: AppHandle) -> ResourceUpdateStatus {
        self.emit_status(&app);
        self.snapshot()
    }

    pub async fn check_for_updates(&self, app: AppHandle) -> CommandResult<ResourceUpdateStatus> {
        self.start_background_action(app, "check").await
    }

    pub async fn download_update(&self, app: AppHandle) -> CommandResult<ResourceUpdateStatus> {
        self.start_background_action(app, "download").await
    }

    pub async fn apply_update(&self, app: AppHandle) -> CommandResult<ResourceUpdateStatus> {
        let (update, file_path) = {
            let mut runtime = self.lock_runtime()?;
            if !runtime.config.enabled
                || runtime.config.portable_mode
                || runtime.running_action.is_some()
            {
                return Ok(runtime.status.clone());
            }
            let Some(update) = runtime.downloaded_update.clone() else {
                return Ok(runtime.status.clone());
            };
            let Some(file_path) = runtime.downloaded_file.clone() else {
                return Ok(runtime.status.clone());
            };

            runtime.running_action = Some("apply");
            runtime.status = build_status_snapshot(
                &runtime.config,
                ResourceUpdateFields {
                    phase: "applying",
                    message: "Applying downloaded update and restarting app.".to_string(),
                    reason: "applying".to_string(),
                    available_version: runtime.status.available_version.clone(),
                    pending_version: runtime.status.pending_version.clone(),
                    release_notes: runtime.status.release_notes.clone(),
                    release_url: runtime.status.release_url.clone(),
                    release_date: runtime.status.release_date.clone(),
                    download_percent: runtime.status.download_percent,
                    transferred_bytes: runtime.status.transferred_bytes,
                    total_bytes: runtime.status.total_bytes,
                    last_checked_at: runtime.status.last_checked_at,
                    last_applied_at: Some(now_ms()),
                    last_error: None,
                },
            );
            (update, file_path)
        };

        self.emit_status(&app);

        let bytes = fs::read(&file_path).map_err(|error| {
            cleanup_pending_update_paths(&file_path);
            let antivirus_blocked = is_antivirus_io_error(&error);
            self.finish_with_error_reason(
                &app,
                if antivirus_blocked {
                    "APPLY_UPDATE_ANTIVIRUS_BLOCKED"
                } else {
                    "APPLY_UPDATE_READ_FAILED"
                },
                if antivirus_blocked {
                    REASON_ANTIVIRUS_BLOCKED
                } else {
                    REASON_ERROR
                },
                if antivirus_blocked {
                    "Downloaded update was blocked or quarantined by antivirus software."
                } else {
                    "Failed to read the downloaded update file."
                },
                error.to_string(),
                true,
            )
        })?;

        update.install(&bytes).map_err(|error| {
            cleanup_pending_update_paths(&file_path);
            let antivirus_blocked = is_antivirus_std_error(&error);
            self.finish_with_error_reason(
                &app,
                if antivirus_blocked {
                    "APPLY_UPDATE_ANTIVIRUS_BLOCKED"
                } else {
                    "APPLY_UPDATE_FAILED"
                },
                if antivirus_blocked {
                    REASON_ANTIVIRUS_BLOCKED
                } else {
                    REASON_ERROR
                },
                if antivirus_blocked {
                    "Update installer was blocked or quarantined by antivirus software."
                } else {
                    "Failed to apply the downloaded app update."
                },
                error.to_string(),
                true,
            )
        })?;

        cleanup_pending_update_paths(&file_path);
        app.restart()
    }

    fn snapshot(&self) -> ResourceUpdateStatus {
        self.inner
            .lock()
            .map(|runtime| runtime.status.clone())
            .unwrap_or_else(|_| disabled_status("internal-error", "Failed to read updater state."))
    }

    async fn start_background_action(
        &self,
        app: AppHandle,
        action: &'static str,
    ) -> CommandResult<ResourceUpdateStatus> {
        let status = {
            let mut runtime = self.lock_runtime()?;
            if !runtime.config.enabled
                || runtime.config.portable_mode
                || runtime.running_action.is_some()
            {
                return Ok(runtime.status.clone());
            }

            match action {
                "check" => {
                    runtime.available_update = None;
                    runtime.downloaded_update = None;
                    runtime.downloaded_file = None;
                    runtime.running_action = Some("check");
                    runtime.status = build_status_snapshot(
                        &runtime.config,
                        ResourceUpdateFields {
                            phase: "checking",
                            message: "Checking for app updates.".to_string(),
                            reason: "checking".to_string(),
                            available_version: None,
                            pending_version: None,
                            release_notes: None,
                            release_url: None,
                            release_date: None,
                            download_percent: None,
                            transferred_bytes: None,
                            total_bytes: None,
                            last_checked_at: Some(now_ms()),
                            last_applied_at: runtime.status.last_applied_at,
                            last_error: None,
                        },
                    );
                }
                "download" => {
                    if runtime.config.portable_mode {
                        return Ok(runtime.status.clone());
                    }
                    let Some(update) = runtime.available_update.clone() else {
                        return Ok(runtime.status.clone());
                    };
                    let available_version = update.version.clone();
                    let release_notes = normalize_release_notes(update.body.as_deref());
                    let release_url = Some(resolve_update_release_url(&runtime.config, &update));
                    let release_date = extract_release_date(&update);
                    runtime.running_action = Some("download");
                    runtime.status = build_status_snapshot(
                        &runtime.config,
                        ResourceUpdateFields {
                            phase: "downloading",
                            message: format!("Downloading update {}.", available_version),
                            reason: "downloading".to_string(),
                            available_version: Some(available_version),
                            pending_version: None,
                            release_notes,
                            release_url,
                            release_date,
                            download_percent: Some(0.0),
                            transferred_bytes: Some(0),
                            total_bytes: None,
                            last_checked_at: runtime.status.last_checked_at,
                            last_applied_at: runtime.status.last_applied_at,
                            last_error: None,
                        },
                    );
                }
                _ => return Ok(runtime.status.clone()),
            }

            runtime.status.clone()
        };

        self.emit_status(&app);

        let manager = self.clone();
        match action {
            "check" => {
                tauri::async_runtime::spawn(async move {
                    manager.run_check(app).await;
                });
            }
            "download" => {
                tauri::async_runtime::spawn(async move {
                    manager.run_download(app).await;
                });
            }
            _ => {}
        }

        Ok(status)
    }

    async fn run_check(&self, app: AppHandle) {
        let config = match self.lock_runtime() {
            Ok(runtime) => runtime.config.clone(),
            Err(_) => return,
        };
        if !config.enabled {
            return;
        }

        let mut matched: Option<(usize, String, Update)> = None;
        let mut any_up_to_date: Option<(usize, String)> = None;
        let mut errors: Vec<String> = Vec::new();

        for (index, template) in config.feed_url_templates.iter().enumerate() {
            let timeout = if any_up_to_date.is_some() {
                FALLBACK_PROBE_TIMEOUT
            } else {
                CHECK_TIMEOUT
            };
            match check_single_endpoint(
                &app,
                &config.pubkey,
                template,
                &config.app_version,
                timeout,
            )
            .await
            {
                Ok((endpoint, Some(update))) => {
                    matched = Some((index, endpoint, update));
                    break;
                }
                Ok((endpoint, None)) => {
                    if any_up_to_date.is_none() {
                        any_up_to_date = Some((index, endpoint));
                    }
                }
                Err(detail) => {
                    let rendered = render_endpoint(template, &config.app_version);
                    log::warn!("Updater check failed for {rendered}: {detail}");
                    errors.push(format!("{rendered}: {detail}"));
                }
            }
        }

        let file_path = downloaded_temp_path(&app);
        let meta_path = meta_path_for(&file_path);

        if let Some((index, endpoint, update)) = matched {
            let template = config.feed_url_templates[index].clone();

            if config.portable_mode {
                cleanup_pending_update_paths(&file_path);
                let mut runtime = match self.lock_runtime() {
                    Ok(runtime) => runtime,
                    Err(_) => return,
                };
                runtime.config.feed_url_template = template;
                runtime.config.manifest_url = endpoint;
                runtime.active_endpoint_index = index;
                runtime.available_update = Some(update.clone());
                runtime.downloaded_update = None;
                runtime.downloaded_file = None;
                runtime.running_action = None;
                let release_notes = normalize_release_notes(update.body.as_deref());
                let release_url = Some(resolve_portable_github_release_url(&runtime.config, &update));
                let release_date = extract_release_date(&update);
                runtime.status = build_status_snapshot(
                    &runtime.config,
                    ResourceUpdateFields {
                        phase: "available",
                        message: format!(
                            "Update {} is available. Download the latest portable package from GitHub Releases to upgrade.",
                            update.version
                        ),
                        reason: "portable-manual-update".to_string(),
                        available_version: Some(update.version.clone()),
                        pending_version: None,
                        release_notes,
                        release_url,
                        release_date,
                        download_percent: None,
                        transferred_bytes: None,
                        total_bytes: None,
                        last_checked_at: Some(now_ms()),
                        last_applied_at: runtime.status.last_applied_at,
                        last_error: None,
                    },
                );
                drop(runtime);
                self.emit_status(&app);
                return;
            }

            let cached_size = load_matching_cached_update_size(
                &file_path,
                &meta_path,
                &update.version,
                &update.signature,
            );

            if let Some(cached_size) = cached_size {
                let mut runtime = match self.lock_runtime() {
                    Ok(runtime) => runtime,
                    Err(_) => return,
                };
                runtime.config.feed_url_template = template;
                runtime.config.manifest_url = endpoint;
                runtime.active_endpoint_index = index;
                runtime.available_update = Some(update.clone());
                runtime.downloaded_update = Some(update.clone());
                runtime.downloaded_file = Some(file_path);
                runtime.running_action = None;
                let release_notes = normalize_release_notes(update.body.as_deref());
                let release_url = Some(resolve_update_release_url(&runtime.config, &update));
                let release_date = extract_release_date(&update);
                runtime.status = build_status_snapshot(
                    &runtime.config,
                    ResourceUpdateFields {
                        phase: "downloaded",
                        message: format!("Update {} is ready to apply.", update.version),
                        reason: "downloaded".to_string(),
                        available_version: Some(update.version.clone()),
                        pending_version: Some(update.version.clone()),
                        release_notes,
                        release_url,
                        release_date,
                        download_percent: Some(100.0),
                        transferred_bytes: Some(cached_size),
                        total_bytes: Some(cached_size),
                        last_checked_at: Some(now_ms()),
                        last_applied_at: runtime.status.last_applied_at,
                        last_error: None,
                    },
                );
                drop(runtime);
                self.emit_status(&app);
                return;
            }

            cleanup_pending_update_paths(&file_path);
            let should_auto_download = {
                let mut runtime = match self.lock_runtime() {
                    Ok(runtime) => runtime,
                    Err(_) => return,
                };
                runtime.config.feed_url_template = template;
                runtime.config.manifest_url = endpoint;
                runtime.active_endpoint_index = index;
                runtime.available_update = Some(update.clone());
                runtime.downloaded_update = None;
                runtime.downloaded_file = None;
                runtime.running_action = if runtime.config.auto_download {
                    Some("download")
                } else {
                    None
                };
                let release_notes = normalize_release_notes(update.body.as_deref());
                let release_url = Some(resolve_update_release_url(&runtime.config, &update));
                let release_date = extract_release_date(&update);
                runtime.status = build_status_snapshot(
                    &runtime.config,
                    ResourceUpdateFields {
                        phase: if runtime.config.auto_download {
                            "downloading"
                        } else {
                            "available"
                        },
                        message: if runtime.config.auto_download {
                            format!("Update {} found. Downloading now.", update.version)
                        } else {
                            format!("Update {} is available.", update.version)
                        },
                        reason: "update-available".to_string(),
                        available_version: Some(update.version.clone()),
                        pending_version: None,
                        release_notes,
                        release_url,
                        release_date,
                        download_percent: if runtime.config.auto_download {
                            Some(0.0)
                        } else {
                            None
                        },
                        transferred_bytes: if runtime.config.auto_download {
                            Some(0)
                        } else {
                            None
                        },
                        total_bytes: None,
                        last_checked_at: Some(now_ms()),
                        last_applied_at: runtime.status.last_applied_at,
                        last_error: None,
                    },
                );
                runtime.config.auto_download
            };
            self.emit_status(&app);

            if should_auto_download {
                self.run_download(app).await;
            }
            return;
        }

        if let Some((index, endpoint)) = any_up_to_date {
            let mut fetched_current = None;
            if config.current_release_notes.is_none() {
                for template in &config.feed_url_templates {
                    let candidate_endpoint = render_endpoint(template, &config.app_version);
                    if let Some(info) = fetch_manifest_current_release_info(
                        &candidate_endpoint,
                        &config.github_repo,
                        &config.app_version,
                    )
                    .await
                    {
                        fetched_current = Some(info);
                        break;
                    }
                }
            }

            cleanup_pending_update_paths(&file_path);
            let template = config.feed_url_templates[index].clone();
            let mut runtime = match self.lock_runtime() {
                Ok(runtime) => runtime,
                Err(_) => return,
            };
            runtime.config.feed_url_template = template;
            runtime.config.manifest_url = endpoint;
            runtime.active_endpoint_index = index;
            if let Some((notes, date, url)) = fetched_current {
                if runtime.config.current_release_notes.is_none() {
                    runtime.config.current_release_notes = notes;
                }
                if runtime.config.current_release_date.is_none() {
                    runtime.config.current_release_date = date;
                }
                if let Some(resolved_url) = url {
                    runtime.config.current_release_url = Some(resolved_url);
                }
            }
            runtime.available_update = None;
            runtime.downloaded_update = None;
            runtime.downloaded_file = None;
            runtime.running_action = None;
            runtime.status = build_status_snapshot(
                &runtime.config,
                ResourceUpdateFields {
                    phase: "not-available",
                    message: "App is already up to date.".to_string(),
                    reason: "not-available".to_string(),
                    available_version: None,
                    pending_version: None,
                    release_notes: None,
                    release_url: None,
                    release_date: None,
                    download_percent: None,
                    transferred_bytes: None,
                    total_bytes: None,
                    last_checked_at: Some(now_ms()),
                    last_applied_at: runtime.status.last_applied_at,
                    last_error: None,
                },
            );
            drop(runtime);
            self.emit_status(&app);
            return;
        }

        let _ = self.finish_with_error(
            &app,
            "CHECK_UPDATE_FAILED",
            "Failed to check for app updates.",
            errors.join(" | "),
            false,
        );
    }

    async fn run_download(&self, app: AppHandle) {
        let (config, initial_update, start_index) = {
            let runtime = match self.lock_runtime() {
                Ok(runtime) => runtime,
                Err(_) => return,
            };
            let Some(update) = runtime.available_update.clone() else {
                drop(runtime);
                if let Ok(mut runtime) = self.lock_runtime() {
                    runtime.running_action = None;
                }
                return;
            };
            let bounded_index = runtime
                .active_endpoint_index
                .min(runtime.config.feed_url_templates.len().saturating_sub(1));
            (runtime.config.clone(), update, bounded_index)
        };

        let file_path = downloaded_temp_path(&app);
        let meta_path = meta_path_for(&file_path);
        let target_version = initial_update.version.clone();
        let total_candidates = config.feed_url_templates.len().saturating_sub(start_index);
        let mut errors: Vec<String> = Vec::new();

        for (attempt_offset, index) in (start_index..config.feed_url_templates.len()).enumerate() {
            let is_last = attempt_offset + 1 >= total_candidates;
            let template = config.feed_url_templates[index].clone();
            let (endpoint, mut candidate_update) = if attempt_offset == 0 {
                (
                    render_endpoint(&template, &config.app_version),
                    initial_update.clone(),
                )
            } else {
                match check_single_endpoint(
                    &app,
                    &config.pubkey,
                    &template,
                    &config.app_version,
                    CHECK_TIMEOUT,
                )
                .await
                {
                    Ok((endpoint, Some(update)))
                        if compare_version_core(&update.version, &target_version)
                            != Ordering::Less =>
                    {
                        self.reset_download_progress(&app, &template, &endpoint, &update);
                        (endpoint, update)
                    }
                    Ok((endpoint, Some(update))) => {
                        let detail = format!(
                            "fallback version {} is older than expected {}",
                            update.version, target_version
                        );
                        log::warn!("Skipping updater fallback {endpoint}: {detail}");
                        errors.push(format!("{endpoint}: {detail}"));
                        continue;
                    }
                    Ok((endpoint, None)) => {
                        let detail = "fallback endpoint reported no newer release".to_string();
                        log::warn!("Skipping updater fallback {endpoint}: {detail}");
                        errors.push(format!("{endpoint}: {detail}"));
                        continue;
                    }
                    Err(detail) => {
                        let rendered = render_endpoint(&template, &config.app_version);
                        log::warn!("Updater fallback check failed for {rendered}: {detail}");
                        errors.push(format!("{rendered}: {detail}"));
                        continue;
                    }
                }
            };

            candidate_update.timeout = Some(if is_last {
                FINAL_DOWNLOAD_TIMEOUT
            } else {
                PRIMARY_DOWNLOAD_TIMEOUT
            });

            let progress_manager = self.clone();
            let progress_app = app.clone();
            match candidate_update
                .download(
                    move |chunk_length, content_length| {
                        progress_manager.update_download_progress(
                            &progress_app,
                            chunk_length,
                            content_length,
                        );
                    },
                    || {},
                )
                .await
            {
                Ok(bytes) => {
                    if let Err(error) = save_pending_update_files(
                        &file_path,
                        &meta_path,
                        &candidate_update.version,
                        &candidate_update.signature,
                        &bytes,
                    ) {
                        let antivirus_blocked = is_antivirus_io_error(&error);
                        let _ = self.finish_with_error_reason(
                            &app,
                            if antivirus_blocked {
                                "DOWNLOAD_UPDATE_ANTIVIRUS_BLOCKED"
                            } else {
                                "DOWNLOAD_UPDATE_WRITE_FAILED"
                            },
                            if antivirus_blocked {
                                REASON_ANTIVIRUS_BLOCKED
                            } else {
                                REASON_ERROR
                            },
                            if antivirus_blocked {
                                "Downloaded update was blocked or quarantined by antivirus software."
                            } else {
                                "Failed to write downloaded update to disk."
                            },
                            error.to_string(),
                            true,
                        );
                        return;
                    }
                    let mut runtime = match self.lock_runtime() {
                        Ok(runtime) => runtime,
                        Err(_) => return,
                    };
                    let total_size = bytes.len() as u64;
                    runtime.config.feed_url_template = template;
                    runtime.config.manifest_url = endpoint;
                    runtime.active_endpoint_index = index;
                    runtime.downloaded_update = Some(candidate_update.clone());
                    runtime.downloaded_file = Some(file_path);
                    runtime.available_update = Some(candidate_update.clone());
                    runtime.running_action = None;
                    let release_notes = normalize_release_notes(candidate_update.body.as_deref());
                    let release_url = Some(resolve_update_release_url(
                        &runtime.config,
                        &candidate_update,
                    ));
                    let release_date = extract_release_date(&candidate_update);
                    runtime.status = build_status_snapshot(
                        &runtime.config,
                        ResourceUpdateFields {
                            phase: "downloaded",
                            message: format!(
                                "Update {} is ready to apply.",
                                candidate_update.version
                            ),
                            reason: "downloaded".to_string(),
                            available_version: Some(candidate_update.version.clone()),
                            pending_version: Some(candidate_update.version.clone()),
                            release_notes,
                            release_url,
                            release_date,
                            download_percent: Some(100.0),
                            transferred_bytes: Some(total_size),
                            total_bytes: Some(total_size),
                            last_checked_at: runtime.status.last_checked_at,
                            last_applied_at: runtime.status.last_applied_at,
                            last_error: None,
                        },
                    );
                    drop(runtime);
                    self.emit_status(&app);
                    return;
                }
                Err(error) => {
                    log::warn!(
                        "Updater download failed from {}: {}",
                        candidate_update.download_url,
                        error
                    );
                    errors.push(format!("{}: {error}", candidate_update.download_url));
                }
            }
        }

        let joined_errors = errors.join(" | ");
        let antivirus_blocked = is_antivirus_error_text(&joined_errors);
        let _ = self.finish_with_error_reason(
            &app,
            if antivirus_blocked {
                "DOWNLOAD_UPDATE_ANTIVIRUS_BLOCKED"
            } else {
                "DOWNLOAD_UPDATE_FAILED"
            },
            if antivirus_blocked {
                REASON_ANTIVIRUS_BLOCKED
            } else {
                REASON_ERROR
            },
            if antivirus_blocked {
                "Downloaded update was blocked or quarantined by antivirus software."
            } else {
                "Failed to download the app update."
            },
            joined_errors,
            true,
        );
    }

    fn reset_download_progress(
        &self,
        app: &AppHandle,
        template: &str,
        endpoint: &str,
        update: &Update,
    ) {
        let mut runtime = match self.lock_runtime() {
            Ok(runtime) => runtime,
            Err(_) => return,
        };
        runtime.config.feed_url_template = template.to_string();
        runtime.config.manifest_url = endpoint.to_string();
        let release_notes = normalize_release_notes(update.body.as_deref());
        let release_url = Some(resolve_update_release_url(&runtime.config, update));
        let release_date = extract_release_date(update);
        runtime.status = build_status_snapshot(
            &runtime.config,
            ResourceUpdateFields {
                phase: "downloading",
                message: format!(
                    "Primary update server unavailable. Downloading {} from backup source.",
                    update.version
                ),
                reason: "downloading".to_string(),
                available_version: Some(update.version.clone()),
                pending_version: None,
                release_notes,
                release_url,
                release_date,
                download_percent: Some(0.0),
                transferred_bytes: Some(0),
                total_bytes: None,
                last_checked_at: runtime.status.last_checked_at,
                last_applied_at: runtime.status.last_applied_at,
                last_error: None,
            },
        );
        drop(runtime);
        self.emit_status(app);
    }

    fn update_download_progress(
        &self,
        app: &AppHandle,
        chunk_length: usize,
        content_length: Option<u64>,
    ) {
        let mut runtime = match self.lock_runtime() {
            Ok(runtime) => runtime,
            Err(_) => return,
        };
        let transferred = runtime
            .status
            .transferred_bytes
            .unwrap_or_default()
            .saturating_add(chunk_length as u64);
        let total = content_length.or(runtime.status.total_bytes);
        let percent = total
            .and_then(|value| {
                if value == 0 {
                    None
                } else {
                    Some((transferred as f64 / value as f64) * 100.0)
                }
            })
            .unwrap_or(0.0)
            .min(100.0);

        runtime.status = build_status_snapshot(
            &runtime.config,
            ResourceUpdateFields {
                phase: "downloading",
                message: "Downloading app update.".to_string(),
                reason: "downloading".to_string(),
                available_version: runtime.status.available_version.clone(),
                pending_version: None,
                release_notes: runtime.status.release_notes.clone(),
                release_url: runtime.status.release_url.clone(),
                release_date: runtime.status.release_date.clone(),
                download_percent: Some(percent),
                transferred_bytes: Some(transferred),
                total_bytes: total,
                last_checked_at: runtime.status.last_checked_at,
                last_applied_at: runtime.status.last_applied_at,
                last_error: None,
            },
        );
        drop(runtime);
        self.emit_status(app);
    }

    fn finish_with_error(
        &self,
        app: &AppHandle,
        code: &str,
        message: &str,
        detail: String,
        clear_cached_file: bool,
    ) -> CommandError {
        self.finish_with_error_reason(app, code, REASON_ERROR, message, detail, clear_cached_file)
    }

    fn finish_with_error_reason(
        &self,
        app: &AppHandle,
        code: &str,
        reason: &str,
        message: &str,
        detail: String,
        clear_cached_file: bool,
    ) -> CommandError {
        if let Ok(mut runtime) = self.lock_runtime() {
            if clear_cached_file {
                cleanup_downloaded_file(&runtime.downloaded_file);
                runtime.downloaded_update = None;
                runtime.downloaded_file = None;
            }
            runtime.running_action = None;
            runtime.status = build_status_snapshot(
                &runtime.config,
                ResourceUpdateFields {
                    phase: "error",
                    message: message.to_string(),
                    reason: reason.to_string(),
                    available_version: runtime.status.available_version.clone(),
                    pending_version: None,
                    release_notes: runtime.status.release_notes.clone(),
                    release_url: runtime.status.release_url.clone(),
                    release_date: runtime.status.release_date.clone(),
                    download_percent: None,
                    transferred_bytes: None,
                    total_bytes: None,
                    last_checked_at: runtime.status.last_checked_at.or(Some(now_ms())),
                    last_applied_at: runtime.status.last_applied_at,
                    last_error: Some(detail.clone()),
                },
            );
        }
        self.emit_status(app);
        CommandError::new(code, message, detail)
    }

    fn emit_status(&self, app: &AppHandle) {
        let _ = app.emit("resource-update:status", self.snapshot());
    }

    fn lock_runtime(&self) -> CommandResult<MutexGuard<'_, ResourceUpdateRuntime>> {
        self.inner.lock().map_err(|error| {
            CommandError::new(
                "RESOURCE_UPDATE_LOCK_FAILED",
                "Failed to lock the updater state.",
                error.to_string(),
            )
        })
    }
}

impl ResourceUpdateConfig {
    fn new(app_version: &str) -> Self {
        let portable_mode = crate::portable::is_portable_mode();
        let pubkey = resolve_updater_pubkey();
        let feed_url_templates = resolve_updater_feed_url_templates();
        let feed_url_template = feed_url_templates.first().cloned().unwrap_or_default();
        let manifest_url = if feed_url_template.is_empty() {
            String::new()
        } else {
            render_endpoint(&feed_url_template, app_version)
        };
        let github_repo = feed_url_templates
            .iter()
            .find_map(|template| {
                extract_github_repo_from_url(&render_endpoint(template, app_version))
            })
            .unwrap_or_else(resolve_github_repo);
        let current_release_notes = normalize_release_notes(Some(EMBEDDED_CURRENT_RELEASE_NOTES));
        let current_release_url = Some(build_github_release_url(
            &github_repo,
            current_release_notes.as_ref().map(|_| app_version),
        ));
        Self {
            enabled: !pubkey.is_empty() && !feed_url_templates.is_empty(),
            feed_url_templates,
            feed_url_template,
            manifest_url,
            github_repo,
            app_version: app_version.to_string(),
            current_release_notes,
            current_release_url,
            current_release_date: None,
            auto_check_on_start: true,
            auto_download: !portable_mode,
            auto_apply_on_next_start: false,
            portable_mode,
            pubkey,
        }
    }
}

fn build_status_snapshot(
    config: &ResourceUpdateConfig,
    fields: ResourceUpdateFields,
) -> ResourceUpdateStatus {
    let can_check =
        config.enabled && !matches!(fields.phase, "checking" | "downloading" | "applying");
    let can_download = config.enabled
        && !config.portable_mode
        && fields.available_version.is_some()
        && fields.pending_version.is_none()
        && matches!(fields.phase, "available" | "error");
    let can_apply = config.enabled
        && !config.portable_mode
        && fields.pending_version.is_some()
        && matches!(fields.phase, "downloaded");
    let release_url = fields.release_url.or_else(|| {
        let target_version = fields
            .pending_version
            .as_deref()
            .or(fields.available_version.as_deref());
        Some(build_github_release_url(&config.github_repo, target_version))
    });
    let current_release_url = config.current_release_url.clone().or_else(|| {
        Some(build_github_release_url(
            &config.github_repo,
            config
                .current_release_notes
                .as_ref()
                .map(|_| config.app_version.as_str()),
        ))
    });

    ResourceUpdateStatus {
        enabled: config.enabled,
        phase: fields.phase.to_string(),
        message: fields.message,
        reason: fields.reason,
        feed_url: Some(config.feed_url_template.clone()),
        current_version: Some(config.app_version.clone()),
        app_version: Some(config.app_version.clone()),
        active_version: Some(config.app_version.clone()),
        available_version: fields.available_version,
        pending_version: fields.pending_version,
        release_notes: fields.release_notes,
        release_url,
        release_date: fields.release_date,
        current_release_notes: config.current_release_notes.clone(),
        current_release_url,
        current_release_date: config.current_release_date.clone(),
        manifest_url: Some(config.manifest_url.clone()),
        download_percent: fields.download_percent,
        transferred_bytes: fields.transferred_bytes,
        total_bytes: fields.total_bytes,
        last_checked_at: fields.last_checked_at,
        last_applied_at: fields.last_applied_at,
        last_error: fields.last_error,
        auto_check_on_start: Some(config.auto_check_on_start),
        auto_download: Some(config.auto_download),
        auto_apply_on_next_start: Some(config.auto_apply_on_next_start),
        dev_mode: Some(cfg!(debug_assertions)),
        portable_mode: Some(config.portable_mode),
        using_packaged_resources: Some(false),
        can_check,
        can_download,
        can_apply,
    }
}

fn disabled_status(reason: &str, message: &str) -> ResourceUpdateStatus {
    let portable_mode = crate::portable::is_portable_mode();
    let feed_url_templates = resolve_updater_feed_url_templates();
    let feed_url_template = feed_url_templates.first().cloned().unwrap_or_default();
    let app_version = env!("CARGO_PKG_VERSION");
    let manifest_url = if feed_url_template.is_empty() {
        String::new()
    } else {
        render_endpoint(&feed_url_template, app_version)
    };
    let github_repo = feed_url_templates
        .iter()
        .find_map(|template| extract_github_repo_from_url(&render_endpoint(template, app_version)))
        .unwrap_or_else(resolve_github_repo);
    let current_release_notes = normalize_release_notes(Some(EMBEDDED_CURRENT_RELEASE_NOTES));
    let current_release_url = Some(build_github_release_url(
        &github_repo,
        current_release_notes.as_ref().map(|_| app_version),
    ));
    let config = ResourceUpdateConfig {
        enabled: false,
        feed_url_templates,
        feed_url_template,
        manifest_url,
        github_repo,
        app_version: app_version.to_string(),
        current_release_notes,
        current_release_url,
        current_release_date: None,
        auto_check_on_start: true,
        auto_download: !portable_mode,
        auto_apply_on_next_start: false,
        portable_mode,
        pubkey: String::new(),
    };

    build_status_snapshot(
        &config,
        ResourceUpdateFields {
            phase: "disabled",
            message: message.to_string(),
            reason: reason.to_string(),
            available_version: None,
            pending_version: None,
            release_notes: None,
            release_url: None,
            release_date: None,
            download_percent: None,
            transferred_bytes: None,
            total_bytes: None,
            last_checked_at: None,
            last_applied_at: None,
            last_error: None,
        },
    )
}

fn non_empty_string(value: Option<String>) -> Option<String> {
    value
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
}

fn non_empty_str(value: Option<&str>) -> Option<String> {
    value
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
}

fn resolve_updater_pubkey() -> String {
    non_empty_string(env::var("BOOMFLOW_TAURI_UPDATER_PUBKEY").ok())
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_TAURI_UPDATER_PUBKEY")))
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_TAURI_UPDATER_PUBKEY_DEFAULT")))
        .unwrap_or_default()
}

fn is_disabled_override(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "none" | "off" | "false" | "disabled"
    )
}

fn push_unique_endpoint(endpoints: &mut Vec<String>, candidate: &str) {
    let normalized = candidate.trim().trim_end_matches('/');
    if normalized.is_empty() {
        return;
    }
    if !endpoints.iter().any(|existing| existing == normalized) {
        endpoints.push(normalized.to_string());
    }
}

fn build_updater_feed_url_templates(
    explicit_feed: Option<&str>,
    explicit_base: Option<&str>,
    explicit_fallback: Option<&str>,
    github_repo: &str,
    channel: &str,
) -> Vec<String> {
    let repo = github_repo.trim().trim_matches('/');
    let repo = if repo.is_empty() {
        DEFAULT_GITHUB_REPO
    } else {
        repo
    };
    let channel = channel.trim().trim_matches('/');
    let channel = if channel.is_empty() {
        DEFAULT_OTA_CHANNEL
    } else {
        channel
    };
    let mut endpoints = Vec::new();

    if let Some(raw_feed) = explicit_feed.and_then(|value| non_empty_str(Some(value))) {
        if !is_disabled_override(&raw_feed) {
            for item in raw_feed.split(',') {
                if !is_disabled_override(item) {
                    push_unique_endpoint(&mut endpoints, item);
                }
            }
        }
        if let Some(fallback) = explicit_fallback.and_then(|value| non_empty_str(Some(value))) {
            if !is_disabled_override(&fallback) {
                for item in fallback.split(',') {
                    if !is_disabled_override(item) {
                        push_unique_endpoint(&mut endpoints, item);
                    }
                }
            }
        }
        return endpoints;
    }

    // Primary self-hosted OTA backend (defaults to https://ota.flow.boooom.cn for upstream repo).
    if let Some(base) = explicit_base.and_then(|value| non_empty_str(Some(value))) {
        if !is_disabled_override(&base) {
            let trimmed_base = base.trim_end_matches('/');
            push_unique_endpoint(
                &mut endpoints,
                &format!(
                    "{trimmed_base}/ota/{channel}/{{{{target}}}}/{{{{arch}}}}/{{{{current_version}}}}"
                ),
            );
        }
    } else if repo.eq_ignore_ascii_case(DEFAULT_GITHUB_REPO) {
        push_unique_endpoint(
            &mut endpoints,
            &format!(
                "{DEFAULT_PRIMARY_OTA_BASE_URL}/ota/{channel}/{{{{target}}}}/{{{{arch}}}}/{{{{current_version}}}}"
            ),
        );
    }

    // Fallback feed (defaults to GitHub Releases static latest.json manifest).
    if let Some(fallback) = explicit_fallback.and_then(|value| non_empty_str(Some(value))) {
        if !is_disabled_override(&fallback) {
            for item in fallback.split(',') {
                if !is_disabled_override(item) {
                    push_unique_endpoint(&mut endpoints, item);
                }
            }
        }
    } else {
        push_unique_endpoint(
            &mut endpoints,
            &format!("https://github.com/{repo}/releases/latest/download/latest.json"),
        );
    }

    endpoints
}

fn resolve_updater_feed_url_templates() -> Vec<String> {
    let explicit_feed = non_empty_string(env::var("BOOMFLOW_RESOURCE_OTA_FEED_URL").ok())
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_RESOURCE_OTA_FEED_URL")));
    let explicit_base = non_empty_string(env::var("BOOMFLOW_RESOURCE_OTA_BASE_URL").ok())
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_RESOURCE_OTA_BASE_URL")));
    let explicit_fallback =
        non_empty_string(env::var("BOOMFLOW_RESOURCE_OTA_FALLBACK_FEED_URL").ok())
            .or_else(|| non_empty_str(option_env!("BOOMFLOW_RESOURCE_OTA_FALLBACK_FEED_URL")));
    let repo = resolve_github_repo();
    let channel = resolve_updater_channel();

    build_updater_feed_url_templates(
        explicit_feed.as_deref(),
        explicit_base.as_deref(),
        explicit_fallback.as_deref(),
        &repo,
        &channel,
    )
}

async fn check_single_endpoint(
    app: &AppHandle,
    pubkey: &str,
    template: &str,
    app_version: &str,
    timeout: Duration,
) -> Result<(String, Option<Update>), String> {
    let endpoint = render_endpoint(template, app_version);
    let endpoint_url = Url::parse(&endpoint).map_err(|error| error.to_string())?;
    let updater = app
        .updater_builder()
        .pubkey(pubkey.to_string())
        .timeout(timeout)
        .endpoints(vec![endpoint_url])
        .map_err(|error| error.to_string())?
        .build()
        .map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    Ok((endpoint, update))
}

fn compare_version_core(left: &str, right: &str) -> Ordering {
    let split = |raw: &str| {
        let normalized = normalize_version_core(raw);
        let without_build = normalized.split('+').next().unwrap_or_default();
        let mut parts = without_build.splitn(2, '-');
        let nums: Vec<u64> = parts
            .next()
            .unwrap_or_default()
            .split('.')
            .map(|seg| seg.parse::<u64>().unwrap_or(0))
            .collect();
        let prerelease = parts.next().map(str::to_string);
        (nums, prerelease)
    };

    let (left_nums, left_pre) = split(left);
    let (right_nums, right_pre) = split(right);
    let max_len = left_nums.len().max(right_nums.len());
    for index in 0..max_len {
        let l = *left_nums.get(index).unwrap_or(&0);
        let r = *right_nums.get(index).unwrap_or(&0);
        match l.cmp(&r) {
            Ordering::Equal => {}
            other => return other,
        }
    }

    match (left_pre, right_pre) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(l), Some(r)) => l.cmp(&r),
    }
}

fn resolve_github_repo() -> String {
    non_empty_string(env::var("BOOMFLOW_GITHUB_REPO").ok())
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_GITHUB_REPO")))
        .map(|value| value.trim_matches('/').to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string())
}

fn normalize_release_notes(raw: Option<&str>) -> Option<String> {
    let text = raw?.replace("\r\n", "\n");
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn extract_release_date(update: &Update) -> Option<String> {
    update
        .raw_json
        .get("pub_date")
        .or_else(|| update.raw_json.get("pubDate"))
        .and_then(|value| value.as_str())
        .and_then(|value| non_empty_str(Some(value)))
}

fn is_http_url(value: &str) -> bool {
    Url::parse(value)
        .map(|url| matches!(url.scheme(), "http" | "https"))
        .unwrap_or(false)
}

fn is_github_host(url: &Url) -> bool {
    matches!(
        url.host_str().map(|host| host.to_ascii_lowercase()).as_deref(),
        Some("github.com") | Some("www.github.com")
    )
}

fn extract_github_repo_from_url(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw).ok()?;
    extract_github_repo_from_parsed_url(&parsed)
}

fn extract_github_repo_from_parsed_url(parsed: &Url) -> Option<String> {
    if !is_github_host(parsed) {
        return None;
    }
    let mut segments = parsed.path_segments()?.filter(|seg| !seg.is_empty());
    let owner = segments.next()?;
    let repo = segments.next()?.trim_end_matches(".git");
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    Some(format!("{owner}/{repo}"))
}

fn extract_github_release_from_download_url(parsed: &Url) -> Option<(String, String)> {
    if !is_github_host(parsed) {
        return None;
    }
    let segments: Vec<&str> = parsed
        .path_segments()?
        .filter(|seg| !seg.is_empty())
        .collect();
    if segments.len() >= 5
        && segments[2].eq_ignore_ascii_case("releases")
        && segments[3].eq_ignore_ascii_case("download")
    {
        let owner = segments[0];
        let repo = segments[1].trim_end_matches(".git");
        let tag = segments[4];
        if !owner.is_empty() && !repo.is_empty() && !tag.is_empty() {
            return Some((format!("{owner}/{repo}"), tag.to_string()));
        }
    }
    None
}

fn build_github_release_url(github_repo: &str, version: Option<&str>) -> String {
    let repo = github_repo.trim().trim_matches('/');
    let repo = if repo.is_empty() {
        DEFAULT_GITHUB_REPO
    } else {
        repo
    };
    if let Some(version_str) = version.and_then(|v| non_empty_str(Some(v))) {
        let tag = if version_str.starts_with('v') || version_str.starts_with('V') {
            version_str
        } else {
            format!("v{version_str}")
        };
        format!("https://github.com/{repo}/releases/tag/{tag}")
    } else {
        format!("https://github.com/{repo}/releases")
    }
}

fn resolve_portable_github_release_url(config: &ResourceUpdateConfig, update: &Update) -> String {
    resolve_portable_github_release_url_from_parts(
        &config.github_repo,
        &update.download_url,
        &update.version,
    )
}

fn resolve_portable_github_release_url_from_parts(
    github_repo: &str,
    download_url: &Url,
    version: &str,
) -> String {
    if let Some((repo, tag)) = extract_github_release_from_download_url(download_url) {
        return format!("https://github.com/{repo}/releases/tag/{tag}");
    }
    let repo = extract_github_repo_from_parsed_url(download_url)
        .unwrap_or_else(|| github_repo.to_string());
    build_github_release_url(&repo, Some(version))
}

fn resolve_update_release_url(config: &ResourceUpdateConfig, update: &Update) -> String {
    for key in ["release_url", "releaseUrl", "html_url"] {
        if let Some(url) = update
            .raw_json
            .get(key)
            .and_then(|value| value.as_str())
            .and_then(|value| non_empty_str(Some(value)))
        {
            if is_http_url(&url) {
                return url;
            }
        }
    }

    if let Some((repo, tag)) = extract_github_release_from_download_url(&update.download_url) {
        return format!("https://github.com/{repo}/releases/tag/{tag}");
    }

    let repo = extract_github_repo_from_parsed_url(&update.download_url)
        .unwrap_or_else(|| config.github_repo.clone());
    build_github_release_url(&repo, Some(&update.version))
}

fn normalize_version_core(version: &str) -> String {
    version
        .trim()
        .trim_start_matches(['v', 'V'])
        .to_ascii_lowercase()
}

fn parse_manifest_current_release_info(
    manifest: &Value,
    github_repo: &str,
    current_version: &str,
) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let manifest_version = manifest.get("version")?.as_str()?;
    if normalize_version_core(manifest_version) != normalize_version_core(current_version) {
        return None;
    }
    let notes = normalize_release_notes(manifest.get("notes").and_then(|v| v.as_str()));
    let date = manifest
        .get("pub_date")
        .or_else(|| manifest.get("pubDate"))
        .and_then(|v| v.as_str())
        .and_then(|v| non_empty_str(Some(v)));
    let explicit_url = ["release_url", "releaseUrl", "html_url"]
        .into_iter()
        .find_map(|key| {
            manifest
                .get(key)
                .and_then(|v| v.as_str())
                .and_then(|v| non_empty_str(Some(v)))
                .filter(|url| is_http_url(url))
        });
    let url = explicit_url.or_else(|| {
        Some(build_github_release_url(
            github_repo,
            Some(current_version),
        ))
    });
    if notes.is_none() && date.is_none() {
        return None;
    }
    Some((notes, date, url))
}

async fn fetch_manifest_current_release_info(
    endpoint: &str,
    github_repo: &str,
    current_version: &str,
) -> Option<(Option<String>, Option<String>, Option<String>)> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    let response = client.get(endpoint).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let manifest: Value = response.json().await.ok()?;
    parse_manifest_current_release_info(&manifest, github_repo, current_version)
}

fn resolve_updater_channel() -> String {
    non_empty_string(env::var("BOOMFLOW_RESOURCE_OTA_CHANNEL").ok())
        .or_else(|| non_empty_string(env::var("BOOMFLOW_TAURI_OTA_CHANNEL").ok()))
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_RESOURCE_OTA_CHANNEL")))
        .or_else(|| non_empty_str(option_env!("BOOMFLOW_TAURI_OTA_CHANNEL")))
        .unwrap_or_else(|| DEFAULT_OTA_CHANNEL.to_string())
        .trim_matches('/')
        .split_whitespace()
        .next()
        .filter(|channel| !channel.is_empty())
        .unwrap_or(DEFAULT_OTA_CHANNEL)
        .to_string()
}

fn render_endpoint(template: &str, current_version: &str) -> String {
    let target = updater_target().unwrap_or_else(|| "windows-x86_64".to_string());
    let (platform, arch) = target
        .split_once('-')
        .map(|(platform, arch)| (platform.to_string(), arch.to_string()))
        .unwrap_or_else(|| ("windows".to_string(), "x86_64".to_string()));

    template
        .replace("{{target}}", &platform)
        .replace("{target}", &platform)
        .replace("{{arch}}", &arch)
        .replace("{arch}", &arch)
        .replace("{{current_version}}", current_version)
        .replace("{current_version}", current_version)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn downloaded_temp_path(app: &AppHandle) -> PathBuf {
    let dir = crate::portable::app_data_dir(app)
        .unwrap_or_else(|_| env::temp_dir())
        .join("updater");
    let _ = fs::create_dir_all(&dir);
    dir.join("pending_update.bin")
}

fn meta_path_for(file_path: &Path) -> PathBuf {
    file_path.with_extension("json")
}

fn temp_sibling_for(path: &Path) -> PathBuf {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("pending_update");
    path.with_file_name(format!("{file_name}.tmp"))
}

fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn is_antivirus_os_code(code: Option<i32>) -> bool {
    matches!(
        code,
        Some(WIN_ERROR_VIRUS_INFECTED | WIN_ERROR_VIRUS_DELETED)
    )
}

fn is_antivirus_error_text(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("os error 225")
        || lower.contains("os error 226")
        || lower.contains("contains a virus")
        || lower.contains("potentially unwanted software")
        || detail.contains("包含病毒")
        || detail.contains("潜在的垃圾软件")
}

fn is_antivirus_io_error(error: &io::Error) -> bool {
    is_antivirus_os_code(error.raw_os_error()) || is_antivirus_error_text(&error.to_string())
}

fn is_antivirus_std_error(error: &(dyn StdError + 'static)) -> bool {
    let mut current: Option<&(dyn StdError + 'static)> = Some(error);
    while let Some(err) = current {
        if let Some(io_err) = err.downcast_ref::<io::Error>() {
            if is_antivirus_io_error(io_err) {
                return true;
            }
        }
        if is_antivirus_error_text(&err.to_string()) {
            return true;
        }
        current = err.source();
    }
    false
}

fn write_file_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = temp_sibling_for(path);
    fs::write(&tmp_path, bytes)?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    if let Err(error) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }
    Ok(())
}

fn save_pending_update_files(
    file_path: &Path,
    meta_path: &Path,
    version: &str,
    signature: &str,
    bytes: &[u8],
) -> io::Result<()> {
    write_file_atomically(file_path, bytes)?;
    let meta = PendingUpdateMeta {
        version: version.trim().to_string(),
        signature: signature.trim().to_string(),
        sha256: compute_sha256_hex(bytes),
    };
    let encoded = serde_json::to_vec(&meta)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    write_file_atomically(meta_path, &encoded)
}

fn load_matching_cached_update_size(
    file_path: &Path,
    meta_path: &Path,
    version: &str,
    signature: &str,
) -> Option<u64> {
    let raw_meta = fs::read(meta_path).ok()?;
    let meta: PendingUpdateMeta = serde_json::from_slice(&raw_meta).ok()?;
    if normalize_version_core(&meta.version) != normalize_version_core(version) {
        return None;
    }
    if meta.signature.trim() != signature.trim() {
        return None;
    }
    let bytes = fs::read(file_path).ok()?;
    if !compute_sha256_hex(&bytes).eq_ignore_ascii_case(meta.sha256.trim()) {
        return None;
    }
    Some(bytes.len() as u64)
}

fn cleanup_pending_update_paths(file_path: &Path) {
    let meta_path = meta_path_for(file_path);
    let _ = fs::remove_file(file_path);
    let _ = fs::remove_file(temp_sibling_for(file_path));
    let _ = fs::remove_file(&meta_path);
    let _ = fs::remove_file(temp_sibling_for(&meta_path));
}

fn cleanup_downloaded_file(path: &Option<PathBuf>) {
    if let Some(file) = path {
        cleanup_pending_update_paths(file);
    }
}

#[tauri::command]
pub fn get_resource_update_status(
    app: AppHandle,
    manager: State<'_, ResourceUpdateManager>,
) -> ResourceUpdateStatus {
    manager.get_status(app)
}

#[tauri::command]
pub async fn check_for_resource_updates(
    app: AppHandle,
    manager: State<'_, ResourceUpdateManager>,
) -> CommandResult<ResourceUpdateStatus> {
    manager.check_for_updates(app).await
}

#[tauri::command]
pub async fn download_resource_update(
    app: AppHandle,
    manager: State<'_, ResourceUpdateManager>,
) -> CommandResult<ResourceUpdateStatus> {
    manager.download_update(app).await
}

#[tauri::command]
pub async fn apply_resource_update(
    app: AppHandle,
    manager: State<'_, ResourceUpdateManager>,
) -> CommandResult<ResourceUpdateStatus> {
    manager.apply_update(app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_release_notes_and_filters_empty() {
        assert_eq!(normalize_release_notes(None), None);
        assert_eq!(normalize_release_notes(Some("   \r\n  ")), None);
        assert_eq!(
            normalize_release_notes(Some("  # v0.3.2\r\n- Fix A\r\n  ")),
            Some("# v0.3.2\n- Fix A".to_string())
        );
    }

    #[test]
    fn builds_github_release_urls_cleanly() {
        assert_eq!(
            build_github_release_url("boooomkoko/BoomFlow", Some("0.3.2")),
            "https://github.com/boooomkoko/BoomFlow/releases/tag/v0.3.2"
        );
        assert_eq!(
            build_github_release_url("boooomkoko/BoomFlow", Some("v0.3.2")),
            "https://github.com/boooomkoko/BoomFlow/releases/tag/v0.3.2"
        );
        assert_eq!(
            build_github_release_url("boooomkoko/BoomFlow", None),
            "https://github.com/boooomkoko/BoomFlow/releases"
        );
        assert_eq!(
            build_github_release_url("  /Org/Repo/ ", Some("1.0.0-rc.1")),
            "https://github.com/Org/Repo/releases/tag/v1.0.0-rc.1"
        );
    }

    #[test]
    fn extracts_github_repo_and_tag_from_urls() {
        assert_eq!(
            extract_github_repo_from_url(
                "https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json"
            ),
            Some("boooomkoko/BoomFlow".to_string())
        );
        assert_eq!(
            extract_github_repo_from_url("https://ota.example.com/ota/stable/latest.json"),
            None
        );

        let dl = Url::parse(
            "https://github.com/boooomkoko/BoomFlow/releases/download/v0.3.1/BoomFlow_0.3.1_x64-setup.exe",
        )
        .unwrap();
        assert_eq!(
            extract_github_release_from_download_url(&dl),
            Some(("boooomkoko/BoomFlow".to_string(), "v0.3.1".to_string()))
        );
    }

    #[test]
    fn parses_current_release_info_from_matching_manifest_only() {
        let matching = serde_json::json!({
            "version": "0.3.2",
            "notes": "## ✨ 新增\n- OTA 日志展示",
            "pub_date": "2026-12-07T08:00:00Z"
        });
        let parsed = parse_manifest_current_release_info(&matching, "boooomkoko/BoomFlow", "0.3.2")
            .expect("matching manifest should parse");
        assert_eq!(parsed.0.as_deref(), Some("## ✨ 新增\n- OTA 日志展示"));
        assert_eq!(parsed.1.as_deref(), Some("2026-12-07T08:00:00Z"));
        assert_eq!(
            parsed.2.as_deref(),
            Some("https://github.com/boooomkoko/BoomFlow/releases/tag/v0.3.2")
        );

        let mismatched = serde_json::json!({
            "version": "0.3.1",
            "notes": "older release"
        });
        assert!(
            parse_manifest_current_release_info(&mismatched, "boooomkoko/BoomFlow", "0.3.2").is_none()
        );
    }

    #[test]
    fn builds_primary_and_github_fallback_endpoints_for_upstream() {
        let endpoints =
            build_updater_feed_url_templates(None, None, None, "boooomkoko/BoomFlow", "stable");
        assert_eq!(
            endpoints,
            vec![
                "https://ota.flow.boooom.cn/ota/stable/{{target}}/{{arch}}/{{current_version}}",
                "https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json",
            ]
        );
    }

    #[test]
    fn keeps_github_only_default_for_forks_without_primary_override() {
        let endpoints =
            build_updater_feed_url_templates(None, None, None, "SomeoneElse/BoomFlow", "stable");
        assert_eq!(
            endpoints,
            vec!["https://github.com/SomeoneElse/BoomFlow/releases/latest/download/latest.json"]
        );
    }

    #[test]
    fn supports_disabling_primary_or_fallback_and_explicit_feed_list() {
        let github_only = build_updater_feed_url_templates(
            None,
            Some("none"),
            None,
            "boooomkoko/BoomFlow",
            "stable",
        );
        assert_eq!(
            github_only,
            vec!["https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json"]
        );

        let primary_only = build_updater_feed_url_templates(
            None,
            Some("https://ota.internal.local/"),
            Some("off"),
            "boooomkoko/BoomFlow",
            "beta",
        );
        assert_eq!(
            primary_only,
            vec!["https://ota.internal.local/ota/beta/{{target}}/{{arch}}/{{current_version}}"]
        );

        let explicit = build_updater_feed_url_templates(
            Some("https://a.example.com/latest.json/, https://b.example.com/latest.json"),
            None,
            Some("https://a.example.com/latest.json"),
            "boooomkoko/BoomFlow",
            "stable",
        );
        assert_eq!(
            explicit,
            vec![
                "https://a.example.com/latest.json",
                "https://b.example.com/latest.json",
            ]
        );
    }

    #[test]
    fn compares_semver_cores_accurately() {
        assert_eq!(compare_version_core("0.3.9", "0.3.8"), Ordering::Greater);
        assert_eq!(compare_version_core("v0.3.10", "0.3.9"), Ordering::Greater);
        assert_eq!(compare_version_core("0.4.0", "0.4.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_version_core("0.3.8", "v0.3.8"), Ordering::Equal);
    }

    #[test]
    fn reuses_cached_pending_update_only_when_version_signature_and_hash_match() {
        let dir = env::temp_dir().join(format!("boomflow-ota-cache-test-{}", uuid::Uuid::new_v4()));
        let file_path = dir.join("pending_update.bin");
        let meta_path = meta_path_for(&file_path);
        let payload = b"signed-installer-payload";

        save_pending_update_files(&file_path, &meta_path, "0.3.9", "sig-abc", payload)
            .expect("save cache");
        assert_eq!(
            load_matching_cached_update_size(&file_path, &meta_path, "v0.3.9", "sig-abc"),
            Some(payload.len() as u64)
        );
        assert_eq!(
            load_matching_cached_update_size(&file_path, &meta_path, "0.3.10", "sig-abc"),
            None
        );
        assert_eq!(
            load_matching_cached_update_size(&file_path, &meta_path, "0.3.9", "sig-other"),
            None
        );

        fs::write(&file_path, b"corrupted").expect("corrupt cache");
        assert_eq!(
            load_matching_cached_update_size(&file_path, &meta_path, "0.3.9", "sig-abc"),
            None
        );

        cleanup_pending_update_paths(&file_path);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn portable_mode_disables_in_app_download_and_apply_while_keeping_checks() {
        let config = ResourceUpdateConfig {
            enabled: true,
            feed_url_templates: vec![
                "https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json"
                    .to_string(),
            ],
            feed_url_template:
                "https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json"
                    .to_string(),
            manifest_url:
                "https://github.com/boooomkoko/BoomFlow/releases/latest/download/latest.json"
                    .to_string(),
            github_repo: "boooomkoko/BoomFlow".to_string(),
            app_version: "0.3.12".to_string(),
            current_release_notes: None,
            current_release_url: None,
            current_release_date: None,
            auto_check_on_start: true,
            auto_download: false,
            auto_apply_on_next_start: false,
            portable_mode: true,
            pubkey: "dummy-pubkey".to_string(),
        };
        let snapshot = build_status_snapshot(
            &config,
            ResourceUpdateFields {
                phase: "available",
                message: "Update 0.3.13 is available.".to_string(),
                reason: "portable-manual-update".to_string(),
                available_version: Some("0.3.13".to_string()),
                pending_version: None,
                release_notes: Some("## New\n- Portable support".to_string()),
                release_url: Some(
                    "https://github.com/boooomkoko/BoomFlow/releases/tag/v0.3.13".to_string(),
                ),
                release_date: None,
                download_percent: None,
                transferred_bytes: None,
                total_bytes: None,
                last_checked_at: Some(12345),
                last_applied_at: None,
                last_error: None,
            },
        );
        assert_eq!(snapshot.portable_mode, Some(true));
        assert!(snapshot.can_check);
        assert!(!snapshot.can_download);
        assert!(!snapshot.can_apply);
        assert_eq!(snapshot.auto_download, Some(false));
    }

    #[test]
    fn portable_mode_always_links_downloads_to_github_releases_even_when_detected_via_ota_server() {
        let self_hosted_dl = Url::parse(
            "https://ota.flow.boooom.cn/downloads/stable/windows/x86_64/0.3.13/BoomFlow_0.3.13_x64-setup.exe",
        )
        .unwrap();
        assert_eq!(
            resolve_portable_github_release_url_from_parts(
                "boooomkoko/BoomFlow",
                &self_hosted_dl,
                "0.3.13"
            ),
            "https://github.com/boooomkoko/BoomFlow/releases/tag/v0.3.13"
        );

        let github_dl = Url::parse(
            "https://github.com/boooomkoko/BoomFlow/releases/download/v0.3.13/BoomFlow_0.3.13_x64-setup.exe",
        )
        .unwrap();
        assert_eq!(
            resolve_portable_github_release_url_from_parts(
                "boooomkoko/BoomFlow",
                &github_dl,
                "0.3.13"
            ),
            "https://github.com/boooomkoko/BoomFlow/releases/tag/v0.3.13"
        );
    }

    #[test]
    fn detects_windows_antivirus_interception_errors() {
        assert!(is_antivirus_io_error(&io::Error::from_raw_os_error(
            WIN_ERROR_VIRUS_INFECTED
        )));
        assert!(is_antivirus_io_error(&io::Error::from_raw_os_error(
            WIN_ERROR_VIRUS_DELETED
        )));
        assert!(!is_antivirus_io_error(&io::Error::from_raw_os_error(5)));
        assert!(!is_antivirus_io_error(&io::Error::new(
            io::ErrorKind::NotFound,
            "file not found"
        )));

        assert!(is_antivirus_error_text(
            "Operation did not complete successfully because the file contains a virus or potentially unwanted software. (os error 225)"
        ));
        assert!(is_antivirus_error_text(
            "无法成功完成操作，因为文件包含病毒或潜在的垃圾软件。 (os error 225)"
        ));
        assert!(is_antivirus_error_text("failed to open file (os error 226)"));
        assert!(!is_antivirus_error_text("network timed out"));

        #[derive(Debug)]
        struct WrappedError(io::Error);
        impl std::fmt::Display for WrappedError {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "wrapped failure")
            }
        }
        impl StdError for WrappedError {
            fn source(&self) -> Option<&(dyn StdError + 'static)> {
                Some(&self.0)
            }
        }

        let wrapped = WrappedError(io::Error::from_raw_os_error(WIN_ERROR_VIRUS_INFECTED));
        assert!(is_antivirus_std_error(&wrapped));
        let non_av = WrappedError(io::Error::from_raw_os_error(5));
        assert!(!is_antivirus_std_error(&non_av));
    }
}
