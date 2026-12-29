use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::PluginCoreError;
use crate::manifest::{
    is_windows_reserved_device_name, validate_manifest, Diagnostic, PluginManifest,
    MANIFEST_FILENAME,
};

const PACK_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".bfpm-tmp",
    ".bfpm-preview",
    ".vscode",
    ".cursor",
    ".trae",
];
const PACK_SKIP_FILES: &[&str] = &[
    ".DS_Store",
    "Thumbs.db",
    "AGENTS.md",
    "CLAUDE.md",
    "SKILL.md",
];

/// Hardened unpacking resource & path limits enforced identically by CI, `bfpm`, and BoomFlow client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeUnpackLimits {
    pub max_total_bytes: u64,
    pub max_entries: usize,
    pub max_single_file_bytes: u64,
    pub max_compression_ratio: u64,
    pub max_path_depth: usize,
    pub max_path_len: usize,
}

impl Default for SafeUnpackLimits {
    fn default() -> Self {
        Self {
            max_total_bytes: 50 * 1024 * 1024,      // 50 MiB
            max_entries: 500,                       // 500 entries
            max_single_file_bytes: 20 * 1024 * 1024, // 20 MiB
            max_compression_ratio: 100,             // 100x max inflation ratio
            max_path_depth: 16,                     // max 16 path segments
            max_path_len: 220,                      // max 220 chars
        }
    }
}

/// Result of deterministic `.bfpkg` packing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackSummary {
    pub output_path: String,
    pub package_sha256: String,
    pub file_hashes: BTreeMap<String, String>,
    pub total_bytes: u64,
    pub entry_count: usize,
}

/// Result of safe streaming `.bfpkg` unpacking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpackSummary {
    pub package_sha256: String,
    pub file_hashes: BTreeMap<String, String>,
    pub total_bytes: u64,
    pub entry_count: usize,
}

/// Non-destructive inspection summary of a `.bfpkg` archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectSummary {
    pub package_sha256: String,
    pub total_bytes: u64,
    pub entry_count: usize,
    pub file_hashes: BTreeMap<String, String>,
    pub manifest: Option<PluginManifest>,
    pub manifest_diagnostics: Vec<Diagnostic>,
}

/// Compute lowercase hex SHA-256 of a file using streaming reads.
pub fn compute_file_sha256(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// Verify a `minisign` signature over `data` (accepts either raw minisign text or base64-encoded text).
pub fn verify_minisign_signature(
    data: &[u8],
    public_key_str: &str,
    signature_str: &str,
) -> Result<(), PluginCoreError> {
    let decoded_pk_text = decode_maybe_base64_minisign(public_key_str, "RW")?;
    let decoded_sig_text = decode_maybe_base64_minisign(signature_str, "untrusted comment:")?;

    let public_key = minisign_verify::PublicKey::decode(&decoded_pk_text).map_err(|e| {
        PluginCoreError::SignatureInvalid {
            message: format!("invalid minisign public key: {}", e),
        }
    })?;
    let signature = minisign_verify::Signature::decode(&decoded_sig_text).map_err(|e| {
        PluginCoreError::SignatureInvalid {
            message: format!("invalid minisign signature: {}", e),
        }
    })?;

    public_key
        .verify(data, &signature, true)
        .map_err(|e| PluginCoreError::SignatureInvalid {
            message: format!("minisign signature verification failed: {}", e),
        })
}

fn decode_maybe_base64_minisign(raw: &str, raw_hint: &str) -> Result<String, PluginCoreError> {
    let trimmed = raw.trim();
    if trimmed.contains("untrusted comment:") || trimmed.starts_with(raw_hint) {
        return Ok(trimmed.to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| PluginCoreError::SignatureInvalid {
            message: format!("invalid base64 encoding: {}", e),
        })?;
    String::from_utf8(bytes).map_err(|e| PluginCoreError::SignatureInvalid {
        message: format!("decoded minisign text is not valid UTF-8: {}", e),
    })
}

/// Validate a single archive entry path against Zip Slip, Windows ADS, reserved device names,
/// trailing dot/space, path length, and depth limits.
fn validate_archive_entry_path(
    raw_name: &str,
    is_dir: bool,
    limits: &SafeUnpackLimits,
) -> Result<String, PluginCoreError> {
    if raw_name.is_empty() {
        return Err(PluginCoreError::UnsafePath {
            path: raw_name.to_string(),
            reason: "empty archive entry name".to_string(),
        });
    }
    if raw_name.len() > limits.max_path_len {
        return Err(PluginCoreError::ArchiveLimitExceeded {
            limit: "max_path_len".to_string(),
            detail: format!(
                "path '{}' length {} exceeds limit {}",
                raw_name,
                raw_name.len(),
                limits.max_path_len
            ),
        });
    }
    if raw_name.chars().any(|c| c == '\0' || (c as u32) < 0x20) {
        return Err(PluginCoreError::UnsafePath {
            path: raw_name.to_string(),
            reason: "contains NUL or ASCII control characters".to_string(),
        });
    }
    if raw_name.starts_with('/') || raw_name.starts_with('\\') {
        return Err(PluginCoreError::UnsafePath {
            path: raw_name.to_string(),
            reason: "absolute path or UNC path is forbidden".to_string(),
        });
    }
    if raw_name.contains('\\') {
        return Err(PluginCoreError::UnsafePath {
            path: raw_name.to_string(),
            reason: "backslash separator is forbidden in .bfpkg archive paths".to_string(),
        });
    }
    if raw_name.contains(':') {
        return Err(PluginCoreError::UnsafePath {
            path: raw_name.to_string(),
            reason: "colon (drive letter or Windows Alternate Data Stream) is forbidden".to_string(),
        });
    }

    let trimmed = if is_dir {
        raw_name.trim_end_matches('/')
    } else {
        raw_name
    };
    if trimmed.is_empty() {
        return Err(PluginCoreError::UnsafePath {
            path: raw_name.to_string(),
            reason: "empty normalized path".to_string(),
        });
    }

    let segments: Vec<&str> = trimmed.split('/').collect();
    if segments.len() > limits.max_path_depth {
        return Err(PluginCoreError::ArchiveLimitExceeded {
            limit: "max_path_depth".to_string(),
            detail: format!(
                "path '{}' depth {} exceeds limit {}",
                raw_name,
                segments.len(),
                limits.max_path_depth
            ),
        });
    }

    for seg in &segments {
        if seg.is_empty() {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name.to_string(),
                reason: "empty path segment (double slash)".to_string(),
            });
        }
        if *seg == "." || *seg == ".." {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name.to_string(),
                reason: "path traversal segment ('.' / '..') is forbidden".to_string(),
            });
        }
        if seg.ends_with('.') || seg.ends_with(' ') {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name.to_string(),
                reason: format!("segment '{}' has forbidden trailing dot or space", seg),
            });
        }
        if is_windows_reserved_device_name(seg) {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name.to_string(),
                reason: format!("segment '{}' is a Windows reserved device name", seg),
            });
        }
    }

    Ok(trimmed.to_string())
}

