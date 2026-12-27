//! Secure ASCII plugin directory resolution, Win32 Owner/Reparse-Point verification,
//! and per-plugin storage quota accounting.
//!
//! Security invariants (Design v6 §5.5):
//! - NEVER store executable plugin code under world-writable `%PUBLIC%` (`C:\Users\Public`).
//! - All SKILL/Tcl/Drop-box runtime directories MUST be pure ASCII (SPB 16.6 compatibility).
//! - Any fallback directory under `C:\ProgramData\BoomFlow\users\<USER_SID>\<install_id>`
//!   is verified via Win32 `GetFileAttributesW` (no `FILE_ATTRIBUTE_REPARSE_POINT` / Junction)
//!   and `GetSecurityInfo` (owner must be current user SID, `SYSTEM`, or `Administrators`).

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::{
    error::{CommandError, CommandResult},
    portable,
};

#[allow(dead_code)]
pub const DEFAULT_PLUGIN_DATA_QUOTA_BYTES: u64 = 100 * 1024 * 1024; // 100 MiB

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginStoragePaths {
    pub root_dir: PathBuf,
    pub plugins_dir: PathBuf,
    pub data_dir: PathBuf,
    pub dropbox_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub snapshots_dir: PathBuf,
    pub state_file: PathBuf,
    pub lock_file: PathBuf,
    pub journal_file: PathBuf,
    pub revocations_file: PathBuf,
    pub discovery_dir: PathBuf,
    pub storage_mode: String,
    pub is_ascii_safe: bool,
    pub security_verified: bool,
    pub warnings: Vec<String>,
}

impl PluginStoragePaths {
    pub fn from_root(
        root: PathBuf,
        storage_mode: &str,
        security_verified: bool,
        warnings: Vec<String>,
    ) -> Self {
        let is_ascii_safe = root.to_string_lossy().is_ascii();
        let plugins_dir = root.join("plugins");
        let data_dir = root.join("plugin-data");
        let dropbox_dir = root.join("dropbox");
        let logs_dir = root.join("plugin-logs");
        let snapshots_dir = root.join("plugin-snapshots");
        let state_file = root.join("plugins-state.json");
        let lock_file = root.join("plugins-lock.json");
        let journal_file = root.join("recovery-journal.json");
        let revocations_file = root.join("revocations.json");
        let discovery_dir = root.join("bridge-discovery");

        Self {
            root_dir: root,
            plugins_dir,
            data_dir,
            dropbox_dir,
            logs_dir,
            snapshots_dir,
            state_file,
            lock_file,
            journal_file,
            revocations_file,
            discovery_dir,
            storage_mode: storage_mode.to_string(),
            is_ascii_safe,
            security_verified,
            warnings,
        }
    }

    pub fn ensure_all_dirs(&self) -> CommandResult<()> {
        for dir in [
            &self.root_dir,
            &self.plugins_dir,
            &self.data_dir,
            &self.dropbox_dir,
            &self.logs_dir,
            &self.snapshots_dir,
            &self.discovery_dir,
        ] {
            fs::create_dir_all(dir).map_err(|err| {
                CommandError::new(
                    "PLUGIN_DIR_CREATE_FAILED",
                    "Failed to initialize plugin runtime directory.",
                    format!("{}: {}", dir.display(), err),
                )
            })?;
        }
        Ok(())
    }

    /// Computes `<plugins_dir>/<source_id>/<plugin_id>/<version>/<digest_prefix>`
    /// with strict path segment sanitization.
    pub fn immutable_plugin_version_dir(
        &self,
        source_id: &str,
        plugin_id: &str,
        version: &str,
        digest: &str,
    ) -> CommandResult<PathBuf> {
        let s = sanitize_segment(source_id)?;
        let p = sanitize_segment(plugin_id)?;
        let v = sanitize_segment(version)?;
        let d_raw: String = digest.chars().take(16).collect();
        let d = sanitize_segment(&d_raw)?;
        Ok(self.plugins_dir.join(s).join(p).join(v).join(d))
    }

