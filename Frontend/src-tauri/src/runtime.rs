//! Built-in runtime module lifecycle registry (setup in order, shutdown in LIFO order).
//!
//! Inspired by reversible-effect lifecycle composition: every stateful subsystem
//! registers once in `lib.rs` so startup recovery and graceful teardown stay centralized
//! and predictable as new subsystems are added.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
    thread,
    time::Duration,
};

use tauri::{AppHandle, Manager};

use crate::{footprint_hub, lcsc, resource_update};

const DEFAULT_SHUTDOWN_BUDGET: Duration = Duration::from_millis(1_600);
const FOOTPRINT_WORKER_EXIT_BUDGET: Duration = Duration::from_millis(750);

pub trait RuntimeModule: Send + Sync {
    fn name(&self) -> &'static str;

    fn on_setup(&self, _app: &AppHandle) -> Result<(), String> {
        Ok(())
    }

    fn on_shutdown(&self, _app: &AppHandle) {}
}

fn run_with_budget<F>(thread_name: &str, budget: Duration, task: F) -> bool
where
    F: FnOnce() + Send + 'static,
{
    let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
    let spawned = thread::Builder::new()
        .name(thread_name.into())
        .spawn(move || {
            task();
            let _ = done_tx.send(());
        });

    match spawned {
        Ok(_) => done_rx.recv_timeout(budget).is_ok(),
        Err(err) => {
            log::warn!("[runtime] failed to spawn '{}' thread: {}", thread_name, err);
            false
        }
    }
}

#[derive(Default)]
pub struct RuntimeRegistry {
    modules: Mutex<Vec<Box<dyn RuntimeModule>>>,
    shutdown_started: AtomicBool,
}

impl RuntimeRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, module: impl RuntimeModule + 'static) {
        if let Ok(mut guard) = self.modules.lock() {
            guard.push(Box::new(module));
        }
    }

    pub fn setup_all(&self, app: &AppHandle) {
        if let Ok(guard) = self.modules.lock() {
            for module in guard.iter() {
                if let Err(err) = module.on_setup(app) {
                    log::error!(
                        "[runtime] module '{}' setup failed: {}",
                        module.name(),
                        err
                    );
                }
            }
        }
    }

    /// Runs `on_shutdown` for every registered module in LIFO order, at most once.
    ///
    /// Executes on a dedicated teardown thread with an overall wall-clock budget so a wedged
    /// third-party bridge or mutex can never trap the main thread and leave a zombie process.
    pub fn shutdown_all(&self, app: &AppHandle) -> bool {
        self.shutdown_all_bounded(app, DEFAULT_SHUTDOWN_BUDGET)
    }

    pub fn shutdown_all_bounded(&self, app: &AppHandle, budget: Duration) -> bool {
        if self.shutdown_started.swap(true, Ordering::SeqCst) {
            return true;
        }
        let modules = match self.modules.lock() {
            Ok(mut guard) => std::mem::take(&mut *guard),
            Err(poisoned) => std::mem::take(&mut *poisoned.into_inner()),
        };
        if modules.is_empty() {
            return true;
        }

        let app_clone = app.clone();
        let completed = run_with_budget("boomflow-shutdown", budget, move || {
            for module in modules.into_iter().rev() {
                log::info!("[runtime] shutting down module '{}'", module.name());
                module.on_shutdown(&app_clone);
            }
        });
        if !completed {
            log::warn!(
                "[runtime] shutdown_all exceeded {:?} budget; proceeding with exit",
                budget
            );
        }
        completed
    }
}

pub struct AllegroUiGuardModule;

impl RuntimeModule for AllegroUiGuardModule {
    fn name(&self) -> &'static str {
        "allegro-ui-guard"
    }

    fn on_setup(&self, _app: &AppHandle) -> Result<(), String> {
        lcsc::allegro_builder::recover_pending_allegro_ui_state();
        Ok(())
    }
}

pub struct ResourceUpdateModule;

impl RuntimeModule for ResourceUpdateModule {
    fn name(&self) -> &'static str {
        "resource-update"
    }

    fn on_setup(&self, app: &AppHandle) -> Result<(), String> {
        let manager = app.state::<resource_update::ResourceUpdateManager>();
        manager.initialize(app);
        Ok(())
    }

    fn on_shutdown(&self, app: &AppHandle) {
        app.state::<resource_update::ResourceUpdateManager>()
            .shutdown();
    }
}

pub struct FootprintHubModule;

impl RuntimeModule for FootprintHubModule {
    fn name(&self) -> &'static str {
        "footprint-hub"
    }

    fn on_shutdown(&self, app: &AppHandle) {
        app.state::<footprint_hub::FootprintHubState>()
            .shutdown_worker_for_exit(FOOTPRINT_WORKER_EXIT_BUDGET);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct RecordingModule {
        label: &'static str,
    }

    impl RuntimeModule for RecordingModule {
        fn name(&self) -> &'static str {
            self.label
        }
    }

    #[test]
    fn registry_records_registration_and_reverse_order() {
        let registry = RuntimeRegistry::new();
        registry.register(RecordingModule { label: "first" });
        registry.register(RecordingModule { label: "second" });
        registry.register(RecordingModule { label: "third" });

        let guard = registry.modules.lock().unwrap();
        let forward: Vec<&str> = guard.iter().map(|m| m.name()).collect();
        let reverse: Vec<&str> = guard.iter().rev().map(|m| m.name()).collect();
        assert_eq!(forward, vec!["first", "second", "third"]);
        assert_eq!(reverse, vec!["third", "second", "first"]);
    }

    #[test]
    fn bounded_shutdown_returns_promptly_when_task_hangs() {
        let fast = run_with_budget("test-fast-shutdown", Duration::from_millis(200), || {});
        assert!(fast);

        let started = std::time::Instant::now();
        let slow = run_with_budget("test-slow-shutdown", Duration::from_millis(80), || {
            thread::sleep(Duration::from_secs(2));
        });
        assert!(!slow);
        assert!(
            started.elapsed() < Duration::from_millis(400),
            "bounded shutdown must not wait for stalled teardown tasks"
        );
    }
}
