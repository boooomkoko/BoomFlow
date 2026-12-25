//! Reversible-effect session scope manager for interactive EDA workflows.
//!
//! Tracks cleanup callbacks keyed by logical scope ID (for example
//! `"allegro:custom-skill:<form_id>"` or `"capture:session"`). When a session
//! closes, a bridge port switches, a bridge disconnects, or the app exits,
//! matching scopes unwind their registered disposers in LIFO order.

use std::{collections::HashMap, sync::Mutex};

use tauri::{AppHandle, Manager};

use crate::runtime::RuntimeModule;

type Disposer = Box<dyn FnOnce() + Send>;

#[derive(Default)]
pub struct SessionScopeManager {
    scopes: Mutex<HashMap<String, Vec<Disposer>>>,
}

impl SessionScopeManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_cleanup(&self, scope_id: impl Into<String>, disposer: Disposer) {
        if let Ok(mut guard) = self.scopes.lock() {
            guard.entry(scope_id.into()).or_default().push(disposer);
        }
    }

    #[allow(dead_code)]
    pub fn dispose_scope(&self, scope_id: &str) -> usize {
        let disposers = {
            let Ok(mut guard) = self.scopes.lock() else {
                return 0;
            };
            guard.remove(scope_id).unwrap_or_default()
        };
        run_disposers_lifo(disposers)
    }

    pub fn dispose_prefix(&self, prefix: &str) -> usize {
        let collected = {
            let Ok(mut guard) = self.scopes.lock() else {
                return 0;
            };
            let matching_keys: Vec<String> = guard
                .keys()
                .filter(|key| key.starts_with(prefix))
                .cloned()
                .collect();
            let mut all = Vec::new();
            for key in matching_keys {
                if let Some(items) = guard.remove(&key) {
                    all.extend(items);
                }
            }
            all
        };
        run_disposers_lifo(collected)
    }

    pub fn dispose_all(&self) -> usize {
        let collected = {
            let Ok(mut guard) = self.scopes.lock() else {
                return 0;
            };
            let mut all = Vec::new();
            for (_, items) in guard.drain() {
                all.extend(items);
            }
            all
        };
        run_disposers_lifo(collected)
    }

    #[allow(dead_code)]
    pub fn active_scope_count(&self) -> usize {
        self.scopes.lock().map(|g| g.len()).unwrap_or(0)
    }
}

fn run_disposers_lifo(disposers: Vec<Disposer>) -> usize {
    let count = disposers.len();
    for disposer in disposers.into_iter().rev() {
        disposer();
    }
    count
}

pub struct SessionScopeModule;

impl RuntimeModule for SessionScopeModule {
    fn name(&self) -> &'static str {
        "session-scope"
    }

    fn on_shutdown(&self, app: &AppHandle) {
        let disposed = app.state::<SessionScopeManager>().dispose_all();
        if disposed > 0 {
            log::info!("[session-scope] disposed {} active cleanup(s) on exit", disposed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex as StdMutex};

    #[test]
    fn disposes_scope_in_lifo_order_and_is_idempotent() {
        let manager = SessionScopeManager::new();
        let log = Arc::new(StdMutex::new(Vec::<&'static str>::new()));

        let l1 = Arc::clone(&log);
        manager.register_cleanup(
            "allegro:custom-skill:f1",
            Box::new(move || l1.lock().unwrap().push("first")),
        );
        let l2 = Arc::clone(&log);
        manager.register_cleanup(
            "allegro:custom-skill:f1",
            Box::new(move || l2.lock().unwrap().push("second")),
        );

        assert_eq!(manager.active_scope_count(), 1);
        assert_eq!(manager.dispose_scope("allegro:custom-skill:f1"), 2);
        assert_eq!(manager.dispose_scope("allegro:custom-skill:f1"), 0);
        assert_eq!(*log.lock().unwrap(), vec!["second", "first"]);
    }

    #[test]
    fn disposes_matching_prefix_without_affecting_other_hosts() {
        let manager = SessionScopeManager::new();
        let allegro_hits = Arc::new(StdMutex::new(0usize));
        let capture_hits = Arc::new(StdMutex::new(0usize));

        let a = Arc::clone(&allegro_hits);
        manager.register_cleanup(
            "allegro:pick",
            Box::new(move || *a.lock().unwrap() += 1),
        );
        let c = Arc::clone(&capture_hits);
        manager.register_cleanup(
            "capture:session",
            Box::new(move || *c.lock().unwrap() += 1),
        );

        assert_eq!(manager.dispose_prefix("allegro:"), 1);
        assert_eq!(*allegro_hits.lock().unwrap(), 1);
        assert_eq!(*capture_hits.lock().unwrap(), 0);
        assert_eq!(manager.active_scope_count(), 1);
    }
}