    /// Computes `<data_dir>/<source_id>/<plugin_id>`.
    pub fn plugin_data_dir(&self, source_id: &str, plugin_id: &str) -> CommandResult<PathBuf> {
        let s = sanitize_segment(source_id)?;
        let p = sanitize_segment(plugin_id)?;
        Ok(self.data_dir.join(s).join(p))
    }
}

pub fn sanitize_segment(raw: &str) -> CommandResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.len() > 96
        || !trimmed.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_')
        })
    {
        return Err(CommandError::new(
            "PLUGIN_INVALID_PATH_SEGMENT",
            "Plugin storage path segment contains disallowed characters.",
            raw.to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Checks whether a candidate path is inside `%PUBLIC%` (`C:\Users\Public`), which MUST
/// never host executable plugin files.
pub fn is_under_public_dir(path: &Path) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    if normalized.starts_with(r"c:\users\public\") || normalized == r"c:\users\public" {
        return true;
    }
    if let Ok(public_env) = std::env::var("PUBLIC") {
        let pub_norm = public_env
            .trim()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        if !pub_norm.is_empty()
            && (normalized == pub_norm || normalized.starts_with(&format!("{pub_norm}\\")))
        {
            return true;
        }
    }
    false
}

/// Resolves the secure pure-ASCII plugin storage root for the active BoomFlow instance.
pub fn resolve_plugin_storage_paths(
    app: &AppHandle,
    custom_ascii_root: Option<&str>,
) -> CommandResult<PluginStoragePaths> {
    let mut warnings = Vec::new();

    // 1. Explicit user-selected pure ASCII directory (e.g. D:\BoomFlowData on locked enterprise PCs)
    if let Some(custom) = custom_ascii_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let candidate = PathBuf::from(custom);
        if candidate.to_string_lossy().is_ascii()
            && !is_under_public_dir(&candidate)
            && ensure_dir_writable_and_safe(&candidate).is_ok()
        {
            let paths = PluginStoragePaths::from_root(candidate, "custom", true, warnings);
            paths.ensure_all_dirs()?;
            return Ok(paths);
        }
        warnings.push(format!(
            "Configured custom plugin directory '{}' is invalid, non-ASCII, under Public, or failed security checks; falling back.",
            custom
        ));
    }

    // 2. Portable edition: use `<portable_root>/data/ext-runtime` when pure ASCII and writable
    if let Some(portable_data) = portable::portable_data_dir() {
        let candidate = portable_data.join("ext-runtime");
        if candidate.to_string_lossy().is_ascii()
            && !is_under_public_dir(&candidate)
            && ensure_dir_writable_and_safe(&candidate).is_ok()
        {
            let paths = PluginStoragePaths::from_root(candidate, "portable", true, warnings);
            paths.ensure_all_dirs()?;
            return Ok(paths);
        }
        warnings.push(
            "Portable data directory contains non-ASCII characters or failed safety probe; attempting ProgramData SID fallback."
                .to_string(),
        );
    }

    // 3. Standard AppData directory when pure ASCII
    if let Ok(app_data) = portable::app_data_dir(app) {
        let candidate = app_data.join("ext-runtime");
        if candidate.to_string_lossy().is_ascii()
            && !is_under_public_dir(&candidate)
            && ensure_dir_writable_and_safe(&candidate).is_ok()
        {
            let paths = PluginStoragePaths::from_root(candidate, "appdata", true, warnings);
            paths.ensure_all_dirs()?;
            return Ok(paths);
        }
        warnings.push(
            "AppData path contains non-ASCII characters (e.g. Chinese username); switching to SID-scoped ProgramData directory."
                .to_string(),
        );
    }

    // 4. SID-scoped ProgramData fallback (`C:\ProgramData\BoomFlow\users\<USER_SID>\<install_id>`)
    let sid = current_user_sid_string().unwrap_or_else(|| "local-user".to_string());
    let install_id = derive_install_id();
    let program_data = std::env::var("ProgramData")
        .ok()
        .filter(|v| !v.trim().is_empty() && v.is_ascii())
        .unwrap_or_else(|| r"C:\ProgramData".to_string());
    let sid_root = PathBuf::from(program_data)
        .join("BoomFlow")
        .join("users")
        .join(&sid)
        .join(&install_id);

    match create_and_verify_sid_dir(&sid_root, &sid) {
        Ok(()) => {
            let paths = PluginStoragePaths::from_root(sid_root, "programdata_sid", true, warnings);
            paths.ensure_all_dirs()?;
            Ok(paths)
        }
        Err(err) => Err(CommandError::new(
            "PLUGIN_ASCII_DIR_REQUIRED",
            "Unable to create a secure pure-ASCII plugin directory. Please configure a writable pure-ASCII folder (e.g. D:\\BoomFlowData) in Settings.",
            err.detail,
        )),
    }
}

pub fn derive_install_id() -> String {
    use sha2::{Digest, Sha256};
    let mode = if portable::is_portable_mode() {
        "portable"
    } else {
        "installed"
    };
    let exe_dir = portable::current_exe_dir()
        .map(|p| p.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_else(|| "default".to_string());
    let mut hasher = Sha256::new();
    hasher.update(mode.as_bytes());
    hasher.update(b":");
    hasher.update(exe_dir.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("{}-{}", mode, &digest[..10])
}

/// Computes recursive disk usage in bytes, refusing to follow symlinks / reparse points.
#[allow(dead_code)]
pub fn compute_dir_usage_bytes(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || is_reparse_point(&path) {
            continue;
        }
        if meta.is_dir() {
            total = total.saturating_add(compute_dir_usage_bytes(&path));
        } else if meta.is_file() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

/// Verifies a directory is not a reparse point / junction and is writable.
pub fn ensure_dir_writable_and_safe(dir: &Path) -> CommandResult<()> {
    if is_under_public_dir(dir) {
        return Err(CommandError::new(
            "PLUGIN_PUBLIC_DIR_FORBIDDEN",
            "Executable plugin directories must not be placed under C:\\Users\\Public.",
            dir.display().to_string(),
        ));
    }
    // Check existing ancestors for reparse points before creating.
    check_no_reparse_points_in_suffix(dir)?;
    fs::create_dir_all(dir).map_err(|err| {
        CommandError::new(
            "PLUGIN_DIR_CREATE_FAILED",
            "Failed to create plugin directory.",
            format!("{}: {}", dir.display(), err),
        )
    })?;
    if is_reparse_point(dir) {
        return Err(CommandError::new(
            "PLUGIN_REPARSE_POINT_REJECTED",
            "Plugin directory cannot be a symlink or NTFS junction.",
            dir.display().to_string(),
        ));
    }
    verify_dir_owner_trusted(dir)?;

    let probe = dir.join(format!(".bf_probe_{}.tmp", std::process::id()));
    fs::write(&probe, b"ok").map_err(|err| {
        CommandError::new(
            "PLUGIN_DIR_NOT_WRITABLE",
            "Plugin directory is not writable.",
            format!("{}: {}", dir.display(), err),
        )
    })?;
    let _ = fs::remove_file(&probe);
    Ok(())
}

fn create_and_verify_sid_dir(dir: &Path, user_sid: &str) -> CommandResult<()> {
    ensure_dir_writable_and_safe(dir)?;
    #[cfg(windows)]
    {
        let _ = win_sec::apply_protected_user_dacl(dir, user_sid);
    }
    #[cfg(not(windows))]
    {
        let _ = user_sid;
    }
    verify_dir_owner_trusted(dir)?;
    Ok(())
}

fn check_no_reparse_points_in_suffix(path: &Path) -> CommandResult<()> {
    let mut cur = Some(path);
    let mut depth = 0usize;
    while let Some(p) = cur {
        if depth >= 6 {
            break;
        }
        if p.exists() && is_reparse_point(p) {
            return Err(CommandError::new(
                "PLUGIN_REPARSE_POINT_REJECTED",
                "Plugin storage ancestor is a symlink or NTFS junction.",
                p.display().to_string(),
            ));
        }
        cur = p.parent();
        depth += 1;
    }
    Ok(())
}

#[cfg(windows)]
pub fn is_reparse_point(path: &Path) -> bool {
    win_sec::is_reparse_point(path)
}

#[cfg(not(windows))]
pub fn is_reparse_point(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

#[cfg(windows)]
pub fn current_user_sid_string() -> Option<String> {
    win_sec::current_user_sid_string()
}

#[cfg(not(windows))]
pub fn current_user_sid_string() -> Option<String> {
    std::env::var("USER").ok()
}

#[cfg(windows)]
pub fn verify_dir_owner_trusted(path: &Path) -> CommandResult<()> {
    win_sec::verify_dir_owner_trusted(path)
}

#[cfg(not(windows))]
pub fn verify_dir_owner_trusted(_path: &Path) -> CommandResult<()> {
    Ok(())
}

#[cfg(windows)]
mod win_sec {
    use super::*;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    const INVALID_FILE_ATTRIBUTES: u32 = u32::MAX;
    const TOKEN_QUERY: u32 = 0x0008;
    const TOKEN_USER_CLASS: u32 = 1;
    const SE_FILE_OBJECT: u32 = 1;
    const OWNER_SECURITY_INFORMATION: u32 = 0x0000_0001;
    const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
    const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;
    const SDDL_REVISION_1: u32 = 1;

    #[repr(C)]
    struct SidAndAttributes {
        sid: *mut c_void,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenUser {
        user: SidAndAttributes,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileAttributesW(path: *const u16) -> u32;
        fn GetCurrentProcess() -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(process: *mut c_void, desired_access: u32, token: *mut *mut c_void) -> i32;
        fn GetTokenInformation(
            token: *mut c_void,
            info_class: u32,
            info: *mut c_void,
            info_len: u32,
            ret_len: *mut u32,
        ) -> i32;
        fn ConvertSidToStringSidW(sid: *mut c_void, string_sid: *mut *mut u16) -> i32;
        fn GetNamedSecurityInfoW(
            object_name: *const u16,
            object_type: u32,
            security_info: u32,
            owner: *mut *mut c_void,
            group: *mut *mut c_void,
            dacl: *mut *mut c_void,
            sacl: *mut *mut c_void,
            sd: *mut *mut c_void,
        ) -> u32;
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl: *const u16,
            revision: u32,
            sd: *mut *mut c_void,
            sd_size: *mut u32,
        ) -> i32;
        fn GetSecurityDescriptorDacl(
            sd: *mut c_void,
            dacl_present: *mut i32,
            dacl: *mut *mut c_void,
            dacl_defaulted: *mut i32,
        ) -> i32;
        fn SetNamedSecurityInfoW(
            object_name: *const u16,
            object_type: u32,
            security_info: u32,
            owner: *mut c_void,
            group: *mut c_void,
            dacl: *mut c_void,
            sacl: *mut c_void,
        ) -> u32;
    }

    fn to_wide_null(text: &str) -> Vec<u16> {
        OsStr::new(text).encode_wide().chain(Some(0)).collect()
    }

    unsafe fn sid_ptr_to_string(sid: *mut c_void) -> Option<String> {
        if sid.is_null() {
            return None;
        }
        let mut ptr: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(sid, &mut ptr) == 0 || ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(ptr, len);
        let result = String::from_utf16_lossy(slice);
        LocalFree(ptr as *mut c_void);
        Some(result)
    }

    pub fn is_reparse_point(path: &Path) -> bool {
        let wide = to_wide_null(&path.to_string_lossy());
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }

    pub fn current_user_sid_string() -> Option<String> {
        unsafe {
            let mut token: *mut c_void = std::ptr::null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            let mut needed: u32 = 0;
            GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                std::ptr::null_mut(),
                0,
                &mut needed,
            );
            if needed == 0 {
                CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; needed as usize];
            let ok = GetTokenInformation(
                token,
                TOKEN_USER_CLASS,
                buf.as_mut_ptr() as *mut c_void,
                needed,
                &mut needed,
            );
            CloseHandle(token);
            if ok == 0 {
                return None;
            }
            let tu = &*(buf.as_ptr() as *const TokenUser);
            sid_ptr_to_string(tu.user.sid)
        }
    }

    fn query_owner_sid(path: &Path) -> Option<String> {
        let wide = to_wide_null(&path.to_string_lossy());
        unsafe {
            let mut owner: *mut c_void = std::ptr::null_mut();
            let mut sd: *mut c_void = std::ptr::null_mut();
            let rc = GetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut sd,
            );
            if rc != 0 {
                return None;
            }
            let sid_str = sid_ptr_to_string(owner);
            if !sd.is_null() {
                LocalFree(sd);
            }
            sid_str
        }
    }

    pub fn verify_dir_owner_trusted(path: &Path) -> CommandResult<()> {
        let Some(owner) = query_owner_sid(path) else {
            return Err(CommandError::new(
                "PLUGIN_DIR_OWNER_UNVERIFIED",
                "Could not verify Windows owner SID of plugin directory.",
                path.display().to_string(),
            ));
        };
        let current = current_user_sid_string().unwrap_or_default();
        let trusted = owner == current || owner == "S-1-5-18" || owner == "S-1-5-32-544";
        if !trusted {
            return Err(CommandError::new(
                "PLUGIN_DIR_UNTRUSTED_OWNER",
                "Plugin directory is owned by another user account (possible squatting).",
                format!("path={} owner={} current={}", path.display(), owner, current),
            ));
        }
        Ok(())
    }

    pub fn apply_protected_user_dacl(path: &Path, user_sid: &str) -> Result<(), u32> {
        if !user_sid.starts_with("S-1-") {
            return Err(87);
        }
        let sddl = format!("D:P(A;OICI;GA;;;{user_sid})(A;OICI;GA;;;SY)(A;OICI;GA;;;BA)");
        let sddl_wide = to_wide_null(&sddl);
        let path_wide = to_wide_null(&path.to_string_lossy());
        unsafe {
            let mut sd: *mut c_void = std::ptr::null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                std::ptr::null_mut(),
            ) == 0
                || sd.is_null()
            {
                return Err(1);
            }
            let mut present: i32 = 0;
            let mut defaulted: i32 = 0;
            let mut dacl: *mut c_void = std::ptr::null_mut();
            let ok = GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted);
            let rc = if ok != 0 && present != 0 {
                SetNamedSecurityInfoW(
                    path_wide.as_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    dacl,
                    std::ptr::null_mut(),
                )
            } else {
                1
            };
            LocalFree(sd);
            if rc == 0 {
                Ok(())
            } else {
                Err(rc)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_public_dir_and_bad_segments() {
        assert!(is_under_public_dir(Path::new(r"C:\Users\Public\boomflow")));
        assert!(!is_under_public_dir(Path::new(r"C:\ProgramData\BoomFlow")));
        assert!(sanitize_segment("acme.teardrop").is_ok());
        assert!(sanitize_segment("../evil").is_err());
        assert!(sanitize_segment("a/b").is_err());
        assert!(sanitize_segment("中文").is_err());
    }

    #[test]
    fn verifies_own_temp_dir_owner_and_non_reparse() {
        let dir = std::env::temp_dir().join(format!(
            "bf_ext_paths_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        ensure_dir_writable_and_safe(&dir).unwrap();
        assert!(!is_reparse_point(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}
