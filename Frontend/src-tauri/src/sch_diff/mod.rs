//! OrCAD Capture Schematic Diff (`sch_diff`) Tauri commands & in-memory parse cache.
//!
//! Works 100% offline with zero external runtime dependencies (pure Rust CFBF + DSN binary parser),
//! and integrates seamlessly with BoomFlow's live OrCAD Capture bridge for one-click loading
//! and schematic click-to-locate.

pub mod diff;
pub mod dsn;
pub mod model;
pub mod olb;
pub mod reader;

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};

use tauri::State;

use crate::{
    error::{CommandError, CommandResult},
    util::run_blocking_command,
};

pub use model::*;

const MAX_CACHED_DESIGNS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    path_lower: String,
    size: u64,
    mtime_ms: u64,
    variant: String,
}

#[derive(Clone)]
pub struct SchDiffState {
    cache: Arc<Mutex<HashMap<CacheKey, SchDesignDocument>>>,
}

impl Default for SchDiffState {
    fn default() -> Self {
        Self::new()
    }
}

impl SchDiffState {
    pub fn new() -> Self {
        Self {
            cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn load_or_parse(
        &self,
        path_str: &str,
        password: Option<&str>,
        variant: Option<&str>,
        force: bool,
    ) -> Result<SchDesignDocument, CommandError> {
        let trimmed = path_str.trim();
        if trimmed.is_empty() {
            return Err(CommandError::new(
                "SCH_DIFF_INVALID_PATH",
                "请先选择有效的 .DSN 原理图文件。",
                String::new(),
            ));
        }
        let path = PathBuf::from(trimmed);
        let meta = fs::metadata(&path).map_err(|err| {
            CommandError::new(
                "SCH_DIFF_FILE_NOT_FOUND",
                format!("无法访问原理图文件: {}", path.display()),
                err.to_string(),
            )
        })?;
        let size = meta.len();
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let key = CacheKey {
            path_lower: path.to_string_lossy().to_ascii_lowercase(),
            size,
            mtime_ms,
            variant: variant.unwrap_or("").trim().to_ascii_lowercase(),
        };

        if !force {
            if let Ok(guard) = self.cache.lock() {
                if let Some(cached) = guard.get(&key) {
                    return Ok(cached.clone());
                }
            }
        }

        let doc = dsn::parse_dsn_file(&path, password, variant).map_err(|msg| {
            if let Some(rest) = msg.strip_prefix("DSN_PASSWORD_REQUIRED:") {
                CommandError::new("DSN_PASSWORD_REQUIRED", rest, String::new())
            } else if let Some(rest) = msg.strip_prefix("DSN_PASSWORD_INVALID:") {
                CommandError::new("DSN_PASSWORD_INVALID", rest, String::new())
            } else {
                CommandError::new("SCH_DIFF_PARSE_FAILED", msg, String::new())
            }
        })?;

        if let Ok(mut guard) = self.cache.lock() {
            if guard.len() >= MAX_CACHED_DESIGNS {
                guard.clear();
            }
            guard.insert(key, doc.clone());
        }

        Ok(doc)
    }

    pub fn clear_cache(&self) -> u32 {
        if let Ok(mut guard) = self.cache.lock() {
            let n = guard.len() as u32;
            guard.clear();
            n
        } else {
            0
        }
    }
}

fn collect_dsn_files(
    dir: &Path,
    include_subdirs: bool,
    depth: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<SchDiffFileItem>,
) {
    if depth > 6 || out.len() >= 500 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if include_subdirs {
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if matches!(
                    name.as_str(),
                    ".git" | "node_modules" | "target" | "backup" | "indesign" | "allegro"
                ) {
                    continue;
                }
                collect_dsn_files(&path, true, depth + 1, seen, out);
            }
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if ext != "dsn" {
            continue;
        }
        let full = path.to_string_lossy().to_string();
        let key = full.to_ascii_lowercase();
        if !seen.insert(key.clone()) {
            continue;
        }
        let meta = fs::metadata(&path).ok();
        let size_bytes = meta.as_ref().map(|m| m.len() as f64).unwrap_or(0.0);
        let modified_ms = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as f64)
            .unwrap_or(0.0);
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let parent = path
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        out.push(SchDiffFileItem {
            id: key,
            name,
            path: full,
            dir: parent,
            size_bytes,
            modified_ms,
        });
    }
}

// =============================================================================
// Tauri Commands
// =============================================================================

#[tauri::command]
pub async fn sch_diff_scan_dirs(
    payload: SchDiffScanDirsPayload,
) -> CommandResult<SchDiffScanDirsResult> {
    run_blocking_command(move || {
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for dir_str in payload.dirs {
            let trimmed = dir_str.trim();
            if trimmed.is_empty() {
                continue;
            }
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                collect_dsn_files(&p, payload.include_subdirs, 0, &mut seen, &mut items);
            }
        }
        items.sort_by(|a, b| {
            b.modified_ms
                .total_cmp(&a.modified_ms)
                .then_with(|| dsn::natural_cmp(&a.name, &b.name))
        });
        Ok(SchDiffScanDirsResult { items })
    })
    .await
}

#[tauri::command]
pub async fn sch_diff_load_design(
    state: State<'_, SchDiffState>,
    payload: SchDiffLoadPayload,
) -> CommandResult<SchDesignDocument> {
    let state_clone = state.inner().clone();
    run_blocking_command(move || {
        state_clone.load_or_parse(
            &payload.path,
            payload.password.as_deref(),
            payload.variant.as_deref(),
            payload.force,
        )
    })
    .await
}