/// Deterministically pack a plugin directory into a `.bfpkg` ZIP archive.
///
/// Entries are sorted lexicographically with fixed ZIP timestamps and permissions so identical
/// plugin source trees yield identical SHA-256 digests across builds.
pub fn pack_plugin_dir(src_dir: &Path, out_bfpkg: &Path) -> Result<PackSummary, PluginCoreError> {
    if !src_dir.is_dir() {
        return Err(PluginCoreError::InvalidArgument {
            message: format!("source directory does not exist: {}", src_dir.display()),
        });
    }

    if let Some(parent) = out_bfpkg.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| {
                PluginCoreError::io_err(format!("creating parent dir {}", parent.display()), e)
            })?;
        }
    }

    let canon_src = fs::canonicalize(src_dir)
        .map_err(|e| PluginCoreError::io_err(format!("canonicalize {}", src_dir.display()), e))?;
    let canon_out = out_bfpkg
        .parent()
        .and_then(|p| fs::canonicalize(p).ok())
        .map(|p| p.join(out_bfpkg.file_name().unwrap_or_default()));

    let limits = SafeUnpackLimits::default();
    let mut entries: BTreeMap<String, PathBuf> = BTreeMap::new();
    collect_pack_entries(&canon_src, &canon_src, canon_out.as_deref(), &limits, &mut entries)?;

    if entries.len() > limits.max_entries {
        return Err(PluginCoreError::ArchiveLimitExceeded {
            limit: "max_entries".to_string(),
            detail: format!(
                "source contains {} files, exceeding limit {}",
                entries.len(),
                limits.max_entries
            ),
        });
    }

    // Check case-folding & file/dir collisions before writing
    let mut seen_files_ci: HashMap<String, String> = HashMap::new();
    let mut seen_dirs_ci: HashMap<String, String> = HashMap::new();
    for rel in entries.keys() {
        register_file_collision_checks(rel, &mut seen_files_ci, &mut seen_dirs_ci)?;
    }

    let out_file = File::create(out_bfpkg)
        .map_err(|e| PluginCoreError::io_err(format!("creating {}", out_bfpkg.display()), e))?;
    let mut zip_writer = ZipWriter::new(out_file);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .last_modified_time(zip::DateTime::default())
        .unix_permissions(0o644);

    let mut file_hashes: BTreeMap<String, String> = BTreeMap::new();
    let mut total_bytes: u64 = 0;

    for (rel, full_path) in &entries {
        zip_writer
            .start_file(rel, options)
            .map_err(|e| PluginCoreError::ZipArchive {
                message: format!("failed starting zip entry '{}': {}", rel, e),
            })?;

        let mut f = File::open(full_path)
            .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 8192];
        let mut file_bytes: u64 = 0;

        loop {
            let n = f
                .read(&mut buf)
                .map_err(|e| PluginCoreError::io_err(format!("reading {}", rel), e))?;
            if n == 0 {
                break;
            }
            file_bytes = file_bytes.saturating_add(n as u64);
            if file_bytes > limits.max_single_file_bytes {
                return Err(PluginCoreError::ArchiveLimitExceeded {
                    limit: "max_single_file_bytes".to_string(),
                    detail: format!(
                        "file '{}' exceeds max_single_file_bytes ({})",
                        rel, limits.max_single_file_bytes
                    ),
                });
            }
            total_bytes = total_bytes.saturating_add(n as u64);
            if total_bytes > limits.max_total_bytes {
                return Err(PluginCoreError::ArchiveLimitExceeded {
                    limit: "max_total_bytes".to_string(),
                    detail: format!(
                        "total size exceeds max_total_bytes ({})",
                        limits.max_total_bytes
                    ),
                });
            }
            hasher.update(&buf[..n]);
            zip_writer
                .write_all(&buf[..n])
                .map_err(|e| PluginCoreError::io_err(format!("writing zip entry {}", rel), e))?;
        }

        file_hashes.insert(rel.clone(), hex::encode(hasher.finalize()));
    }

    let mut finished = zip_writer.finish().map_err(|e| PluginCoreError::ZipArchive {
        message: format!("failed finalizing .bfpkg archive: {}", e),
    })?;
    finished
        .flush()
        .map_err(|e| PluginCoreError::io_err("flushing .bfpkg archive", e))?;
    drop(finished);

    let package_sha256 = compute_file_sha256(out_bfpkg)
        .map_err(|e| PluginCoreError::io_err(format!("hashing {}", out_bfpkg.display()), e))?;

    Ok(PackSummary {
        output_path: out_bfpkg.to_string_lossy().to_string(),
        package_sha256,
        entry_count: file_hashes.len(),
        file_hashes,
        total_bytes,
    })
}

