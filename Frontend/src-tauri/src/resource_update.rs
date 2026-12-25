use std::{
    cmp::Ordering,
    env,
    error::Error as StdError,
    ffi::{OsStr, OsString},
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};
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
const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const REASON_ERROR: &str = "error";
const REASON_ANTIVIRUS_BLOCKED: &str = "antivirus-blocked";
const WIN_ERROR_ACCESS_DENIED: i32 = 5;
const WIN_ERROR_VIRUS_INFECTED: i32 = 225;
const WIN_ERROR_VIRUS_DELETED: i32 = 226;
const WIN_ERROR_CANCELLED: i32 = 1223;
const PRE_UPDATE_WORKER_SHUTDOWN_BUDGET: Duration = Duration::from_millis(750);
const EMBEDDED_CURRENT_RELEASE_NOTES: &str =
    include_str!(concat!(env!("OUT_DIR"), "/current_release_notes.txt"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct PendingUpdateMeta {
    version: String,
    signature: String,
    sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CheckMode {
    /// Startup or user-initiated check: transitions UI to `checking` and surfaces errors.
    Interactive,
    /// Hourly background check: preserves existing ready/downloaded state on transient errors.
    Periodic,
}

impl CheckMode {
    fn action_name(self) -> &'static str {
        match self {
            Self::Interactive => "check",
            Self::Periodic => "periodic-check",
        }
    }
}

#[derive(Clone)]
pub struct ResourceUpdateManager {
    inner: Arc<Mutex<ResourceUpdateRuntime>>,
    periodic_stop: Arc<(Mutex<bool>, Condvar)>,
    periodic_worker: Arc<Mutex<Option<thread::JoinHandle<()>>>>,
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
    action_seq: u64,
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
                action_seq: 0,
            })),
            periodic_stop: Arc::new((Mutex::new(false), Condvar::new())),
            periodic_worker: Arc::new(Mutex::new(None)),
        }
    }

    /// Checks whether a verified newer update was already downloaded in a previous session
    /// and immediately launches its unattended installer before the main window is shown.
    ///
    /// Returns `true` only if the installer was launched (on Windows this exits the process).
    pub fn try_apply_pending_update_on_start(&self, app: &AppHandle) -> bool {
        let config = match self.inner.lock() {
            Ok(runtime) => runtime.config.clone(),
            Err(_) => return false,
        };
        if !config.enabled || config.portable_mode || !config.auto_apply_on_next_start {
            return false;
        }

        let file_path = downloaded_temp_path(app);
        let meta_path = meta_path_for(&file_path);

        let (version, bytes) = match load_verified_pending_update_for_auto_apply(
            &file_path,
            &meta_path,
            &config.app_version,
            &config.pubkey,
        ) {
            PendingAutoApplyLoad::NonePending => return false,
            PendingAutoApplyLoad::InvalidOrStale(reason) => {
                log::info!("[updater] skipping startup auto-apply: {reason}");
                cleanup_pending_update_paths(&file_path);
                return false;
            }
            PendingAutoApplyLoad::ReadError { version, error } => {
                cleanup_pending_update_paths(&file_path);
                log::warn!(
                    "[updater] failed to read pending update {} on startup: {}",
                    version,
                    error
                );
                if is_antivirus_io_error(&error) {
                    self.record_startup_antivirus_error(
                        &version,
                        "Downloaded update was blocked or quarantined by antivirus software.",
                        error.to_string(),
                    );
                }
                return false;
            }
            PendingAutoApplyLoad::Ready { version, bytes } => (version, bytes),
        };

        #[cfg(windows)]
        {
            let (installer_path, temp_dir) =
                match extract_windows_installer_from_bytes(&version, &bytes) {
                    Ok(extracted) => extracted,
                    Err(error) => {
                        cleanup_pending_update_paths(&file_path);
                        log::warn!(
                            "[updater] failed to stage pending update {} installer on startup: {}",
                            version,
                            error
                        );
                        if is_antivirus_io_error(&error) {
                            self.record_startup_antivirus_error(
                                &version,
                                "Update installer was blocked or quarantined by antivirus software.",
                                error.to_string(),
                            );
                        }
                        return false;
                    }
                };

            // Remove the pending cache before launching NSIS so cancelling or failing
            // installation can never cause an infinite restart loop on the next launch.
            cleanup_pending_update_paths(&file_path);

            let install_dir = resolve_current_install_dir();
            match launch_nsis_installer_passive(&installer_path, install_dir.as_deref()) {
                Ok(()) => {
                    log::info!(
                        "[updater] launched pending update {} installer on startup; exiting for upgrade",
                        version
                    );
                    crate::lifecycle::prepare_for_exit(app, true);
                    std::process::exit(0);
                }
                Err(error) => {
                    let _ = fs::remove_dir_all(&temp_dir);
                    log::warn!(
                        "[updater] failed to launch pending update {} installer on startup: {}",
                        version,
                        error
                    );
                    if is_antivirus_io_error(&error) {
                        self.record_startup_antivirus_error(
                            &version,
                            "Update installer was blocked or quarantined by antivirus software.",
                            error.to_string(),
                        );
                    }
                    false
                }
            }
        }

        #[cfg(not(windows))]
        {
            let _ = (version, bytes);
            false
        }
    }

    fn record_startup_antivirus_error(&self, version: &str, message: &str, detail: String) {
        if let Ok(mut runtime) = self.inner.lock() {
            let release_url = Some(build_github_release_url(
                &runtime.config.github_repo,
                Some(version),
            ));
            runtime.available_update = None;
            runtime.downloaded_update = None;
            runtime.downloaded_file = None;
            runtime.running_action = None;
            runtime.status = build_status_snapshot(
                &runtime.config,
                ResourceUpdateFields {
                    phase: "error",
                    message: message.to_string(),
                    reason: REASON_ANTIVIRUS_BLOCKED.to_string(),
                    available_version: Some(version.to_string()),
                    pending_version: None,
                    release_notes: None,
                    release_url,
                    release_date: None,
                    download_percent: None,
                    transferred_bytes: None,
                    total_bytes: None,
                    last_checked_at: Some(now_ms()),
                    last_applied_at: runtime.status.last_applied_at,
                    last_error: Some(detail),
                },
            );
        }
    }

    pub fn initialize(&self, app: &AppHandle) {
        self.emit_status(app);
        let (should_auto_check, skip_immediate_check) = self
            .inner
            .lock()
            .map(|runtime| {
                let enabled = runtime.config.enabled && runtime.config.auto_check_on_start;
                let av_blocked_on_start = runtime.status.phase == "error"
                    && runtime.status.reason == REASON_ANTIVIRUS_BLOCKED;
                (enabled, av_blocked_on_start)
            })
            .unwrap_or((false, false));
        if should_auto_check {
            if !skip_immediate_check {
                let manager = self.clone();
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = manager.start_background_action(handle, "check").await;
                });
            }
            self.start_periodic_checker(app.clone(), AUTO_CHECK_INTERVAL);
        }
    }

    pub fn shutdown(&self) {
        let (stop_lock, condvar) = &*self.periodic_stop;
        let mut stopped = match stop_lock.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *stopped = true;
        condvar.notify_all();
        drop(stopped);

        let handle = match self.periodic_worker.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(worker) = handle {
            let _ = worker.join();
        }
    }

    fn start_periodic_checker(&self, app: AppHandle, interval: Duration) {
        let mut worker_guard = match self.periodic_worker.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        if worker_guard.is_some() {
            return;
        }

        {
            let (stop_lock, _) = &*self.periodic_stop;
            let mut stopped = match stop_lock.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            *stopped = false;
        }

        let manager = self.clone();
        let stop = Arc::clone(&self.periodic_stop);
        match thread::Builder::new()
            .name("boomflow-ota-periodic-check".into())
            .spawn(move || loop {
                if wait_interval_or_stop(&stop, interval) || crate::lifecycle::is_exiting() {
                    break;
                }
                let check_manager = manager.clone();
                let check_app = app.clone();
                tauri::async_runtime::spawn(async move {
                    check_manager.trigger_periodic_check(check_app).await;
                });
            }) {
            Ok(handle) => {
                *worker_guard = Some(handle);
            }
            Err(error) => {
                log::warn!("Failed to spawn periodic updater thread: {error}");
            }
        }
    }

    async fn trigger_periodic_check(&self, app: AppHandle) {
        let token = {
            let Ok(mut runtime) = self.lock_runtime() else {
                return;
            };
            if !can_start_action(&runtime.config, runtime.running_action, "periodic-check") {
                return;
            }
            runtime.running_action = Some("periodic-check");
            runtime.action_seq = runtime.action_seq.wrapping_add(1);
            runtime.action_seq
        };
        self.run_check(app, CheckMode::Periodic, token).await;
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
        let (update, file_path, pubkey, previous_status) = {
            let mut runtime = self.lock_runtime()?;
            if !can_start_action(&runtime.config, runtime.running_action, "apply") {
                return Ok(runtime.status.clone());
            }
            let Some(update) = runtime.downloaded_update.clone() else {
                return Ok(runtime.status.clone());
            };
            let Some(file_path) = runtime.downloaded_file.clone() else {
                return Ok(runtime.status.clone());
            };
            let pubkey = runtime.config.pubkey.clone();
            let previous_status = runtime.status.clone();

            runtime.running_action = Some("apply");
            runtime.action_seq = runtime.action_seq.wrapping_add(1);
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
            (update, file_path, pubkey, previous_status)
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

        #[cfg(windows)]
        {
            if let Err(reason) = verify_update_signature(&bytes, &update.signature, &pubkey) {
                cleanup_pending_update_paths(&file_path);
                return Err(self.finish_with_error_reason(
                    &app,
                    "APPLY_UPDATE_SIGNATURE_FAILED",
                    REASON_ERROR,
                    "Downloaded update failed signature verification.",
                    reason,
                    true,
                ));
            }

            let (installer_path, temp_dir) =
                extract_windows_installer_from_bytes(&update.version, &bytes).map_err(|error| {
                    cleanup_pending_update_paths(&file_path);
                    let antivirus_blocked = is_antivirus_io_error(&error);
                    self.finish_with_error_reason(
                        &app,
                        if antivirus_blocked {
                            "APPLY_UPDATE_ANTIVIRUS_BLOCKED"
                        } else {
                            "APPLY_UPDATE_EXTRACT_FAILED"
                        },
                        if antivirus_blocked {
                            REASON_ANTIVIRUS_BLOCKED
                        } else {
                            REASON_ERROR
                        },
                        if antivirus_blocked {
                            "Update installer was blocked or quarantined by antivirus software."
                        } else {
                            "Failed to extract the downloaded update installer."
                        },
                        error.to_string(),
                        true,
                    )
                })?;

            // Terminate BoomFlow's own background headless Allegro worker cleanly BEFORE
            // launching NSIS so PreInstall never races with a lingering child allegro.exe.
            shutdown_background_workers_before_update(&app);

            let install_dir = resolve_current_install_dir();
            match launch_nsis_installer_passive(&installer_path, install_dir.as_deref()) {
                Ok(()) => {
                    // Clean up the pending cache once NSIS is launched so cancelling NSIS
                    // can never re-trigger startup auto-apply in a restart loop.
                    cleanup_pending_update_paths(&file_path);
                    crate::lifecycle::prepare_for_exit(&app, true);
                    std::process::exit(0);
                }
                Err(error) => {
                    let _ = fs::remove_dir_all(&temp_dir);
                    if is_uac_cancelled_io_error(&error) {
                        log::info!(
                            "[updater] user cancelled UAC elevation while applying update {}",
                            update.version
                        );
                        if let Ok(mut runtime) = self.lock_runtime() {
                            runtime.running_action = None;
                            runtime.status = previous_status;
                        }
                        self.emit_status(&app);
                        return Ok(self.snapshot());
                    }
                    cleanup_pending_update_paths(&file_path);
                    let antivirus_blocked = is_antivirus_io_error(&error);
                    return Err(self.finish_with_error_reason(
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
                    ));
                }
            }
        }

        #[cfg(not(windows))]
        {
            let _ = (&pubkey, &previous_status);
            // Clean up the pending cache once bytes are safely in memory.
            cleanup_pending_update_paths(&file_path);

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
        let (status, action_token) = {
            let mut runtime = self.lock_runtime()?;
            if !can_start_action(&runtime.config, runtime.running_action, action) {
                return Ok(runtime.status.clone());
            }

            let token = match action {
                "check" => {
                    runtime.available_update = None;
                    runtime.downloaded_update = None;
                    runtime.downloaded_file = None;
                    runtime.running_action = Some("check");
                    runtime.action_seq = runtime.action_seq.wrapping_add(1);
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
                    runtime.action_seq
                }
                "download" => {
                    let Some(update) = runtime.available_update.clone() else {
                        return Ok(runtime.status.clone());
                    };
                    let available_version = update.version.clone();
                    let release_notes = normalize_release_notes(update.body.as_deref());
                    let release_url = Some(resolve_update_release_url(&runtime.config, &update));
                    let release_date = extract_release_date(&update);
                    runtime.running_action = Some("download");
                    runtime.action_seq = runtime.action_seq.wrapping_add(1);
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
                    runtime.action_seq
                }
                _ => return Ok(runtime.status.clone()),
            };

            (runtime.status.clone(), token)
        };

        self.emit_status(&app);

        let manager = self.clone();
        match action {
            "check" => {
                tauri::async_runtime::spawn(async move {
                    manager
                        .run_check(app, CheckMode::Interactive, action_token)
                        .await;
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

    async fn run_check(&self, app: AppHandle, mode: CheckMode, action_token: u64) {
        let expected_action = mode.action_name();
        let config = match self.lock_runtime() {
            Ok(runtime) => {
                if runtime.running_action != Some(expected_action)
                    || runtime.action_seq != action_token
                {
                    return;
                }
                runtime.config.clone()
            }
            Err(_) => return,
        };
        if !config.enabled {
            if let Ok(mut runtime) = self.lock_runtime() {
                if runtime.running_action == Some(expected_action)
                    && runtime.action_seq == action_token
                {
                    runtime.running_action = None;
                }
            }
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
                let mut runtime = match self.lock_runtime() {
                    Ok(runtime) => runtime,
                    Err(_) => return,
                };
                if runtime.running_action != Some(expected_action)
                    || runtime.action_seq != action_token
                {
                    return;
                }
                cleanup_pending_update_paths(&file_path);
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
                if runtime.running_action != Some(expected_action)
                    || runtime.action_seq != action_token
                {
                    return;
                }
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

            let should_auto_download = {
                let mut runtime = match self.lock_runtime() {
                    Ok(runtime) => runtime,
                    Err(_) => return,
                };
                if runtime.running_action != Some(expected_action)
                    || runtime.action_seq != action_token
                {
                    return;
                }
                if should_skip_periodic_antivirus_retry(mode, &runtime.status, &update.version) {
                    runtime.config.feed_url_template = template;
                    runtime.config.manifest_url = endpoint;
                    runtime.active_endpoint_index = index;
                    runtime.available_update = Some(update.clone());
                    runtime.running_action = None;
                    runtime.status.last_checked_at = Some(now_ms());
                    drop(runtime);
                    self.emit_status(&app);
                    return;
                }
                cleanup_pending_update_paths(&file_path);
                runtime.config.feed_url_template = template;
                runtime.config.manifest_url = endpoint;
                runtime.active_endpoint_index = index;
                runtime.available_update = Some(update.clone());
                runtime.downloaded_update = None;
                runtime.downloaded_file = None;
                runtime.running_action = if runtime.config.auto_download {
                    runtime.action_seq = runtime.action_seq.wrapping_add(1);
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

            let template = config.feed_url_templates[index].clone();
            let mut runtime = match self.lock_runtime() {
                Ok(runtime) => runtime,
                Err(_) => return,
            };
            if runtime.running_action != Some(expected_action)
                || runtime.action_seq != action_token
            {
                return;
            }
            cleanup_pending_update_paths(&file_path);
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

        if mode == CheckMode::Periodic {
            log::warn!("Periodic updater check failed: {}", errors.join(" | "));
            if let Ok(mut runtime) = self.lock_runtime() {
                if runtime.running_action == Some(expected_action)
                    && runtime.action_seq == action_token
                {
                    runtime.running_action = None;
                }
            }
            return;
        }

        let still_owns_action = self
            .lock_runtime()
            .map(|runtime| {
                runtime.running_action == Some(expected_action)
                    && runtime.action_seq == action_token
            })
            .unwrap_or(false);
        if !still_owns_action {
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
        let auto_apply_on_next_start = resolve_auto_apply_on_next_start(
            portable_mode,
            cfg!(debug_assertions),
            env::var("BOOMFLOW_OTA_AUTO_APPLY_ON_START").ok().as_deref(),
        );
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
            auto_apply_on_next_start,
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

#[derive(Debug)]
enum PendingAutoApplyLoad {
    NonePending,
    InvalidOrStale(String),
    ReadError { version: String, error: io::Error },
    Ready { version: String, bytes: Vec<u8> },
}

fn resolve_auto_apply_on_next_start(
    portable_mode: bool,
    debug_build: bool,
    env_override: Option<&str>,
) -> bool {
    if portable_mode {
        return false;
    }
    if let Some(raw) = env_override {
        match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "yes" => return true,
            "0" | "false" | "off" | "no" => return false,
            _ => {}
        }
    }
    !debug_build
}

fn verify_update_signature(
    data: &[u8],
    release_signature: &str,
    pub_key: &str,
) -> Result<(), String> {
    use base64::Engine;

    let pub_key_bytes = base64::engine::general_purpose::STANDARD
        .decode(pub_key.trim())
        .map_err(|error| format!("invalid base64 public key: {error}"))?;
    let pub_key_str = std::str::from_utf8(&pub_key_bytes)
        .map_err(|error| format!("public key is not valid utf-8: {error}"))?;
    let public_key = minisign_verify::PublicKey::decode(pub_key_str)
        .map_err(|error| format!("invalid minisign public key: {error}"))?;

    let sig_bytes = base64::engine::general_purpose::STANDARD
        .decode(release_signature.trim())
        .map_err(|error| format!("invalid base64 signature: {error}"))?;
    let sig_str = std::str::from_utf8(&sig_bytes)
        .map_err(|error| format!("signature is not valid utf-8: {error}"))?;
    let signature = minisign_verify::Signature::decode(sig_str)
        .map_err(|error| format!("invalid minisign signature: {error}"))?;

    public_key
        .verify(data, &signature, true)
        .map_err(|error| format!("minisign signature verification failed: {error}"))
}

fn load_verified_pending_update_for_auto_apply(
    file_path: &Path,
    meta_path: &Path,
    current_version: &str,
    pub_key: &str,
) -> PendingAutoApplyLoad {
    if !meta_path.exists() {
        return PendingAutoApplyLoad::NonePending;
    }
    let raw_meta = match fs::read(meta_path) {
        Ok(bytes) => bytes,
        Err(error) => {
            return PendingAutoApplyLoad::InvalidOrStale(format!(
                "failed to read pending metadata: {error}"
            ));
        }
    };
    let meta: PendingUpdateMeta = match serde_json::from_slice(&raw_meta) {
        Ok(parsed) => parsed,
        Err(error) => {
            return PendingAutoApplyLoad::InvalidOrStale(format!(
                "invalid pending metadata json: {error}"
            ));
        }
    };
    let version = meta.version.trim().to_string();
    if version.is_empty() {
        return PendingAutoApplyLoad::InvalidOrStale("empty pending update version".to_string());
    }
    if compare_version_core(&version, current_version) != Ordering::Greater {
        return PendingAutoApplyLoad::InvalidOrStale(format!(
            "cached version {version} is not newer than current {current_version}"
        ));
    }

    let bytes = match fs::read(file_path) {
        Ok(bytes) => bytes,
        Err(error) => {
            if error.kind() == io::ErrorKind::NotFound {
                return PendingAutoApplyLoad::InvalidOrStale(
                    "pending update binary is missing".to_string(),
                );
            }
            return PendingAutoApplyLoad::ReadError { version, error };
        }
    };

    if !compute_sha256_hex(&bytes).eq_ignore_ascii_case(meta.sha256.trim()) {
        return PendingAutoApplyLoad::InvalidOrStale(
            "pending update sha256 mismatch".to_string(),
        );
    }

    if let Err(reason) = verify_update_signature(&bytes, &meta.signature, pub_key) {
        return PendingAutoApplyLoad::InvalidOrStale(reason);
    }

    PendingAutoApplyLoad::Ready { version, bytes }
}

fn sanitize_version_for_filename(version: &str) -> String {
    let cleaned: String = version
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "update".to_string()
    } else {
        cleaned
    }
}

fn extract_windows_installer_from_bytes(
    version: &str,
    bytes: &[u8],
) -> io::Result<(PathBuf, PathBuf)> {
    let safe_version = sanitize_version_for_filename(version);
    let temp_dir = env::temp_dir().join(format!(
        "BoomFlow-{safe_version}-updater-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&temp_dir)?;

    if bytes.starts_with(b"MZ") {
        let exe_path = temp_dir.join(format!("BoomFlow-{safe_version}-installer.exe"));
        if let Err(error) = fs::write(&exe_path, bytes) {
            let _ = fs::remove_dir_all(&temp_dir);
            return Err(error);
        }
        return Ok((exe_path, temp_dir));
    }

    if bytes.starts_with(b"PK\x03\x04") {
        let cursor = io::Cursor::new(bytes);
        let mut archive = zip::ZipArchive::new(cursor).map_err(|error| {
            let _ = fs::remove_dir_all(&temp_dir);
            io::Error::new(io::ErrorKind::InvalidData, error)
        })?;
        for idx in 0..archive.len() {
            let mut entry = archive.by_index(idx).map_err(|error| {
                let _ = fs::remove_dir_all(&temp_dir);
                io::Error::new(io::ErrorKind::InvalidData, error)
            })?;
            let Some(enclosed) = entry.enclosed_name().map(PathBuf::from) else {
                continue;
            };
            let is_exe = enclosed
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("exe"))
                .unwrap_or(false);
            if !entry.is_file() || !is_exe {
                continue;
            }
            let file_name = enclosed
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("installer.exe");
            let out_path = temp_dir.join(file_name);
            let mut out_file = fs::File::create(&out_path).map_err(|error| {
                let _ = fs::remove_dir_all(&temp_dir);
                error
            })?;
            if let Err(error) = io::copy(&mut entry, &mut out_file) {
                let _ = fs::remove_dir_all(&temp_dir);
                return Err(error);
            }
            return Ok((out_path, temp_dir));
        }
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "No installer executable found in pending update archive.",
        ));
    }

    let _ = fs::remove_dir_all(&temp_dir);
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "Unsupported pending update installer format.",
    ))
}

fn escape_nsis_current_exe_arg(arg: &OsStr) -> String {
    let arg = arg.to_string_lossy();
    let mut cmd: Vec<char> = Vec::new();
    let quote = arg.chars().any(|c| c == ' ' || c == '\t' || c == '/') || arg.is_empty();
    if quote {
        cmd.push('"');
    }
    let mut backslashes: usize = 0;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else {
            if ch == '"' {
                cmd.extend((0..=backslashes).map(|_| '\\'));
            }
            backslashes = 0;
        }
        cmd.push(ch);
    }
    if quote {
        cmd.extend((0..backslashes).map(|_| '\\'));
        cmd.push('"');
    }
    cmd.into_iter().collect()
}

fn build_passive_nsis_args(
    current_args: &[OsString],
    elevated_install_dir: Option<&Path>,
) -> OsString {
    let mut parts: Vec<OsString> = vec![
        OsString::from("/P"),
        OsString::from("/R"),
        OsString::from("/UPDATE"),
    ];
    if elevated_install_dir.is_some() {
        parts.push(OsString::from("/BF_ELEVATED"));
    }
    parts.push(OsString::from("/ARGS"));
    for arg in current_args {
        parts.push(OsString::from(escape_nsis_current_exe_arg(arg.as_os_str())));
    }
    if let Some(install_dir) = elevated_install_dir {
        // NSIS requires /D=<dir> to be the final parameter and unquoted even with spaces.
        let raw = install_dir.to_string_lossy();
        let trimmed = raw.trim().trim_end_matches(['\\', '/']);
        if !trimmed.is_empty() && !trimmed.contains('"') {
            parts.push(OsString::from(format!("/D={trimmed}")));
        }
    }
    let mut joined = OsString::new();
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            joined.push(" ");
        }
        joined.push(part);
    }
    joined
}

fn strip_extended_path_prefix_for_nsis(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if !rest.to_ascii_uppercase().starts_with(r"UNC\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

#[cfg(windows)]
fn resolve_current_install_dir() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    let parent = exe.parent()?;
    Some(strip_extended_path_prefix_for_nsis(parent))
}

fn is_permission_denied_io_error(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied
        || error.raw_os_error() == Some(WIN_ERROR_ACCESS_DENIED)
}

fn is_uac_cancelled_io_error(error: &io::Error) -> bool {
    error.raw_os_error() == Some(WIN_ERROR_CANCELLED)
}

fn probe_dir_write_permission_denied(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let probe_path = dir.join(format!(
        ".~boomflow_ota_write_probe_{}_{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
    {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe_path);
            false
        }
        Err(error) => is_permission_denied_io_error(&error),
    }
}

fn probe_existing_file_write_permission_denied(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    // Files that merely have the read-only attribute are self-healed by hooks.nsh without UAC.
    if fs::metadata(path)
        .map(|meta| meta.permissions().readonly())
        .unwrap_or(false)
    {
        return false;
    }
    match fs::OpenOptions::new().write(true).open(path) {
        Ok(_) => false,
        // Only treat explicit PermissionDenied / ERROR_ACCESS_DENIED (5) as requiring elevation;
        // ERROR_SHARING_VIOLATION (32) indicates a running-process lock, not missing ACL rights.
        Err(error) => is_permission_denied_io_error(&error),
    }
}

fn install_dir_requires_elevation(install_dir: &Path) -> bool {
    if probe_dir_write_permission_denied(install_dir) {
        return true;
    }
    let cadence_dir = install_dir.join("Cadence");
    if probe_dir_write_permission_denied(&cadence_dir) {
        return true;
    }
    let capture_dir = cadence_dir.join("capture");
    if probe_dir_write_permission_denied(&capture_dir) {
        return true;
    }
    probe_existing_file_write_permission_denied(&cadence_dir.join("boomflow_bridge_server.exe"))
        || probe_existing_file_write_permission_denied(&capture_dir.join("OFF-PAGE.OLB"))
}

#[cfg(windows)]
fn is_current_process_elevated() -> bool {
    #[link(name = "shell32")]
    extern "system" {
        fn IsUserAnAdmin() -> i32;
    }
    unsafe { IsUserAnAdmin() != 0 }
}

#[cfg(windows)]
fn shutdown_background_workers_before_update(app: &AppHandle) {
    if let Some(hub) = app.try_state::<crate::footprint_hub::FootprintHubState>() {
        hub.shutdown_worker_for_exit(PRE_UPDATE_WORKER_SHUTDOWN_BUDGET);
    }
}

#[cfg(windows)]
fn launch_nsis_installer_passive(
    installer_path: &Path,
    install_dir: Option<&Path>,
) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOW: i32 = 5;
    const SE_ERR_ACCESSDENIED: isize = 5;

    fn encode_wide(value: impl AsRef<OsStr>) -> Vec<u16> {
        value
            .as_ref()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let elevated_dir = install_dir
        .filter(|dir| !is_current_process_elevated() && install_dir_requires_elevation(dir));
    let needs_elevation = elevated_dir.is_some();
    if let Some(dir) = elevated_dir {
        log::info!(
            "[updater] install directory '{}' requires Administrator elevation; launching NSIS via UAC (runas)",
            dir.display()
        );
    }

    let current_args: Vec<OsString> = env::args_os().skip(1).collect();
    let params = build_passive_nsis_args(&current_args, elevated_dir);
    let verb_w = encode_wide(if needs_elevation { "runas" } else { "open" });
    let file_w = encode_wide(installer_path.as_os_str());
    let params_w = encode_wide(&params);

    let ret = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb_w.as_ptr(),
            file_w.as_ptr(),
            params_w.as_ptr(),
            std::ptr::null(),
            SW_SHOW,
        )
    };
    if ret > 32 {
        Ok(())
    } else {
        let os_err = io::Error::last_os_error();
        if os_err.raw_os_error().unwrap_or(0) != 0 {
            Err(os_err)
        } else if needs_elevation && ret == SE_ERR_ACCESSDENIED {
            Err(io::Error::from_raw_os_error(WIN_ERROR_CANCELLED))
        } else {
            Err(io::Error::other(format!(
                "ShellExecuteW failed with code {ret}"
            )))
        }
    }
}

fn is_blocked_by_interactive_action(running_action: Option<&'static str>) -> bool {
    matches!(running_action, Some("check" | "download" | "apply"))
}

fn can_start_action(
    config: &ResourceUpdateConfig,
    running_action: Option<&'static str>,
    action: &str,
) -> bool {
    if !config.enabled {
        return false;
    }
    match action {
        "check" => !is_blocked_by_interactive_action(running_action),
        "download" | "apply" => {
            !config.portable_mode && !is_blocked_by_interactive_action(running_action)
        }
        "periodic-check" => running_action.is_none(),
        _ => false,
    }
}

fn should_skip_periodic_antivirus_retry(
    mode: CheckMode,
    current_status: &ResourceUpdateStatus,
    remote_version: &str,
) -> bool {
    mode == CheckMode::Periodic
        && current_status.phase == "error"
        && current_status.reason == REASON_ANTIVIRUS_BLOCKED
        && current_status
            .available_version
            .as_deref()
            .map(|ver| normalize_version_core(ver) == normalize_version_core(remote_version))
            .unwrap_or(false)
}

fn wait_interval_or_stop(stop: &(Mutex<bool>, Condvar), duration: Duration) -> bool {
    let (lock, condvar) = stop;
    let deadline = Instant::now() + duration;
    let mut stopped = match lock.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    while !*stopped {
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let remaining = deadline.saturating_duration_since(now);
        let (next_guard, _) = match condvar.wait_timeout(stopped, remaining) {
            Ok(res) => res,
            Err(poisoned) => poisoned.into_inner(),
        };
        stopped = next_guard;
    }
    true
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

#[cfg_attr(windows, allow(dead_code))]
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

    fn make_test_config(enabled: bool, portable_mode: bool) -> ResourceUpdateConfig {
        ResourceUpdateConfig {
            enabled,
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
            app_version: "0.3.22".to_string(),
            current_release_notes: None,
            current_release_url: None,
            current_release_date: None,
            auto_check_on_start: true,
            auto_download: !portable_mode,
            auto_apply_on_next_start: false,
            portable_mode,
            pubkey: "dummy-pubkey".to_string(),
        }
    }

    #[test]
    fn portable_mode_allows_interactive_and_periodic_checks_but_blocks_download_and_apply() {
        let portable = make_test_config(true, true);
        assert!(can_start_action(&portable, None, "check"));
        assert!(can_start_action(&portable, None, "periodic-check"));
        assert!(!can_start_action(&portable, None, "download"));
        assert!(!can_start_action(&portable, None, "apply"));

        // Interactive check preempts an in-flight periodic check in portable mode too.
        assert!(can_start_action(&portable, Some("periodic-check"), "check"));
        assert!(!can_start_action(&portable, Some("check"), "check"));
        assert!(!can_start_action(&portable, Some("check"), "periodic-check"));

        let disabled = make_test_config(false, true);
        assert!(!can_start_action(&disabled, None, "check"));
        assert!(!can_start_action(&disabled, None, "periodic-check"));
    }

    #[test]
    fn standard_mode_allows_user_actions_to_preempt_periodic_check() {
        let standard = make_test_config(true, false);
        assert!(can_start_action(&standard, None, "periodic-check"));
        assert!(can_start_action(&standard, Some("periodic-check"), "check"));
        assert!(can_start_action(&standard, Some("periodic-check"), "download"));
        assert!(can_start_action(&standard, Some("periodic-check"), "apply"));

        // Periodic check never overlaps with any active action.
        assert!(!can_start_action(&standard, Some("periodic-check"), "periodic-check"));
        assert!(!can_start_action(&standard, Some("check"), "periodic-check"));
        assert!(!can_start_action(&standard, Some("download"), "periodic-check"));
        assert!(!can_start_action(&standard, Some("apply"), "periodic-check"));
    }

    #[test]
    fn skips_periodic_redownload_only_for_same_antivirus_blocked_version() {
        let config = make_test_config(true, false);
        let blocked = build_status_snapshot(
            &config,
            ResourceUpdateFields {
                phase: "error",
                message: "Blocked".to_string(),
                reason: REASON_ANTIVIRUS_BLOCKED.to_string(),
                available_version: Some("0.3.23".to_string()),
                pending_version: None,
                release_notes: None,
                release_url: None,
                release_date: None,
                download_percent: None,
                transferred_bytes: None,
                total_bytes: None,
                last_checked_at: Some(1000),
                last_applied_at: None,
                last_error: Some("os error 225".to_string()),
            },
        );

        assert!(should_skip_periodic_antivirus_retry(
            CheckMode::Periodic,
            &blocked,
            "v0.3.23"
        ));
        assert!(!should_skip_periodic_antivirus_retry(
            CheckMode::Periodic,
            &blocked,
            "0.3.24"
        ));
        assert!(!should_skip_periodic_antivirus_retry(
            CheckMode::Interactive,
            &blocked,
            "0.3.23"
        ));
    }

    #[test]
    fn periodic_wait_respects_interval_and_wakes_immediately_on_stop() {
        assert_eq!(AUTO_CHECK_INTERVAL, Duration::from_secs(3600));

        let stop = Arc::new((Mutex::new(false), Condvar::new()));
        let elapsed_result = wait_interval_or_stop(&stop, Duration::from_millis(25));
        assert!(!elapsed_result);

        let stop_signal = Arc::clone(&stop);
        let started = Instant::now();
        let handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            let (lock, condvar) = &*stop_signal;
            *lock.lock().unwrap() = true;
            condvar.notify_all();
        });
        let stopped_result = wait_interval_or_stop(&stop, Duration::from_secs(5));
        handle.join().unwrap();

        assert!(stopped_result);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "shutdown signal must wake periodic updater promptly"
        );
    }

    #[test]
    fn resolves_auto_apply_on_next_start_safely_across_modes() {
        // Portable mode never auto-runs the NSIS installer, even with env override.
        assert!(!resolve_auto_apply_on_next_start(true, false, None));
        assert!(!resolve_auto_apply_on_next_start(true, false, Some("1")));

        // Standard installed release build enables auto-apply on next start by default.
        assert!(resolve_auto_apply_on_next_start(false, false, None));
        assert!(!resolve_auto_apply_on_next_start(false, false, Some("0")));

        // Debug/dev build defaults to false unless explicitly opted in.
        assert!(!resolve_auto_apply_on_next_start(false, true, None));
        assert!(resolve_auto_apply_on_next_start(false, true, Some("true")));
    }

    #[test]
    fn builds_passive_nsis_args_matching_tauri_updater() {
        assert_eq!(
            build_passive_nsis_args(&[], None),
            OsString::from("/P /R /UPDATE /ARGS")
        );
        assert_eq!(
            build_passive_nsis_args(
                &[
                    OsString::from("--flag"),
                    OsString::from("path with spaces"),
                    OsString::from("/switch"),
                ],
                None
            ),
            OsString::from("/P /R /UPDATE /ARGS --flag \"path with spaces\" \"/switch\"")
        );
        assert_eq!(
            build_passive_nsis_args(
                &[OsString::from("--mode"), OsString::from("fast")],
                Some(Path::new(r"C:\Program Files\BoomFlow\"))
            ),
            OsString::from(
                r"/P /R /UPDATE /BF_ELEVATED /ARGS --mode fast /D=C:\Program Files\BoomFlow"
            )
        );
    }

    #[test]
    fn strips_extended_prefix_and_classifies_elevation_probe_errors() {
        assert_eq!(
            strip_extended_path_prefix_for_nsis(Path::new(r"\\?\C:\Program Files\BoomFlow")),
            PathBuf::from(r"C:\Program Files\BoomFlow")
        );
        assert_eq!(
            strip_extended_path_prefix_for_nsis(Path::new(r"\\?\UNC\server\share\BoomFlow")),
            PathBuf::from(r"\\?\UNC\server\share\BoomFlow")
        );
        assert!(is_permission_denied_io_error(&io::Error::from_raw_os_error(
            WIN_ERROR_ACCESS_DENIED
        )));
        assert!(!is_permission_denied_io_error(&io::Error::from_raw_os_error(32)));
        assert!(is_uac_cancelled_io_error(&io::Error::from_raw_os_error(
            WIN_ERROR_CANCELLED
        )));
        assert!(!is_uac_cancelled_io_error(&io::Error::from_raw_os_error(
            WIN_ERROR_ACCESS_DENIED
        )));

        // Writable user install directory (even with read-only OLB) must not require UAC elevation.
        let dir = env::temp_dir().join(format!("boomflow-ota-perm-test-{}", uuid::Uuid::new_v4()));
        let capture_dir = dir.join("Cadence").join("capture");
        fs::create_dir_all(&capture_dir).expect("create test dirs");
        let bridge_exe = dir.join("Cadence").join("boomflow_bridge_server.exe");
        let offpage_olb = capture_dir.join("OFF-PAGE.OLB");
        fs::write(&bridge_exe, b"stub").expect("write bridge stub");
        fs::write(&offpage_olb, b"stub").expect("write olb stub");
        assert!(!install_dir_requires_elevation(&dir));

        let mut ro_perms = fs::metadata(&offpage_olb).unwrap().permissions();
        ro_perms.set_readonly(true);
        fs::set_permissions(&offpage_olb, ro_perms).expect("set readonly");
        assert!(!install_dir_requires_elevation(&dir));

        let mut rw_perms = fs::metadata(&offpage_olb).unwrap().permissions();
        rw_perms.set_readonly(false);
        fs::set_permissions(&offpage_olb, rw_perms).expect("clear readonly");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_raw_exe_and_zip_installers_and_rejects_invalid_bytes() {
        let pe_bytes = b"MZ\x90\x00fake-nsis-payload";
        let (exe_path, temp_dir) =
            extract_windows_installer_from_bytes("0.3.23", pe_bytes).expect("extract raw exe");
        assert!(exe_path.is_file());
        assert_eq!(fs::read(&exe_path).unwrap(), pe_bytes);
        let _ = fs::remove_dir_all(&temp_dir);

        let mut zip_buf = Vec::new();
        {
            use std::io::Write;
            let mut writer = zip::ZipWriter::new(io::Cursor::new(&mut zip_buf));
            let opts = zip::write::SimpleFileOptions::default();
            writer.start_file("nested/BoomFlow_setup.exe", opts).unwrap();
            writer.write_all(pe_bytes).unwrap();
            writer.finish().unwrap();
        }
        let (zip_exe_path, zip_temp_dir) =
            extract_windows_installer_from_bytes("0.3.23", &zip_buf).expect("extract zip exe");
        assert!(zip_exe_path.is_file());
        assert_eq!(
            zip_exe_path.file_name().and_then(|n| n.to_str()),
            Some("BoomFlow_setup.exe")
        );
        assert_eq!(fs::read(&zip_exe_path).unwrap(), pe_bytes);
        let _ = fs::remove_dir_all(&zip_temp_dir);

        assert!(extract_windows_installer_from_bytes("0.3.23", b"not-an-installer").is_err());
    }

    #[test]
    fn verifies_pending_update_version_hash_and_minisign_before_startup_auto_apply() {
        use base64::Engine;

        let pubkey_raw = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
        let sig_raw = concat!(
            "untrusted comment: signature from minisign secret key\n",
            "RUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\n",
            "trusted comment: timestamp:1556193335\tfile:test\n",
            "y/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg=="
        );
        let pubkey_b64 = base64::engine::general_purpose::STANDARD.encode(pubkey_raw);
        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig_raw);
        let payload = b"test";

        let dir = env::temp_dir().join(format!(
            "boomflow-ota-auto-apply-test-{}",
            uuid::Uuid::new_v4()
        ));
        let file_path = dir.join("pending_update.bin");
        let meta_path = meta_path_for(&file_path);

        assert!(matches!(
            load_verified_pending_update_for_auto_apply(&file_path, &meta_path, "0.3.22", &pubkey_b64),
            PendingAutoApplyLoad::NonePending
        ));

        save_pending_update_files(&file_path, &meta_path, "0.3.23", &sig_b64, payload)
            .expect("save pending");

        // Valid newer version + matching sha256 + valid minisign signature -> Ready.
        match load_verified_pending_update_for_auto_apply(
            &file_path,
            &meta_path,
            "0.3.22",
            &pubkey_b64,
        ) {
            PendingAutoApplyLoad::Ready { version, bytes } => {
                assert_eq!(version, "0.3.23");
                assert_eq!(bytes, payload);
            }
            other => panic!("expected Ready, got {other:?}"),
        }

        // Same or older cached version -> InvalidOrStale (never downgrades or loops).
        assert!(matches!(
            load_verified_pending_update_for_auto_apply(
                &file_path,
                &meta_path,
                "0.3.23",
                &pubkey_b64
            ),
            PendingAutoApplyLoad::InvalidOrStale(_)
        ));
        assert!(matches!(
            load_verified_pending_update_for_auto_apply(
                &file_path,
                &meta_path,
                "0.3.24",
                &pubkey_b64
            ),
            PendingAutoApplyLoad::InvalidOrStale(_)
        ));

        // Tampered payload with recomputed sha256 still fails minisign signature check.
        save_pending_update_files(&file_path, &meta_path, "0.3.23", &sig_b64, b"Test")
            .expect("save tampered");
        assert!(matches!(
            load_verified_pending_update_for_auto_apply(
                &file_path,
                &meta_path,
                "0.3.22",
                &pubkey_b64
            ),
            PendingAutoApplyLoad::InvalidOrStale(_)
        ));

        cleanup_pending_update_paths(&file_path);
        let _ = fs::remove_dir_all(&dir);
    }
}