#[tauri::command]
pub async fn sch_diff_compare(
    state: State<'_, SchDiffState>,
    payload: SchDiffComparePayload,
) -> CommandResult<SchDiffResult> {
    let state_clone = state.inner().clone();
    run_blocking_command(move || {
        let doc_a = state_clone.load_or_parse(
            &payload.path_a,
            payload.password_a.as_deref(),
            payload.variant_a.as_deref(),
            payload.force,
        )?;
        let doc_b = state_clone.load_or_parse(
            &payload.path_b,
            payload.password_b.as_deref(),
            payload.variant_b.as_deref(),
            payload.force,
        )?;
        Ok(diff::compute_sch_diff(doc_a, doc_b, payload.enable_near_rename))
    })
    .await
}

#[tauri::command]
pub async fn sch_diff_clear_cache(state: State<'_, SchDiffState>) -> CommandResult<u32> {
    Ok(state.clear_cache())
}

// =============================================================================
// Unit & Integration Tests (including optional external .DSN verification)
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_real_dsn_parse_and_diff() {
        let Ok(sample_env) = std::env::var("BOOMFLOW_SCH_DIFF_SAMPLE_DSN") else {
            return;
        };
        let sample = Path::new(&sample_env);
        if !sample.exists() {
            return;
        }
        let doc_a = dsn::parse_dsn_file(sample, None, None).expect("parse sample DSN");
        assert!(doc_a.page_count > 0, "expected schematic pages");
        assert!(doc_a.component_count > 50, "expected components, got {}", doc_a.component_count);
        assert!(doc_a.net_count > 50, "expected nets, got {}", doc_a.net_count);

        println!(
            "Parsed {} v{} in {:.1}ms: {} pages, {} components, {} nets, {} symbols, {} warnings",
            doc_a.design_name,
            doc_a.format_version,
            doc_a.elapsed_ms,
            doc_a.page_count,
            doc_a.component_count,
            doc_a.net_count,
            doc_a.symbols.len(),
            doc_a.parse_warnings.len()
        );
        for w in &doc_a.parse_warnings {
            println!("  WARN: {w}");
        }
        for pg in doc_a.pages.iter().take(5) {
            println!(
                "  Page '{}': {}x{}, {} parts, {} wires, {} conns, {} aliases, {} gfx",
                pg.name,
                pg.width,
                pg.height,
                pg.parts.len(),
                pg.wires.len(),
                pg.connectors.len(),
                pg.aliases.len(),
                pg.graphics.len()
            );
        }

        // Self-diff should show 0 changes
        let self_diff = diff::compute_sch_diff(doc_a.clone(), doc_a.clone(), true);
        assert_eq!(self_diff.counts.comp_added, 0);
        assert_eq!(self_diff.counts.comp_removed, 0);
        assert_eq!(self_diff.counts.comp_modified, 0);
        assert_eq!(self_diff.counts.comp_cosmetic, 0);
        assert_eq!(self_diff.counts.net_added, 0);
        assert_eq!(self_diff.counts.net_removed, 0);
        assert_eq!(self_diff.counts.net_modified, 0);
        assert_eq!(self_diff.counts.net_renamed, 0);
        assert_eq!(self_diff.counts.net_n_drift, 0);

        // Synthetic mutation diff: change a component Value, add a component, rename an N-net, rename a real net
        let mut doc_b = doc_a.clone();
        if let Some(c) = doc_b.components.first_mut() {
            c.value = format!("{}_MOD", c.value);
        }
        if doc_b.components.len() > 2 {
            doc_b.components.remove(1);
        }
        // Simulate N-number drift on first generated net
        if let Some(n) = doc_b.nets.iter_mut().find(|n| n.is_generated) {
            let old = n.name.clone();
            n.name = "N99999".to_string();
            for c in &mut doc_b.components {
                for p in &mut c.pins {
                    if p.net == old {
                        p.net = "N99999".to_string();
                    }
                }
            }
        }
        // Simulate real net rename on a named net
        if let Some(n) = doc_b.nets.iter_mut().find(|n| !n.is_generated && n.pins.len() >= 2) {
            let old = n.name.clone();
            let new_name = format!("{old}_RENAMED");
            n.name = new_name.clone();
            for c in &mut doc_b.components {
                for p in &mut c.pins {
                    if p.net == old {
                        p.net = new_name.clone();
                    }
                }
            }
        }

        let mut_diff = diff::compute_sch_diff(doc_a, doc_b, true);
        assert_eq!(mut_diff.counts.comp_modified, 1, "expected 1 value-modified component");
        assert_eq!(mut_diff.counts.comp_removed, 1, "expected 1 removed component");
        assert!(mut_diff.counts.net_n_drift >= 1 || mut_diff.counts.net_renamed >= 1);
        println!(
            "Mutated diff in {:.1}ms: comp (+{} -{} ~{} cos:{}) net (+{} -{} ~{} ren:{} drift:{} approx:{})",
            mut_diff.elapsed_ms,
            mut_diff.counts.comp_added,
            mut_diff.counts.comp_removed,
            mut_diff.counts.comp_modified,
            mut_diff.counts.comp_cosmetic,
            mut_diff.counts.net_added,
            mut_diff.counts.net_removed,
            mut_diff.counts.net_modified,
            mut_diff.counts.net_renamed,
            mut_diff.counts.net_n_drift,
            mut_diff.counts.net_renamed_approx
        );
    }
}