fn collect_pack_entries(
    root: &Path,
    dir: &Path,
    skip_out: Option<&Path>,
    limits: &SafeUnpackLimits,
    out: &mut BTreeMap<String, PathBuf>,
) -> Result<(), PluginCoreError> {
    let mut read_entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| PluginCoreError::io_err(format!("reading dir {}", dir.display()), e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| PluginCoreError::io_err(format!("iterating dir {}", dir.display()), e))?;
    read_entries.sort_by_key(|e| e.file_name());

    for entry in read_entries {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();

        if let Some(skip) = skip_out {
            if path == skip {
                continue;
            }
        }

        let meta = fs::symlink_metadata(&path)
            .map_err(|e| PluginCoreError::io_err(format!("stat {}", path.display()), e))?;

        if meta.file_type().is_symlink() {
            return Err(PluginCoreError::UnsafePath {
                path: path.to_string_lossy().to_string(),
                reason: "symlinks are forbidden in .bfpkg packages".to_string(),
            });
        }

        if meta.is_dir() {
            if PACK_SKIP_DIRS.contains(&name_str.as_ref()) {
                continue;
            }
            collect_pack_entries(root, &path, skip_out, limits, out)?;
        } else if meta.is_file() {
            if PACK_SKIP_FILES.contains(&name_str.as_ref()) || name_str.ends_with(".bfpkg") {
                continue;
            }
            let rel = path
                .strip_prefix(root)
                .map_err(|e| PluginCoreError::InvalidArgument {
                    message: format!("strip_prefix failed: {}", e),
                })?
                .to_string_lossy()
                .replace('\\', "/");
            let normalized = validate_archive_entry_path(&rel, false, limits)?;
            out.insert(normalized, path);
        }
    }
    Ok(())
}

fn register_dir_collision_checks(
    norm_dir: &str,
    seen_files_ci: &HashMap<String, String>,
    seen_dirs_ci: &mut HashMap<String, String>,
) -> Result<(), PluginCoreError> {
    let mut prefix = String::new();
    for seg in norm_dir.split('/') {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        let lower = prefix.to_lowercase();
        if let Some(existing) = seen_files_ci.get(&lower) {
            return Err(PluginCoreError::ArchiveCollision {
                path: norm_dir.to_string(),
                existing: existing.clone(),
            });
        }
        seen_dirs_ci.entry(lower).or_insert_with(|| prefix.clone());
    }
    Ok(())
}

fn register_file_collision_checks(
    norm_file: &str,
    seen_files_ci: &mut HashMap<String, String>,
    seen_dirs_ci: &mut HashMap<String, String>,
) -> Result<(), PluginCoreError> {
    if let Some((parent, _)) = norm_file.rsplit_once('/') {
        register_dir_collision_checks(parent, seen_files_ci, seen_dirs_ci)?;
    }
    let lower = norm_file.to_lowercase();
    if let Some(existing) = seen_files_ci.get(&lower) {
        return Err(PluginCoreError::ArchiveCollision {
            path: norm_file.to_string(),
            existing: existing.clone(),
        });
    }
    if let Some(existing) = seen_dirs_ci.get(&lower) {
        return Err(PluginCoreError::ArchiveCollision {
            path: norm_file.to_string(),
            existing: existing.clone(),
        });
    }
    seen_files_ci.insert(lower, norm_file.to_string());
    Ok(())
}

fn check_unix_mode_safety(raw_name: &str, unix_mode: Option<u32>) -> Result<(), PluginCoreError> {
    if let Some(mode) = unix_mode {
        let file_type = mode & 0o170000;
        if file_type == 0o120000 {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name.to_string(),
                reason: "symlink entries (Unix mode 0o120000) are forbidden".to_string(),
            });
        }
        if file_type != 0 && file_type != 0o100000 && file_type != 0o040000 {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name.to_string(),
                reason: format!("unsupported Unix special file mode 0o{:o}", file_type),
            });
        }
    }
    Ok(())
}

fn check_compression_ratio(
    rel: &str,
    written: u64,
    compressed_size: u64,
    limits: &SafeUnpackLimits,
) -> Result<(), PluginCoreError> {
    if written > 1024 {
        let max_allowed = compressed_size
            .max(1)
            .saturating_mul(limits.max_compression_ratio);
        if written > max_allowed {
            return Err(PluginCoreError::ArchiveLimitExceeded {
                limit: "max_compression_ratio".to_string(),
                detail: format!(
                    "entry '{}' inflated to {} bytes from {} compressed bytes (ratio > {}x)",
                    rel, written, compressed_size, limits.max_compression_ratio
                ),
            });
        }
    }
    Ok(())
}

/// Safely unpack a `.bfpkg` ZIP archive into `dest_dir` with hardened streaming checks.
///
/// Enforces:
/// - Entry count, single-file byte limit, total byte limit, compression ratio bomb detection
///   (measured strictly on actual streamed bytes, never trusting ZIP header sizes)
/// - Zip Slip (`..`, leading `/` or `\`, drive letters, UNC, Windows ADS `:`)
/// - Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`)
/// - Trailing dots/spaces, path length & depth bounds
/// - Case-folding collisions and file/directory collisions
/// - Symlink rejection (Unix mode `0o120000`) & encrypted entry rejection
/// - Exclusive file creation (`create_new(true)`) and rollback cleanup on failure
pub fn safe_unpack_bfpkg(
    bfpkg: &Path,
    dest_dir: &Path,
    limits: &SafeUnpackLimits,
) -> Result<UnpackSummary, PluginCoreError> {
    let package_sha256 = compute_file_sha256(bfpkg)
        .map_err(|e| PluginCoreError::io_err(format!("hashing {}", bfpkg.display()), e))?;

    let archive_file = File::open(bfpkg)
        .map_err(|e| PluginCoreError::io_err(format!("opening {}", bfpkg.display()), e))?;
    let mut archive = ZipArchive::new(archive_file).map_err(|e| PluginCoreError::ZipArchive {
        message: format!("failed to open .bfpkg archive: {}", e),
    })?;

    if archive.len() > limits.max_entries {
        return Err(PluginCoreError::ArchiveLimitExceeded {
            limit: "max_entries".to_string(),
            detail: format!(
                "archive contains {} entries, exceeding limit {}",
                archive.len(),
                limits.max_entries
            ),
        });
    }

    // Pass 1: Pre-flight path, mode, encryption, and collision validation before touching dest_dir
    let mut seen_files_ci: HashMap<String, String> = HashMap::new();
    let mut seen_dirs_ci: HashMap<String, String> = HashMap::new();
    let mut planned: Vec<(usize, String, bool, u64)> = Vec::with_capacity(archive.len());

    for idx in 0..archive.len() {
        let entry = archive.by_index_raw(idx).map_err(|e| PluginCoreError::ZipArchive {
            message: format!("failed reading zip header #{}: {}", idx, e),
        })?;
        let raw_name = entry.name().to_string();
        let is_dir = entry.is_dir() || raw_name.ends_with('/');
        if entry.encrypted() {
            return Err(PluginCoreError::ZipArchive {
                message: format!("encrypted zip entry '{}' is forbidden", raw_name),
            });
        }
        if entry.is_symlink() {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name,
                reason: "symlink entries (Unix mode 0o120000) are forbidden".to_string(),
            });
        }
        check_unix_mode_safety(&raw_name, entry.unix_mode())?;
        let normalized = validate_archive_entry_path(&raw_name, is_dir, limits)?;
        if is_dir {
            register_dir_collision_checks(&normalized, &seen_files_ci, &mut seen_dirs_ci)?;
        } else {
            register_file_collision_checks(&normalized, &mut seen_files_ci, &mut seen_dirs_ci)?;
        }
        planned.push((idx, normalized, is_dir, entry.compressed_size()));
    }

    // Ensure destination directory exists
    let created_root = !dest_dir.exists();
    fs::create_dir_all(dest_dir)
        .map_err(|e| PluginCoreError::io_err(format!("creating {}", dest_dir.display()), e))?;

    // Pass 2: Streaming extraction with real byte accounting and rollback on failure
    let mut created_files: Vec<PathBuf> = Vec::new();
    let mut file_hashes: BTreeMap<String, String> = BTreeMap::new();
    let mut total_written: u64 = 0;

    let extract_res: Result<(), PluginCoreError> = (|| {
        let mut buf = [0u8; 8192];
        for (idx, rel, is_dir, compressed_size) in planned {
            let target = dest_dir.join(&rel);
            if is_dir {
                fs::create_dir_all(&target).map_err(|e| {
                    PluginCoreError::io_err(format!("creating dir {}", target.display()), e)
                })?;
                continue;
            }

            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    PluginCoreError::io_err(format!("creating parent {}", parent.display()), e)
                })?;
            }

            let mut entry = archive.by_index(idx).map_err(|e| PluginCoreError::ZipArchive {
                message: format!("failed opening zip entry '{}': {}", rel, e),
            })?;

            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)
                .map_err(|e| {
                    PluginCoreError::io_err(format!("creating file {}", target.display()), e)
                })?;
            created_files.push(target.clone());

            let mut hasher = Sha256::new();
            let mut entry_written: u64 = 0;

            loop {
                let n = entry.read(&mut buf).map_err(|e| {
                    PluginCoreError::io_err(format!("decompressing entry '{}'", rel), e)
                })?;
                if n == 0 {
                    break;
                }
                entry_written = entry_written.saturating_add(n as u64);
                if entry_written > limits.max_single_file_bytes {
                    return Err(PluginCoreError::ArchiveLimitExceeded {
                        limit: "max_single_file_bytes".to_string(),
                        detail: format!(
                            "entry '{}' exceeded max_single_file_bytes ({})",
                            rel, limits.max_single_file_bytes
                        ),
                    });
                }
                total_written = total_written.saturating_add(n as u64);
                if total_written > limits.max_total_bytes {
                    return Err(PluginCoreError::ArchiveLimitExceeded {
                        limit: "max_total_bytes".to_string(),
                        detail: format!(
                            "archive exceeded max_total_bytes ({})",
                            limits.max_total_bytes
                        ),
                    });
                }
                check_compression_ratio(&rel, entry_written, compressed_size, limits)?;

                hasher.update(&buf[..n]);
                out.write_all(&buf[..n]).map_err(|e| {
                    PluginCoreError::io_err(format!("writing {}", target.display()), e)
                })?;
            }

            out.flush()
                .map_err(|e| PluginCoreError::io_err(format!("flushing {}", target.display()), e))?;
            file_hashes.insert(rel, hex::encode(hasher.finalize()));
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        if created_root {
            let _ = fs::remove_dir_all(dest_dir);
        } else {
            for f in created_files.iter().rev() {
                let _ = fs::remove_file(f);
            }
        }
        return Err(err);
    }

    Ok(UnpackSummary {
        package_sha256,
        entry_count: file_hashes.len(),
        file_hashes,
        total_bytes: total_written,
    })
}

/// Inspect a `.bfpkg` archive non-destructively (without writing files to disk), enforcing all
/// safety limits, computing per-file hashes, and parsing/validating `boomflow-plugin.json`.
pub fn inspect_bfpkg(
    bfpkg: &Path,
    limits: &SafeUnpackLimits,
) -> Result<InspectSummary, PluginCoreError> {
    let package_sha256 = compute_file_sha256(bfpkg)
        .map_err(|e| PluginCoreError::io_err(format!("hashing {}", bfpkg.display()), e))?;

    let archive_file = File::open(bfpkg)
        .map_err(|e| PluginCoreError::io_err(format!("opening {}", bfpkg.display()), e))?;
    let mut archive = ZipArchive::new(archive_file).map_err(|e| PluginCoreError::ZipArchive {
        message: format!("failed to open .bfpkg archive: {}", e),
    })?;

    if archive.len() > limits.max_entries {
        return Err(PluginCoreError::ArchiveLimitExceeded {
            limit: "max_entries".to_string(),
            detail: format!(
                "archive contains {} entries, exceeding limit {}",
                archive.len(),
                limits.max_entries
            ),
        });
    }

    let mut seen_files_ci: HashMap<String, String> = HashMap::new();
    let mut seen_dirs_ci: HashMap<String, String> = HashMap::new();
    let mut file_hashes: BTreeMap<String, String> = BTreeMap::new();
    let mut total_bytes: u64 = 0;
    let mut manifest_bytes: Option<Vec<u8>> = None;

    let mut buf = [0u8; 8192];
    for idx in 0..archive.len() {
        let mut entry = archive.by_index(idx).map_err(|e| PluginCoreError::ZipArchive {
            message: format!("failed reading zip entry #{}: {}", idx, e),
        })?;
        let raw_name = entry.name().to_string();
        let is_dir = entry.is_dir() || raw_name.ends_with('/');
        if entry.encrypted() {
            return Err(PluginCoreError::ZipArchive {
                message: format!("encrypted zip entry '{}' is forbidden", raw_name),
            });
        }
        if entry.is_symlink() {
            return Err(PluginCoreError::UnsafePath {
                path: raw_name,
                reason: "symlink entries (Unix mode 0o120000) are forbidden".to_string(),
            });
        }
        check_unix_mode_safety(&raw_name, entry.unix_mode())?;
        let rel = validate_archive_entry_path(&raw_name, is_dir, limits)?;
        if is_dir {
            register_dir_collision_checks(&rel, &seen_files_ci, &mut seen_dirs_ci)?;
            continue;
        }
        register_file_collision_checks(&rel, &mut seen_files_ci, &mut seen_dirs_ci)?;

        let compressed_size = entry.compressed_size();
        let mut hasher = Sha256::new();
        let mut entry_written: u64 = 0;
        let capture_manifest = rel == MANIFEST_FILENAME;
        let mut mf_buf = Vec::new();

        loop {
            let n = entry.read(&mut buf).map_err(|e| {
                PluginCoreError::io_err(format!("decompressing entry '{}'", rel), e)
            })?;
            if n == 0 {
                break;
            }
            entry_written = entry_written.saturating_add(n as u64);
            if entry_written > limits.max_single_file_bytes {
                return Err(PluginCoreError::ArchiveLimitExceeded {
                    limit: "max_single_file_bytes".to_string(),
                    detail: format!(
                        "entry '{}' exceeded max_single_file_bytes ({})",
                        rel, limits.max_single_file_bytes
                    ),
                });
            }
            total_bytes = total_bytes.saturating_add(n as u64);
            if total_bytes > limits.max_total_bytes {
                return Err(PluginCoreError::ArchiveLimitExceeded {
                    limit: "max_total_bytes".to_string(),
                    detail: format!(
                        "archive exceeded max_total_bytes ({})",
                        limits.max_total_bytes
                    ),
                });
            }
            check_compression_ratio(&rel, entry_written, compressed_size, limits)?;

            hasher.update(&buf[..n]);
            if capture_manifest {
                mf_buf.extend_from_slice(&buf[..n]);
            }
        }

        if capture_manifest {
            manifest_bytes = Some(mf_buf);
        }
        file_hashes.insert(rel, hex::encode(hasher.finalize()));
    }

    let (manifest, manifest_diagnostics) = match manifest_bytes {
        Some(raw) => {
            let text = String::from_utf8(raw).map_err(|e| PluginCoreError::ManifestParse {
                message: format!("{} is not valid UTF-8: {}", MANIFEST_FILENAME, e),
            })?;
            let m = PluginManifest::from_json_str(&text)?;
            let diags = validate_manifest(&m);
            (Some(m), diags)
        }
        None => (
            None,
            vec![Diagnostic::error(
                "MANIFEST_MISSING",
                Some(MANIFEST_FILENAME.to_string()),
                None,
                format!("Archive does not contain '{}'", MANIFEST_FILENAME),
                Some("Ensure boomflow-plugin.json sits at the archive root.".to_string()),
                None,
            )],
        ),
    };

    Ok(InspectSummary {
        package_sha256,
        total_bytes,
        entry_count: file_hashes.len(),
        file_hashes,
        manifest,
        manifest_diagnostics,
    })
}

/// Verify that every file in `dir` matches the exact expected SHA-256 map with zero missing files,
/// zero tampered files, zero symlinks, and zero unexpected extra files.
pub fn verify_dir_file_hashes(
    dir: &Path,
    expected: &BTreeMap<String, String>,
) -> Result<(), PluginCoreError> {
    // 1. Check all expected files exist and match SHA-256
    for (rel, expected_hash) in expected {
        let path = dir.join(rel);
        let meta = fs::symlink_metadata(&path).map_err(|e| {
            if e.kind() == io::ErrorKind::NotFound {
                PluginCoreError::MissingFile { path: rel.clone() }
            } else {
                PluginCoreError::io_err(format!("stat {}", path.display()), e)
            }
        })?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(PluginCoreError::UnsafePath {
                path: rel.clone(),
                reason: "expected regular file, found symlink or directory".to_string(),
            });
        }
        let actual = compute_file_sha256(&path)
            .map_err(|e| PluginCoreError::io_err(format!("hashing {}", rel), e))?;
        if !actual.eq_ignore_ascii_case(expected_hash) {
            return Err(PluginCoreError::HashMismatch {
                path: rel.clone(),
                expected: expected_hash.clone(),
                actual,
            });
        }
    }

    // 2. Ensure no unexpected files exist in dir
    verify_no_extra_files(dir, dir, expected)?;
    Ok(())
}

fn verify_no_extra_files(
    root: &Path,
    dir: &Path,
    expected: &BTreeMap<String, String>,
) -> Result<(), PluginCoreError> {
    for entry in fs::read_dir(dir)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", dir.display()), e))?
    {
        let entry =
            entry.map_err(|e| PluginCoreError::io_err(format!("iterating {}", dir.display()), e))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| PluginCoreError::io_err(format!("stat {}", path.display()), e))?;
        let rel = path
            .strip_prefix(root)
            .map_err(|e| PluginCoreError::InvalidArgument {
                message: e.to_string(),
            })?
            .to_string_lossy()
            .replace('\\', "/");
        if meta.file_type().is_symlink() {
            return Err(PluginCoreError::UnsafePath {
                path: rel,
                reason: "unexpected symlink in verified directory".to_string(),
            });
        }
        if meta.is_dir() {
            verify_no_extra_files(root, &path, expected)?;
        } else if meta.is_file() && !expected.contains_key(&rel) {
            return Err(PluginCoreError::UnexpectedFile { path: rel });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::templates::{scaffold_plugin, PluginTemplateKind};

    fn temp_path(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "bf_plugin_core_pack_{}_{}",
            label,
            uuid::Uuid::new_v4()
        ))
    }

    fn write_custom_zip(path: &Path, entries: &[(&str, &[u8], Option<u32>)]) {
        let f = File::create(path).unwrap();
        let mut w = ZipWriter::new(f);
        for (name, data, mode) in entries {
            let mut opts = SimpleFileOptions::default()
                .compression_method(CompressionMethod::Deflated);
            if let Some(m) = mode {
                opts = opts.unix_permissions(*m);
            }
            w.start_file(*name, opts).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap();
    }

    #[test]
    fn pack_unpack_and_verify_hashes_roundtrip_is_deterministic() {
        let src = temp_path("src");
        let pkg1 = temp_path("pkg1.bfpkg");
        let pkg2 = temp_path("pkg2.bfpkg");
        let unpacked = temp_path("unpacked");

        scaffold_plugin(&src, PluginTemplateKind::LogicQuickJs, "acme", "packtest").unwrap();

        let sum1 = pack_plugin_dir(&src, &pkg1).unwrap();
        let sum2 = pack_plugin_dir(&src, &pkg2).unwrap();
        assert_eq!(
            sum1.package_sha256, sum2.package_sha256,
            "packing must be deterministic"
        );

        let unpack_sum = safe_unpack_bfpkg(&pkg1, &unpacked, &SafeUnpackLimits::default()).unwrap();
        assert_eq!(unpack_sum.package_sha256, sum1.package_sha256);
        assert_eq!(unpack_sum.file_hashes, sum1.file_hashes);
        verify_dir_file_hashes(&unpacked, &sum1.file_hashes).unwrap();

        // Tampering with a file must be detected
        fs::write(unpacked.join("README.md"), "tampered").unwrap();
        let err = verify_dir_file_hashes(&unpacked, &sum1.file_hashes).unwrap_err();
        assert_eq!(err.code(), "FILE_HASH_MISMATCH");

        // Extra unexpected file must also be detected
        let unpacked2 = temp_path("unpacked2");
        safe_unpack_bfpkg(&pkg1, &unpacked2, &SafeUnpackLimits::default()).unwrap();
        fs::write(unpacked2.join("evil.dll"), b"MZ").unwrap();
        let err2 = verify_dir_file_hashes(&unpacked2, &sum1.file_hashes).unwrap_err();
        assert_eq!(err2.code(), "FILE_UNEXPECTED");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_file(&pkg1);
        let _ = fs::remove_file(&pkg2);
        let _ = fs::remove_dir_all(&unpacked);
        let _ = fs::remove_dir_all(&unpacked2);
    }

    #[test]
    fn safe_unpack_rejects_zip_slip_ads_device_names_and_symlinks() {
        let bad_paths = [
            "../evil.txt",
            "a/../../evil.txt",
            "/etc/passwd",
            "C:/Windows/win.ini",
            "file.txt:hidden",
            "CON",
            "subdir/nul.json",
            "COM1.txt",
            "LPT9",
            "trailingdot.",
            "trailingspace ",
        ];
        for bad in bad_paths {
            let pkg = temp_path("bad.bfpkg");
            let dst = temp_path("bad_out");
            write_custom_zip(&pkg, &[(bad, b"x", None)]);
            let err = safe_unpack_bfpkg(&pkg, &dst, &SafeUnpackLimits::default()).unwrap_err();
            assert_eq!(
                err.code(),
                "UNSAFE_ARCHIVE_PATH",
                "expected UNSAFE_ARCHIVE_PATH for '{}', got {:?}",
                bad,
                err
            );
            let _ = fs::remove_file(&pkg);
            let _ = fs::remove_dir_all(&dst);
        }

        // Symlink entry (Unix mode 0o120000)
        let sym_pkg = temp_path("sym.bfpkg");
        let sym_dst = temp_path("sym_out");
        {
            let f = File::create(&sym_pkg).unwrap();
            let mut w = ZipWriter::new(f);
            w.add_symlink("link.txt", "/etc/passwd", SimpleFileOptions::default())
                .unwrap();
            w.finish().unwrap();
        }
        let err = safe_unpack_bfpkg(&sym_pkg, &sym_dst, &SafeUnpackLimits::default()).unwrap_err();
        assert_eq!(err.code(), "UNSAFE_ARCHIVE_PATH");
        let _ = fs::remove_file(&sym_pkg);
        let _ = fs::remove_dir_all(&sym_dst);
    }

    #[test]
    fn safe_unpack_rejects_case_folding_and_file_dir_collisions() {
        let pkg = temp_path("case.bfpkg");
        let dst = temp_path("case_out");
        write_custom_zip(
            &pkg,
            &[("logic/Index.js", b"1", None), ("logic/index.js", b"2", None)],
        );
        let err = safe_unpack_bfpkg(&pkg, &dst, &SafeUnpackLimits::default()).unwrap_err();
        assert_eq!(err.code(), "ARCHIVE_PATH_COLLISION");
        let _ = fs::remove_file(&pkg);
        let _ = fs::remove_dir_all(&dst);

        let pkg2 = temp_path("fdir.bfpkg");
        let dst2 = temp_path("fdir_out");
        write_custom_zip(
            &pkg2,
            &[("logic", b"1", None), ("Logic/index.js", b"2", None)],
        );
        let err2 = safe_unpack_bfpkg(&pkg2, &dst2, &SafeUnpackLimits::default()).unwrap_err();
        assert_eq!(err2.code(), "ARCHIVE_PATH_COLLISION");
        let _ = fs::remove_file(&pkg2);
        let _ = fs::remove_dir_all(&dst2);
    }

    #[test]
    fn safe_unpack_rejects_zip_bomb_ratio_and_size_limits() {
        let pkg = temp_path("bomb.bfpkg");
        let dst = temp_path("bomb_out");
        // 512 KiB of zeros compresses to ~550 bytes (~950x ratio > 100x limit)
        let zeros = vec![0u8; 512 * 1024];
        write_custom_zip(&pkg, &[("bomb.bin", &zeros, None)]);

        let err = safe_unpack_bfpkg(&pkg, &dst, &SafeUnpackLimits::default()).unwrap_err();
        assert_eq!(err.code(), "ARCHIVE_LIMIT_EXCEEDED");
        assert!(!dst.exists(), "failed unpack must clean up created destination dir");

        let _ = fs::remove_file(&pkg);
    }

    #[test]
    fn verifies_minisign_signature_valid_and_tampered() {
        let pubkey_raw = "untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3";
        let sig_raw = concat!(
            "untrusted comment: signature from minisign secret key\n",
            "RUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\n",
            "trusted comment: timestamp:1556193335\tfile:test\n",
            "y/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg=="
        );
        let pubkey_b64 = base64::engine::general_purpose::STANDARD.encode(pubkey_raw);
        let sig_b64 = base64::engine::general_purpose::STANDARD.encode(sig_raw);

        verify_minisign_signature(b"test", &pubkey_b64, &sig_b64).unwrap();
        verify_minisign_signature(b"test", pubkey_raw, sig_raw).unwrap();
        let err = verify_minisign_signature(b"tampered", &pubkey_b64, &sig_b64).unwrap_err();
        assert_eq!(err.code(), "SIGNATURE_INVALID");
    }

    #[test]
    fn pack_plugin_dir_excludes_dev_only_ai_agent_rules() {
        let src = temp_path("src_skip_rules");
        let pkg = temp_path("skip_rules.bfpkg");
        crate::templates::scaffold_plugin(
            &src,
            crate::templates::PluginTemplateKind::Declarative,
            "acme",
            "clean-pack",
        )
        .unwrap();

        let summary = pack_plugin_dir(&src, &pkg).unwrap();
        assert!(summary.file_hashes.contains_key("boomflow-plugin.json"));
        assert!(summary.file_hashes.contains_key("logic/index.js"));
        for excluded in [
            "AGENTS.md",
            "CLAUDE.md",
            "SKILL.md",
            ".cursor/rules/boomflow-plugin.mdc",
            ".trae/rules/boomflow-plugin.md",
        ] {
            assert!(
                !summary.file_hashes.contains_key(excluded),
                "dev-only AI rule file '{}' should be excluded from .bfpkg",
                excluded
            );
        }

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_file(&pkg);
    }
}
