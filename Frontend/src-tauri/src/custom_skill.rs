use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    session_scope::SessionScopeManager,
    settings,
};

const REGISTRY_FILE: &str = "registry.json";
const SKILL_HOST_TOOL_NAME: &str = "skill_host";
const SKILL_HOST_REQUIRED_VERSION: i32 = 7;
const SKILL_ANALYZER_VERSION: u32 = 4;
const SKILL_HOST_TIMEOUT_MS: u64 = 45_000;
const SKILL_CLEANUP_TIMEOUT_MS: u64 = 5_000;

static SESSION_PASSWORDS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
static SKILL_LIFECYCLE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static ACTIVE_SKILL_SESSION: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static SHUTDOWN_CLEANUP_REGISTERED: AtomicBool = AtomicBool::new(false);

fn session_passwords() -> &'static Mutex<HashMap<String, String>> {
    SESSION_PASSWORDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn skill_lifecycle_lock() -> &'static Mutex<()> {
    SKILL_LIFECYCLE_LOCK.get_or_init(|| Mutex::new(()))
}

fn active_skill_session() -> &'static Mutex<Option<String>> {
    ACTIVE_SKILL_SESSION.get_or_init(|| Mutex::new(None))
}

fn default_cmd_type() -> String {
    "general".to_string()
}

fn default_file_kind() -> String {
    "plain".to_string()
}

fn default_preferred_exec_mode() -> String {
    "auto".to_string()
}

/// Allegro SKILL built-ins intercepted and rewritten to BoomFlow virtual form proxies.
/// Any other `axlForm*` call not listed here is automatically routed through
/// `bf_vf_call_unknown` so virtual forms never crash native C functions.
const REWRITABLE_SKILL_FUNCTIONS: &[&str] = &[
    "axlCmdRegister",
    "axlFormCreate",
    "axlFormDisplay",
    "axlFormClose",
    "axlIsFormType",
    "axlFormSetField",
    "axlFormGetField",
    "axlFormSetDecimal",
    "axlFormSetFieldEditable",
    "axlFormIsFieldEditable",
    "axlFormSetFieldVisible",
    "axlFormIsFieldVisible",
    "axlFormGetFieldList",
    "axlFormGetFieldType",
    "axlFormSetFieldMaxLength",
    "axlFormSetFieldLimits",
    "axlFormSetFieldHint",
    "axlFormSetInfo",
    "axlFormSetTab",
    "axlFormGetTab",
    "axlFormBuildPopup",
    "axlFormListAddItem",
    "axlFormListDeleteAll",
    "axlFormListDeleteItem",
    "axlFormListChangeItem",
    "axlFormListSelect",
    "axlFormListDeselect",
    "axlFormListGetSelItems",
    "axlFormListGetSelCount",
    "axlFormListGetSelIndex",
    "axlFormListGetIndex",
    "axlFormListSelAll",
    "axlFormListGetItem",
    "axlFormListGetCount",
    "axlFormMsg",
    "axlFormTitle",
    "axlFormDefaultButton",
    "axlFormColorize",
    "axlFormRestore",
    "axlFormAutoLoad",
    "axlFormTest",
    "axlFormSetActiveField",
    "axlFormInvalidate",
    "axlFormRefresh",
    "axlUIWPrint",
    "axlUIWClose",
];

// =============================================================================
// Models
// =============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillCommandEntry {
    pub command: String,
    pub function: String,
    #[serde(default = "default_cmd_type")]
    pub cmd_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillEntry {
    pub id: String,
    pub name: String,
    pub description: String,
    pub original_file_name: String,
    pub original_path: String,
    pub source_dir: String,
    pub stored_path: String,
    pub rewritten_path: String,
    #[serde(default = "default_file_kind")]
    pub file_kind: String,
    #[serde(default)]
    pub is_interactive: bool,
    #[serde(default)]
    pub has_saved_password: bool,
    #[serde(default = "default_preferred_exec_mode")]
    pub preferred_exec_mode: String,
    pub detected_commands: Vec<SkillCommandEntry>,
    pub detected_procedures: Vec<String>,
    #[serde(default)]
    pub callable_procedures: Vec<String>,
    pub entry_function: String,
    #[serde(default)]
    pub entry_user_selected: bool,
    #[serde(default)]
    pub analyzer_version: u32,
    pub has_form_calls: bool,
    pub rewritten_call_count: usize,
    pub risk_warnings: Vec<String>,
    pub is_demo: bool,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CustomSkillRegistry {
    skills: Vec<CustomSkillEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillImportPayload {
    pub file_path: Option<String>,
    pub file_name: Option<String>,
    pub content: Option<String>,
    pub content_base64: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillIdPayload {
    pub skill_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillUpdateMetaPayload {
    pub skill_id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub entry_function: Option<String>,
    pub preferred_exec_mode: Option<String>,
    pub clear_saved_password: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillLaunchPayload {
    pub skill_id: String,
    pub entry_function: Option<String>,
    pub command: Option<String>,
    pub password: Option<String>,
    pub remember_password: Option<bool>,
    pub exec_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillDispatchPayload {
    pub form_id: String,
    pub cur_field: Option<String>,
    pub cur_value: Value,
    pub cur_value_int: Option<i64>,
    pub done_state: Option<i32>,
    pub all_fields: HashMap<String, Value>,
    pub list_selections: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillCloseFormPayload {
    pub form_id: String,
    pub all_fields: Option<HashMap<String, Value>>,
    pub list_selections: Option<HashMap<String, Vec<String>>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillCleanupPayload {
    pub skill_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomSkillSourceView {
    pub skill_id: String,
    pub file_kind: String,
    pub original_source: String,
    pub rewritten_source: String,
    pub rewritten_call_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormPopupOption {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormTabDef {
    pub index: usize,
    pub title: String,
    pub tabset_name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormGroupDef {
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub tab_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormTextDef {
    pub text: String,
    pub name: Option<String>,
    pub x: i32,
    pub y: i32,
    pub bold: bool,
    pub tab_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormFieldDef {
    pub name: String,
    pub kind: String,
    pub raw_type: String,
    pub label: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub max_len: Option<i32>,
    pub decimal: Option<i32>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub default_value: Value,
    pub radio_group: Option<String>,
    pub popup_name: Option<String>,
    pub multiselect: bool,
    pub disabled: bool,
    pub info: Option<String>,
    pub tab_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualFormSchema {
    pub title: String,
    pub width: i32,
    pub height: i32,
    pub tabs: Vec<FormTabDef>,
    pub groups: Vec<FormGroupDef>,
    pub texts: Vec<FormTextDef>,
    pub fields: Vec<FormFieldDef>,
    pub popups: HashMap<String, Vec<FormPopupOption>>,
    pub unsupported_fields: Vec<String>,
    pub raw_form_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualFormInstance {
    pub form_id: String,
    pub form_file: String,
    pub title: String,
    pub displayed: bool,
    pub closed: bool,
    pub status_message: String,
    pub default_button: Option<String>,
    pub active_tab: Option<String>,
    pub schema: VirtualFormSchema,
    pub values: HashMap<String, Value>,
    pub editable: HashMap<String, bool>,
    pub visible: HashMap<String, bool>,
    pub decimals: HashMap<String, i32>,
    pub dynamic_popups: HashMap<String, Vec<FormPopupOption>>,
    pub lists: HashMap<String, Vec<String>>,
    pub list_selections: HashMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillHostNotice {
    pub level: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillHostResponse {
    pub ok: bool,
    pub error: Option<String>,
    pub password_status: Option<String>,
    pub launch_mode: Option<String>,
    pub launched_command: Option<String>,
    pub elapsed_ms: u64,
    pub active_form_id: Option<String>,
    pub forms: Vec<VirtualFormInstance>,
    pub registered_commands: Vec<SkillCommandEntry>,
    pub notices: Vec<SkillHostNotice>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSnapshotForm {
    form_id: String,
    #[serde(default)]
    form_file: String,
    #[serde(default)]
    form_text_file: String,
    title_override: Option<String>,
    #[serde(default)]
    displayed: bool,
    #[serde(default)]
    closed: bool,
    #[serde(default)]
    status_message: String,
    default_button: Option<String>,
    active_tab: Option<String>,
    #[serde(default)]
    fields: HashMap<String, Value>,
    #[serde(default)]
    editable: HashMap<String, bool>,
    #[serde(default)]
    visible: HashMap<String, bool>,
    #[serde(default)]
    decimals: HashMap<String, i32>,
    #[serde(default)]
    popups: HashMap<String, Option<Vec<FormPopupOption>>>,
    #[serde(default)]
    lists: HashMap<String, Option<Vec<String>>>,
    #[serde(default)]
    list_selections: HashMap<String, Option<Vec<String>>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawHostSnapshot {
    ok: bool,
    error: Option<String>,
    #[serde(default)]
    password_status: Option<String>,
    #[serde(default)]
    launch_mode: Option<String>,
    #[serde(default)]
    launched_command: Option<String>,
    active_form_id: Option<String>,
    #[serde(default)]
    registered_commands: Vec<SkillCommandEntry>,
    #[serde(default)]
    notices: Vec<SkillHostNotice>,
    #[serde(default)]
    forms: Vec<RawSnapshotForm>,
}

// =============================================================================
// Encoding & Storage Helpers
// =============================================================================

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(windows)]
fn decode_ansi_acp(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return Some(String::new());
    }
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }
    const CP_ACP: u32 = 0;
    let len = i32::try_from(bytes.len()).ok()?;
    unsafe {
        let wide_len = MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, std::ptr::null_mut(), 0);
        if wide_len <= 0 {
            return None;
        }
        let mut wide_buf = vec![0u16; wide_len as usize];
        let written = MultiByteToWideChar(
            CP_ACP,
            0,
            bytes.as_ptr(),
            len,
            wide_buf.as_mut_ptr(),
            wide_len,
        );
        if written <= 0 {
            return None;
        }
        wide_buf.truncate(written as usize);
        Some(String::from_utf16_lossy(&wide_buf))
    }
}

#[cfg(not(windows))]
fn decode_ansi_acp(bytes: &[u8]) -> Option<String> {
    Some(String::from_utf8_lossy(bytes).to_string())
}

#[cfg(windows)]
fn encode_ansi_acp(text: &str) -> Option<Vec<u8>> {
    if text.is_empty() {
        return Some(Vec::new());
    }
    extern "system" {
        fn WideCharToMultiByte(
            code_page: u32,
            dw_flags: u32,
            lp_wide_char_str: *const u16,
            cch_wide_char: i32,
            lp_multi_byte_str: *mut u8,
            cb_multi_byte: i32,
            lp_default_char: *const u8,
            lp_used_default_char: *mut i32,
        ) -> i32;
    }
    const CP_ACP: u32 = 0;
    let wide: Vec<u16> = text.encode_utf16().collect();
    let wide_len = i32::try_from(wide.len()).ok()?;
    unsafe {
        let mb_len = WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide_len,
            std::ptr::null_mut(),
            0,
            std::ptr::null(),
            std::ptr::null_mut(),
        );
        if mb_len <= 0 {
            return None;
        }
        let mut out = vec![0u8; mb_len as usize];
        let written = WideCharToMultiByte(
            CP_ACP,
            0,
            wide.as_ptr(),
            wide_len,
            out.as_mut_ptr(),
            mb_len,
            std::ptr::null(),
            std::ptr::null_mut(),
        );
        if written <= 0 {
            return None;
        }
        out.truncate(written as usize);
        Some(out)
    }
}

#[cfg(not(windows))]
fn encode_ansi_acp(text: &str) -> Option<Vec<u8>> {
    Some(text.as_bytes().to_vec())
}

fn decode_base64_bytes(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if clean.len() % 4 != 0 {
        return Err("Invalid base64 payload length.".to_string());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Invalid base64 character.".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Invalid base64 character.".to_string())?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]).ok_or_else(|| "Invalid base64 character.".to_string())?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]).ok_or_else(|| "Invalid base64 character.".to_string())?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

pub fn detect_skill_file_kind(bytes: &[u8], file_name: &str) -> &'static str {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "cxt" {
        return "context";
    }
    if matches!(ext.as_str(), "ile" | "eil") {
        return "encrypted";
    }
    // Cadence encrypt() outputs binary ciphertext starting with 0x02 (STX)
    if bytes.first() == Some(&0x02) {
        return "encrypted";
    }
    let sample = &bytes[..bytes.len().min(512)];
    if sample.contains(&0x00) {
        return "encrypted";
    }
    let ctrl_count = sample
        .iter()
        .filter(|&&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0C))
        .count();
    if ctrl_count >= 4 {
        return "encrypted";
    }
    "plain"
}

#[cfg(windows)]
mod win_dpapi {
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut std::ffi::c_void,
            p_prompt_struct: *mut std::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut std::ffi::c_void,
            p_prompt_struct: *mut std::ffi::c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut std::ffi::c_void) -> *mut std::ffi::c_void;
    }

    pub fn protect(plain: &[u8]) -> Option<Vec<u8>> {
        let mut input = plain.to_vec();
        let in_blob = DataBlob {
            cb_data: u32::try_from(input.len()).ok()?,
            pb_data: input.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(out_blob.pb_data.cast());
        }
        Some(result)
    }

    pub fn unprotect(cipher: &[u8]) -> Option<Vec<u8>> {
        let mut input = cipher.to_vec();
        let in_blob = DataBlob {
            cb_data: u32::try_from(input.len()).ok()?,
            pb_data: input.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(out_blob.pb_data.cast());
        }
        Some(result)
    }
}

fn secret_password_path(skill_dir: &Path) -> PathBuf {
    skill_dir.join("secret.dpapi")
}

fn save_persisted_password(skill_dir: &Path, password: &str) -> bool {
    #[cfg(windows)]
    {
        if let Some(protected) = win_dpapi::protect(password.as_bytes()) {
            return fs::write(secret_password_path(skill_dir), protected).is_ok();
        }
        false
    }
    #[cfg(not(windows))]
    {
        let _ = (skill_dir, password);
        false
    }
}

fn load_persisted_password(skill_dir: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        let path = secret_password_path(skill_dir);
        let bytes = fs::read(&path).ok()?;
        let plain = win_dpapi::unprotect(&bytes)?;
        String::from_utf8(plain).ok().filter(|s| !s.is_empty())
    }
    #[cfg(not(windows))]
    {
        let _ = skill_dir;
        None
    }
}

fn clear_persisted_password(skill_dir: &Path) {
    let path = secret_password_path(skill_dir);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
}

fn has_persisted_password(skill_dir: &Path) -> bool {
    secret_password_path(skill_dir).is_file()
}

fn decode_text_bytes(raw: &[u8]) -> (String, bool) {
    let bytes = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return (utf8.to_string(), true);
    }
    let decoded =
        decode_ansi_acp(bytes).unwrap_or_else(|| String::from_utf8_lossy(bytes).to_string());
    (decoded, false)
}

fn read_text_auto_encoding(path: &Path) -> CommandResult<String> {
    let bytes = fs::read(path).map_err(|error| {
        CommandError::new(
            "FILE_READ_FAILED",
            "Failed to read file.",
            format!("{}: {}", path.display(), error),
        )
    })?;
    Ok(decode_text_bytes(&bytes).0)
}

fn write_skill_for_allegro(path: &Path, text: &str, source_was_utf8: bool) -> CommandResult<()> {
    // On Chinese Windows, Allegro SKILL reads non-ASCII strings using CP_ACP (GBK).
    // Preserve ANSI encoding when the original script was GBK (or contains non-ASCII).
    let bytes: Vec<u8> = if !source_was_utf8 || !text.is_ascii() {
        encode_ansi_acp(text).unwrap_or_else(|| text.as_bytes().to_vec())
    } else {
        text.as_bytes().to_vec()
    };
    fs::write(path, bytes).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_WRITE_FAILED",
            "Failed to write hosted .il script.",
            format!("{}: {}", path.display(), error),
        )
    })
}

fn custom_skills_root(app: &AppHandle) -> CommandResult<PathBuf> {
    let base = crate::portable::app_data_dir(app)?;
    let dir = base.join("custom_skills");
    fs::create_dir_all(&dir).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_DIR_FAILED",
            "Failed to create custom skills directory.",
            format!("{}: {}", dir.display(), error),
        )
    })?;
    Ok(dir)
}

fn runtime_io_dir(app: &AppHandle) -> CommandResult<PathBuf> {
    let dir = custom_skills_root(app)?.join("_runtime");
    fs::create_dir_all(&dir).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_RUNTIME_DIR_FAILED",
            "Failed to create runtime directory.",
            format!("{}: {}", dir.display(), error),
        )
    })?;
    Ok(dir)
}

fn registry_path(app: &AppHandle) -> CommandResult<PathBuf> {
    Ok(custom_skills_root(app)?.join(REGISTRY_FILE))
}

fn read_registry(app: &AppHandle) -> CustomSkillRegistry {
    let Ok(path) = registry_path(app) else {
        return CustomSkillRegistry::default();
    };
    if !path.is_file() {
        return CustomSkillRegistry::default();
    }
    let Ok(raw) = fs::read_to_string(&path) else {
        return CustomSkillRegistry::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_registry(app: &AppHandle, registry: &CustomSkillRegistry) -> CommandResult<()> {
    let path = registry_path(app)?;
    settings::ensure_parent_dir(&path)?;
    let content = serde_json::to_string_pretty(registry).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_REGISTRY_SERIALIZE_FAILED",
            "Failed to serialize custom skill registry.",
            error.to_string(),
        )
    })?;
    fs::write(&path, content).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_REGISTRY_WRITE_FAILED",
            "Failed to save custom skill registry.",
            format!("{}: {}", path.display(), error),
        )
    })?;
    Ok(())
}

// =============================================================================
// SKILL Lexer, Rewriter & Static Analyzer
// =============================================================================

#[derive(Debug, Clone)]
pub struct SkillAnalysisResult {
    pub rewritten_source: String,
    pub rewritten_call_count: usize,
    pub has_form_calls: bool,
    pub is_interactive: bool,
    pub detected_commands: Vec<SkillCommandEntry>,
    pub detected_procedures: Vec<String>,
    pub callable_procedures: Vec<String>,
    pub recommended_entry: String,
    pub risk_warnings: Vec<String>,
}

fn is_skill_ident_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_'
}

fn is_skill_ident_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_' || ch == '?'
}

/// Lexer-aware SKILL rewriter: replaces calls to intercepted `axlForm*` and
/// `axlCmdRegister` with `bf_vf_*` proxies while keeping strings, comments,
/// quoted symbols, and property accesses (`->`) untouched.
#[cfg(test)]
pub fn rewrite_and_analyze_skill(source: &str) -> SkillAnalysisResult {
    rewrite_and_analyze_skill_with_hint(source, "")
}

pub fn rewrite_and_analyze_skill_with_hint(source: &str, file_name_hint: &str) -> SkillAnalysisResult {
    let rewritable: HashSet<&str> = REWRITABLE_SKILL_FUNCTIONS.iter().copied().collect();
    let chars: Vec<char> = source.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(source.len() + 256);
    let mut code_only = String::with_capacity(source.len());
    let mut i = 0usize;
    let mut rewritten_call_count = 0usize;
    let mut has_form_calls = false;
    let mut prev_sig_char: Option<char> = None;
    let mut prev_two_chars: (Option<char>, Option<char>) = (None, None);

    while i < len {
        let ch = chars[i];

        // String literal
        if ch == '"' {
            let start = i;
            out.push(ch);
            code_only.push(ch);
            i += 1;
            while i < len {
                let c = chars[i];
                out.push(c);
                code_only.push(c);
                i += 1;
                if c == '\\' && i < len {
                    let next = chars[i];
                    out.push(next);
                    code_only.push(next);
                    i += 1;
                    continue;
                }
                if c == '"' {
                    break;
                }
            }
            let _ = start;
            prev_two_chars = (prev_sig_char, Some('"'));
            prev_sig_char = Some('"');
            continue;
        }

        // Line comment ; ...
        if ch == ';' {
            while i < len && chars[i] != '\n' {
                out.push(chars[i]);
                i += 1;
            }
            code_only.push(' ');
            continue;
        }

        // Block comment /* ... */
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            out.push('/');
            out.push('*');
            i += 2;
            while i < len {
                if chars[i] == '*' && i + 1 < len && chars[i + 1] == '/' {
                    out.push('*');
                    out.push('/');
                    i += 2;
                    break;
                }
                out.push(chars[i]);
                i += 1;
            }
            code_only.push(' ');
            continue;
        }

        // Identifier
        if is_skill_ident_start(ch) {
            let start = i;
            i += 1;
            while i < len && is_skill_ident_char(chars[i]) {
                i += 1;
            }
            let ident: String = chars[start..i].iter().collect();

            // Check next non-whitespace character
            let mut look = i;
            while look < len && chars[look].is_whitespace() {
                look += 1;
            }
            let next_sig = if look < len { Some(chars[look]) } else { None };

            // Exclude property access (`obj->field` or `obj~>field`) and quoted symbol (`'fn` or `` `fn ``)
            let is_prop_access =
                matches!(prev_two_chars, (Some('-'), Some('>')) | (Some('~'), Some('>')));
            let is_quoted = matches!(prev_sig_char, Some('\'') | Some('`'));

            // SKILL supports both C-style `axlFormCreate(...)` and Lisp-style `(axlFormCreate ...)`
            let is_c_call = next_sig == Some('(');
            let is_lisp_call = prev_sig_char == Some('(');

            if !is_prop_access && !is_quoted && (is_c_call || is_lisp_call) {
                if rewritable.contains(ident.as_str()) {
                    if ident.starts_with("axlForm") || ident == "axlIsFormType" {
                        has_form_calls = true;
                    }
                    out.push_str("bf_vf_");
                    out.push_str(&ident);
                    rewritten_call_count += 1;
                } else if (ident == "load" || ident == "loadi")
                    && (is_c_call
                        || (is_lisp_call
                            && next_sig != Some(')')
                            && prev_two_chars != (Some('('), Some('('))))
                {
                    // Proxy plain-text sibling load()/loadi() calls so helper .il forms are hosted too
                    out.push_str("bf_vf_");
                    out.push_str(&ident);
                } else if (ident.starts_with("axlForm") && ident.len() > 7)
                    || (ident.starts_with("axlUIW") && ident.len() > 6)
                {
                    // Catch-all compatibility shim for any other Allegro axlForm* / axlUIW* function
                    if ident.starts_with("axlForm") {
                        has_form_calls = true;
                    }
                    rewritten_call_count += 1;
                    if is_c_call {
                        // Rewrite `axlFormFoo(a b)` -> `bf_vf_call_unknown('axlFormFoo a b)`
                        out.push_str("bf_vf_call_unknown('");
                        out.push_str(&ident);
                        // Consume everything up to and including the opening `(`
                        let paren_idx = look;
                        // Peek after `(` to see if argument list is empty `()`
                        let mut after_paren = paren_idx + 1;
                        while after_paren < len && chars[after_paren].is_whitespace() {
                            after_paren += 1;
                        }
                        if after_paren < len && chars[after_paren] != ')' {
                            out.push(' ');
                        }
                        code_only.push_str(&ident);
                        for c in &chars[i..=paren_idx] {
                            code_only.push(*c);
                        }
                        i = paren_idx + 1;
                        prev_two_chars = (ident.chars().last(), Some('('));
                        prev_sig_char = Some('(');
                        continue;
                    } else {
                        // Rewrite `(axlFormFoo a b)` -> `(bf_vf_call_unknown 'axlFormFoo a b)`
                        out.push_str("bf_vf_call_unknown '");
                        out.push_str(&ident);
                    }
                } else {
                    out.push_str(&ident);
                }
            } else {
                out.push_str(&ident);
            }

            code_only.push_str(&ident);
            let last_ch = ident.chars().last();
            prev_two_chars = (prev_sig_char, last_ch);
            prev_sig_char = last_ch;
            continue;
        }

        out.push(ch);
        code_only.push(ch);
        if !ch.is_whitespace() {
            prev_two_chars = (prev_sig_char, Some(ch));
            prev_sig_char = Some(ch);
        }
        i += 1;
    }

    // Static extraction of commands, procedures, callable entry scoring, and safety hints
    let mut detected_commands = extract_registered_commands(&code_only);
    let proc_infos = extract_procedure_infos(&code_only);
    let detected_procedures: Vec<String> = proc_infos.iter().map(|p| p.name.clone()).collect();
    let callable_procedures: Vec<String> = proc_infos
        .iter()
        .filter(|p| p.zero_arg_callable && !is_likely_callback_name(&p.name))
        .map(|p| p.name.clone())
        .collect();
    let recommended_entry = score_and_pick_entry(
        file_name_hint,
        &mut detected_commands,
        &proc_infos,
    );
    let risk_warnings = extract_risk_warnings(&code_only);
    let is_interactive = !has_form_calls
        && (detected_commands
            .iter()
            .any(|c| c.cmd_type.eq_ignore_ascii_case("interactive"))
            || has_interactive_allegro_calls(&code_only));

    SkillAnalysisResult {
        rewritten_source: out,
        rewritten_call_count,
        has_form_calls,
        is_interactive,
        detected_commands,
        detected_procedures,
        callable_procedures,
        recommended_entry,
        risk_warnings,
    }
}

fn has_interactive_allegro_calls(code: &str) -> bool {
    let re = Regex::new(
        r"\b(?:axlSelect|axlSingleSelectPoint|axlSingleSelectBox|axlEnterPoint|axlEnterBox|axlEnterEvent|axlUIPrompt|axlUIYesNo|axlUIYesNoCancel|axlUIConfirm|axlUIMultipleChoice|axlUIPopupSet|axlUIGetFile)\b",
    )
    .expect("valid interactive regex");
    re.is_match(code)
}

#[derive(Debug, Clone)]
struct ProcedureInfo {
    name: String,
    zero_arg_callable: bool,
    body: String,
}

fn is_zero_arg_param_list(params_raw: &str) -> bool {
    let trimmed = params_raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let first = trimmed
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_start_matches('(');
    matches!(
        first.to_ascii_lowercase().as_str(),
        "@optional" | "@rest" | "@key"
    )
}

fn is_likely_callback_name(name: &str) -> bool {
    let low = name.to_lowercase();
    low.ends_with("_cb")
        || low.ends_with("callback")
        || low.ends_with("_ac")
        || low.ends_with("_action")
        || low.ends_with("_back")
        || (low.ends_with("cb") && (low.contains("form") || low.contains('_')))
}

/// Find the byte index right after the closing `)` matching the opening `(` at `open_paren_pos`.
fn find_matching_paren_end(code: &str, open_paren_pos: usize) -> usize {
    let bytes = code.as_bytes();
    let len = bytes.len();
    let mut i = open_paren_pos;
    let mut depth = 0i32;
    let mut in_string = false;

    while i < len {
        let b = bytes[i];
        if in_string {
            if b == b'\\' && i + 1 < len {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth <= 0 {
                    return i + 1;
                }
            }
            _ => {}
        }
        i += 1;
    }
    len
}

fn extract_registered_commands(code: &str) -> Vec<SkillCommandEntry> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    // Handles all real-world Allegro SKILL variants:
    //   axlCmdRegister("cmd" 'fn ...)
    //   axlCmdRegister( "cmd" `fn ?cmdType "interactive")
    //   axlCmdRegister("cmd" "fn")
    //   (axlCmdRegister "cmd" 'fn)
    //   (axlCmdRegister "cmd" (quote fn))
    let re = Regex::new(
        r#"(?s)(?:\(\s*axlCmdRegister\s+|axlCmdRegister\s*\(\s*)"([^"]+)"\s+(?:['`"]|\(\s*quote\s+)?([A-Za-z_][A-Za-z0-9_?\-]*)(?:["\s\)]|$)"#,
    )
    .expect("valid axlCmdRegister regex");
    let re_cmd_type =
        Regex::new(r#"(?i)\?cmdType\s+"([^"]+)""#).expect("valid cmdType regex");

    for caps in re.captures_iter(code) {
        let whole = match caps.get(0) {
            Some(m) => m,
            None => continue,
        };
        let cmd = caps.get(1).map(|m| m.as_str()).unwrap_or("").trim();
        let func = caps.get(2).map(|m| m.as_str()).unwrap_or("").trim();
        if !cmd.is_empty() && !func.is_empty() {
            let open_pos = code[whole.start()..whole.end()]
                .find('(')
                .map(|rel| whole.start() + rel)
                .unwrap_or(whole.start());
            let expr_end = find_matching_paren_end(code, open_pos);
            let expr_slice = &code[whole.start()..expr_end];
            let cmd_type = re_cmd_type
                .captures(expr_slice)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(default_cmd_type);

            let key = format!("{}::{}", cmd.to_lowercase(), func.to_lowercase());
            if seen.insert(key) {
                results.push(SkillCommandEntry {
                    command: cmd.to_string(),
                    function: func.to_string(),
                    cmd_type,
                });
            }
        }
    }
    results
}

fn extract_procedure_infos(code: &str) -> Vec<ProcedureInfo> {
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    // Covers all SKILL procedure/defun syntaxes:
    //   1. procedure( name(args) ... )  or  defun( name(args) ... )
    //   2. (procedure (name args) ...)  or  (defun (name args) ...)
    //   3. (procedure name(args) ...)   or  (defun name (args) ...)
    let re = Regex::new(
        r#"(?i)(?:\b(?:procedure|defun)\s*\(\s*([A-Za-z_][A-Za-z0-9_?\-]*)\s*\(([^)]*)\)|\(\s*(?:procedure|defun)\s*\(\s*([A-Za-z_][A-Za-z0-9_?\-]*)\s*([^)]*)\)|\(\s*(?:procedure|defun)\s+([A-Za-z_][A-Za-z0-9_?\-]*)\s*\(([^)]*)\))"#,
    )
    .expect("valid procedure/defun regex");

    for caps in re.captures_iter(code) {
        let whole = match caps.get(0) {
            Some(m) => m,
            None => continue,
        };
        let (name_raw, params_raw) = if let Some(n) = caps.get(1) {
            (n.as_str(), caps.get(2).map(|m| m.as_str()).unwrap_or(""))
        } else if let Some(n) = caps.get(3) {
            (n.as_str(), caps.get(4).map(|m| m.as_str()).unwrap_or(""))
        } else if let Some(n) = caps.get(5) {
            (n.as_str(), caps.get(6).map(|m| m.as_str()).unwrap_or(""))
        } else {
            continue;
        };

        let name = name_raw.trim();
        if name.is_empty() || !seen.insert(name.to_lowercase()) {
            continue;
        }

        // Locate the opening `(` of this defun/procedure expression to span nested defuns accurately
        let open_pos = code[whole.start()..whole.end()]
            .find('(')
            .map(|rel| whole.start() + rel)
            .unwrap_or(whole.start());
        let body_end = find_matching_paren_end(code, open_pos);
        let body = code[whole.start()..body_end].to_string();

        results.push(ProcedureInfo {
            name: name.to_string(),
            zero_arg_callable: is_zero_arg_param_list(params_raw),
            body,
        });
    }
    results
}

fn score_and_pick_entry(
    file_name_hint: &str,
    commands: &mut [SkillCommandEntry],
    procs: &[ProcedureInfo],
) -> String {
    // Identify direct and 2-hop indirect form-opening procedures
    let mut direct_form: HashSet<String> = HashSet::new();
    for p in procs {
        if p.body.contains("axlFormCreate") || p.body.contains("axlFormDisplay") {
            direct_form.insert(p.name.to_lowercase());
        }
    }

    let mut indirect_form: HashSet<String> = direct_form.clone();
    for _hop in 0..2 {
        let snapshot: Vec<String> = indirect_form.iter().cloned().collect();
        for p in procs {
            let low = p.name.to_lowercase();
            if indirect_form.contains(&low) {
                continue;
            }
            let body_low = p.body.to_lowercase();
            if snapshot.iter().any(|target| body_low.contains(target.as_str())) {
                indirect_form.insert(low);
            }
        }
    }

    let stem = Path::new(file_name_hint)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    // 1. If axlCmdRegister commands exist, rank them and pick the highest-scoring primary command
    if !commands.is_empty() {
        let mut scored: Vec<(i32, usize)> = commands
            .iter()
            .enumerate()
            .map(|(idx, c)| {
                let fl = c.function.to_lowercase();
                let cl = c.command.to_lowercase();
                let mut score = 100i32;

                if direct_form.contains(&fl) {
                    score += 45;
                } else if indirect_form.contains(&fl) {
                    score += 35;
                }
                if ["main", "start", "ui", "choose", "form", "init"]
                    .iter()
                    .any(|kw| fl.contains(kw) || cl.contains(kw))
                {
                    score += 18;
                }
                if ["clear", "restore", "setenv", "help", "skip", "rmdrc", "delete"]
                    .iter()
                    .any(|kw| fl.contains(kw) || cl.contains(kw))
                {
                    score -= 22;
                }
                if !stem.is_empty() {
                    let cl_norm = cl.replace(' ', "_");
                    if fl.contains(&stem) || stem.contains(&fl) || stem.contains(&cl_norm) {
                        score += 10;
                    }
                }
                if idx == 0 {
                    score += 5;
                }
                (score, idx)
            })
            .collect();

        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let ordered: Vec<SkillCommandEntry> = scored
            .iter()
            .map(|(_, idx)| commands[*idx].clone())
            .collect();
        commands.clone_from_slice(&ordered);
        return commands[0].function.clone();
    }

    // 2. Fallback when no axlCmdRegister exists: prefer zero-arg form-opening procedure
    let mut best_name: Option<String> = None;
    let mut best_score = i32::MIN;
    for (idx, p) in procs.iter().enumerate() {
        let low = p.name.to_lowercase();
        let mut score = 0i32;
        if p.zero_arg_callable {
            score += 50;
        } else {
            score -= 45;
        }
        if direct_form.contains(&low) {
            score += 45;
        } else if indirect_form.contains(&low) {
            score += 30;
        }
        if is_likely_callback_name(&p.name) {
            score -= 70;
        }
        if ["main", "start", "run", "form", "ui"]
            .iter()
            .any(|kw| low.contains(kw))
        {
            score += 12;
        }
        if !stem.is_empty() && (low.contains(&stem) || stem.contains(&low)) {
            score += 10;
        }
        if idx == 0 {
            score += 3;
        }
        if score > best_score {
            best_score = score;
            best_name = Some(p.name.clone());
        }
    }

    best_name.unwrap_or_else(|| "__top_level__".to_string())
}

fn extract_risk_warnings(code: &str) -> Vec<String> {
    let checks: &[(&str, &str)] = &[
        (r"\b(?:shell|system|csh|sh)\s*\(|\(\s*(?:shell|system|csh|sh)\b", "Contains OS shell execution calls (shell/system)."),
        (r"\b(?:deleteFile|deleteDir)\s*\(|\(\s*(?:deleteFile|deleteDir)\b", "Contains file deletion calls (deleteFile/deleteDir)."),
        (r"\bipcBeginProcess\s*\(|\(\s*ipcBeginProcess\b", "Spawns external processes via ipcBeginProcess."),
    ];
    let mut warnings = Vec::new();
    for (pattern, message) in checks {
        if let Ok(re) = Regex::new(pattern) {
            if re.is_match(code) {
                warnings.push((*message).to_string());
            }
        }
    }
    warnings
}

// =============================================================================
// Allegro FORM_DEFN VERSION=2 Parser
// =============================================================================

#[derive(Debug, Clone)]
struct FormToken {
    value: String,
    quoted: bool,
}

fn tokenize_form_line(line: &str) -> Vec<FormToken> {
    let mut tokens = Vec::new();
    let chars: Vec<char> = line.chars().collect();
    let len = chars.len();
    let mut i = 0usize;

    while i < len {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        // Comment outside quotes
        if ch == '#' {
            break;
        }
        if ch == '"' {
            i += 1;
            let mut buf = String::new();
            while i < len {
                let c = chars[i];
                if c == '\\' && i + 1 < len {
                    let next = chars[i + 1];
                    match next {
                        'n' => buf.push('\n'),
                        't' => buf.push('\t'),
                        'r' => buf.push('\r'),
                        other => buf.push(other),
                    }
                    i += 2;
                    continue;
                }
                if c == '"' {
                    i += 1;
                    break;
                }
                buf.push(c);
                i += 1;
            }
            tokens.push(FormToken {
                value: buf,
                quoted: true,
            });
            continue;
        }
        // Bareword token (stop at whitespace, quote, comma)
        if ch == ',' {
            i += 1;
            continue;
        }
        let start = i;
        while i < len && !chars[i].is_whitespace() && chars[i] != '"' && chars[i] != ',' && chars[i] != '#' {
            i += 1;
        }
        let raw: String = chars[start..i].iter().collect();
        if !raw.is_empty() {
            tokens.push(FormToken {
                value: raw,
                quoted: false,
            });
        }
    }
    tokens
}

fn parse_i32_token(tokens: &[FormToken], idx: usize, default_val: i32) -> i32 {
    tokens
        .get(idx)
        .and_then(|t| t.value.trim_end_matches('.').parse::<f64>().ok())
        .map(|n| n.round() as i32)
        .unwrap_or(default_val)
}

fn parse_f64_token(tokens: &[FormToken], idx: usize) -> Option<f64> {
    tokens
        .get(idx)
        .and_then(|t| t.value.trim_end_matches('.').parse::<f64>().ok())
}

pub fn parse_allegro_form(raw_text: &str) -> VirtualFormSchema {
    let mut title = String::new();
    let mut port_width = 0i32;
    let mut port_height = 0i32;
    let mut tabs: Vec<FormTabDef> = Vec::new();
    let mut groups: Vec<FormGroupDef> = Vec::new();
    let mut texts: Vec<FormTextDef> = Vec::new();
    let mut fields: Vec<FormFieldDef> = Vec::new();
    let mut popups: HashMap<String, Vec<FormPopupOption>> = HashMap::new();
    let mut unsupported_fields: Vec<String> = Vec::new();

    #[derive(Debug)]
    enum Section {
        Root,
        Popup { name: String, pairs: Vec<FormToken> },
        Text { item: FormTextDef },
        Group { item: FormGroupDef },
        Field { item: FormFieldDef },
    }

    let mut section = Section::Root;
    let mut active_tabset_name: Option<String> = None;
    let mut active_tabset_rect = (0i32, 0i32, 0i32, 0i32);
    let mut current_tab_index: Option<usize> = None;

    let finalize_popup = |name: String,
                          tokens: Vec<FormToken>,
                          popups: &mut HashMap<String, Vec<FormPopupOption>>| {
        let key = name.trim_matches(|c| c == '<' || c == '>').to_uppercase();
        if key.is_empty() {
            return;
        }
        let filtered: Vec<FormToken> = tokens
            .into_iter()
            .filter(|t| t.quoted || (t.value != "." && t.value != ","))
            .collect();
        let mut opts = Vec::new();
        let mut idx = 0usize;
        while idx < filtered.len() {
            let label = filtered[idx].value.trim_end_matches('.').to_string();
            let value = if idx + 1 < filtered.len() {
                let v = filtered[idx + 1].value.trim_end_matches('.').to_string();
                idx += 2;
                v
            } else {
                idx += 1;
                label.clone()
            };
            if !label.is_empty() || !value.is_empty() {
                opts.push(FormPopupOption { label, value });
            }
        }
        popups.insert(key, opts);
    };

    for raw_line in raw_text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let tokens = tokenize_form_line(trimmed);
        if tokens.is_empty() {
            continue;
        }
        let kw = tokens[0].value.to_uppercase();

        // Handle multi-line POPUP continuation before dispatching top-level keywords
        if let Section::Popup { .. } = &section {
            let is_top_boundary = matches!(
                kw.as_str(),
                "POPUP"
                    | "TILE"
                    | "ENDTILE"
                    | "HEADER"
                    | "PORT"
                    | "FIELD"
                    | "TEXT"
                    | "GROUP"
                    | "TABSET"
                    | "TAB"
                    | "ENDFORM"
            );
            if is_top_boundary {
                if let Section::Popup { name, pairs } = std::mem::replace(&mut section, Section::Root) {
                    finalize_popup(name, pairs, &mut popups);
                }
            } else {
                let ends_popup = trimmed.ends_with('.');
                if let Section::Popup { pairs, .. } = &mut section {
                    pairs.extend(tokens);
                }
                if ends_popup {
                    if let Section::Popup { name, pairs } =
                        std::mem::replace(&mut section, Section::Root)
                    {
                        finalize_popup(name, pairs, &mut popups);
                    }
                }
                continue;
            }
        }

        match &mut section {
            Section::Text { item } => match kw.as_str() {
                "ENDTEXT" => {
                    if let Section::Text { item } = std::mem::replace(&mut section, Section::Root) {
                        texts.push(item);
                    }
                }
                "TLOC" | "FLOC" => {
                    item.x = parse_i32_token(&tokens, 1, item.x);
                    item.y = parse_i32_token(&tokens, 2, item.y);
                }
                "OPTIONS" => {
                    for tok in tokens.iter().skip(1) {
                        if tok.value.eq_ignore_ascii_case("bold") {
                            item.bold = true;
                        }
                    }
                }
                _ => {}
            },
            Section::Group { item } => match kw.as_str() {
                "ENDGROUP" => {
                    if let Section::Group { item } = std::mem::replace(&mut section, Section::Root) {
                        groups.push(item);
                    }
                }
                "GLOC" | "FLOC" => {
                    item.x = parse_i32_token(&tokens, 1, item.x);
                    item.y = parse_i32_token(&tokens, 2, item.y);
                }
                "GSIZE" | "FSIZE" => {
                    item.width = parse_i32_token(&tokens, 1, item.width);
                    item.height = parse_i32_token(&tokens, 2, item.height);
                }
                // Some forms nest FIELD/TEXT inside GROUP without closing GROUP first
                "FIELD" | "TEXT" => {
                    if let Section::Group { item } = std::mem::replace(&mut section, Section::Root) {
                        groups.push(item);
                    }
                    // Fall through to root handling below by re-matching
                    if kw == "FIELD" {
                        let name = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                        section = Section::Field {
                            item: FormFieldDef {
                                name,
                                kind: "unknown".to_string(),
                                raw_type: String::new(),
                                label: String::new(),
                                x: 0,
                                y: 0,
                                width: 12,
                                height: 2,
                                max_len: None,
                                decimal: None,
                                min: None,
                                max: None,
                                default_value: Value::Null,
                                radio_group: None,
                                popup_name: None,
                                multiselect: false,
                                disabled: false,
                                info: None,
                                tab_index: current_tab_index,
                            },
                        };
                    } else if kw == "TEXT" {
                        let label = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                        let name = tokens.get(2).map(|t| t.value.clone());
                        section = Section::Text {
                            item: FormTextDef {
                                text: label,
                                name,
                                x: 0,
                                y: 0,
                                bold: false,
                                tab_index: current_tab_index,
                            },
                        };
                    }
                }
                _ => {}
            },
            Section::Field { item } => match kw.as_str() {
                "ENDFIELD" => {
                    if let Section::Field { mut item } =
                        std::mem::replace(&mut section, Section::Root)
                    {
                        if item.kind == "unknown" && item.popup_name.is_some() {
                            item.kind = "popup".to_string();
                        }
                        if item.kind == "unsupported" {
                            unsupported_fields.push(format!("{} ({})", item.name, item.raw_type));
                        }
                        fields.push(item);
                    }
                }
                "FLOC" => {
                    item.x = parse_i32_token(&tokens, 1, item.x);
                    item.y = parse_i32_token(&tokens, 2, item.y);
                }
                "FSIZE" => {
                    item.width = parse_i32_token(&tokens, 1, item.width);
                    item.height = parse_i32_token(&tokens, 2, item.height);
                }
                "STRFILLIN" => {
                    item.kind = "strfillin".to_string();
                    item.raw_type = "STRFILLIN".to_string();
                    item.width = parse_i32_token(&tokens, 1, 16);
                    item.max_len = tokens.get(2).and_then(|t| t.value.parse::<i32>().ok());
                    item.height = 2;
                }
                "INTFILLIN" => {
                    item.kind = "intfillin".to_string();
                    item.raw_type = "INTFILLIN".to_string();
                    item.width = parse_i32_token(&tokens, 1, 10);
                    item.max_len = tokens.get(2).and_then(|t| t.value.parse::<i32>().ok());
                    item.height = 2;
                }
                "REALFILLIN" => {
                    item.kind = "realfillin".to_string();
                    item.raw_type = "REALFILLIN".to_string();
                    item.width = parse_i32_token(&tokens, 1, 12);
                    item.max_len = tokens.get(2).and_then(|t| t.value.parse::<i32>().ok());
                    item.height = 2;
                }
                "TEXTEDIT" => {
                    item.kind = "textedit".to_string();
                    item.raw_type = "TEXTEDIT".to_string();
                    item.width = parse_i32_token(&tokens, 1, 30);
                    item.height = parse_i32_token(&tokens, 2, 6);
                }
                "MENUBUTTON" => {
                    item.kind = "button".to_string();
                    item.raw_type = "MENUBUTTON".to_string();
                    item.label = tokens.get(1).map(|t| t.value.clone()).unwrap_or_else(|| item.name.clone());
                    item.width = parse_i32_token(&tokens, 2, 10);
                    item.height = parse_i32_token(&tokens, 3, 3);
                }
                "CHECKLIST" => {
                    item.label = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                    if let Some(group_tok) = tokens.get(2) {
                        item.kind = "radio".to_string();
                        item.raw_type = "CHECKLIST_RADIO".to_string();
                        item.radio_group = Some(group_tok.value.clone());
                    } else {
                        item.kind = "checkbox".to_string();
                        item.raw_type = "CHECKLIST".to_string();
                    }
                    item.width = if item.label.trim().is_empty() {
                        3
                    } else {
                        (item.label.chars().count() as i32 + 5).max(8)
                    };
                    item.height = 2;
                }
                "ENUMSET" => {
                    item.kind = "popup".to_string();
                    item.raw_type = "ENUMSET".to_string();
                    item.width = parse_i32_token(&tokens, 1, 16);
                    item.height = 2;
                }
                "POP" => {
                    if let Some(pop_tok) = tokens.get(1) {
                        item.popup_name = Some(pop_tok.value.trim_matches(|c| c == '<' || c == '>').to_uppercase());
                    }
                    if item.kind == "unknown" {
                        item.kind = "popup".to_string();
                        item.raw_type = "POP".to_string();
                    }
                }
                "LIST" => {
                    item.kind = "list".to_string();
                    item.raw_type = "LIST".to_string();
                    item.label = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                    item.width = parse_i32_token(&tokens, 2, 24);
                    item.height = parse_i32_token(&tokens, 3, 8);
                }
                "INTSLIDEBAR" => {
                    item.kind = "slider".to_string();
                    item.raw_type = "INTSLIDEBAR".to_string();
                    item.width = parse_i32_token(&tokens, 1, 18);
                    item.height = parse_i32_token(&tokens, 2, 2);
                }
                "PROGRESS" => {
                    item.kind = "progress".to_string();
                    item.raw_type = "PROGRESS".to_string();
                    item.width = parse_i32_token(&tokens, 1, 24);
                    item.height = parse_i32_token(&tokens, 2, 2);
                }
                "COLOR" => {
                    item.kind = "color".to_string();
                    item.raw_type = "COLOR".to_string();
                    item.width = parse_i32_token(&tokens, 1, 4);
                    item.height = parse_i32_token(&tokens, 2, 2);
                }
                "GRID" | "TREEVIEW" | "THUMBNAIL" => {
                    item.kind = "unsupported".to_string();
                    item.raw_type = kw.clone();
                    if kw != "GRID" {
                        item.width = parse_i32_token(&tokens, 1, 24);
                        item.height = parse_i32_token(&tokens, 2, 8);
                    }
                }
                "TEXT" => {
                    // Dynamic text field inside FIELD block
                    if item.kind == "unknown" {
                        item.kind = "text".to_string();
                        item.raw_type = "TEXT".to_string();
                    }
                    if let Some(txt) = tokens.get(1) {
                        item.label = txt.value.clone();
                    }
                }
                "VALUE" => {
                    if let Some(tok) = tokens.get(1) {
                        if tok.quoted {
                            item.default_value = Value::String(tok.value.clone());
                        } else if tok.value.eq_ignore_ascii_case("t") || tok.value.eq_ignore_ascii_case("true") {
                            item.default_value = Value::Bool(true);
                        } else if tok.value.eq_ignore_ascii_case("nil") || tok.value.eq_ignore_ascii_case("false") {
                            item.default_value = Value::Bool(false);
                        } else if let Ok(n) = tok.value.parse::<i64>() {
                            item.default_value = Value::from(n);
                        } else if let Ok(f) = tok.value.parse::<f64>() {
                            item.default_value = Value::from(f);
                        } else {
                            item.default_value = Value::String(tok.value.clone());
                        }
                    }
                }
                "MIN" => {
                    item.min = parse_f64_token(&tokens, 1);
                }
                "MAX" => {
                    item.max = parse_f64_token(&tokens, 1);
                }
                "DECIMAL" => {
                    item.decimal = tokens.get(1).and_then(|t| t.value.parse::<i32>().ok());
                }
                "INFO" => {
                    item.info = tokens.get(1).map(|t| t.value.clone());
                }
                "OPTIONS" => {
                    for tok in tokens.iter().skip(1) {
                        let lower = tok.value.to_lowercase();
                        if lower == "multiselect" {
                            item.multiselect = true;
                        } else if lower == "disable" || lower == "disabled" {
                            item.disabled = true;
                        }
                    }
                }
                _ => {}
            },
            Section::Root => match kw.as_str() {
                "HEADER" => {
                    if let Some(t) = tokens.get(1) {
                        title = t.value.clone();
                    }
                }
                "PORT" => {
                    port_width = parse_i32_token(&tokens, 1, port_width);
                    port_height = parse_i32_token(&tokens, 2, port_height);
                }
                "POPUP" => {
                    // Format: POPUP <NAME> "lbl1" "val1", "lbl2" "val2".
                    // Note: sometimes `<NAME>"lbl1"` has no space between `>` and `"`.
                    if let Some(second) = tokens.get(1) {
                        let pop_name = second.value.clone();
                        let rest: Vec<FormToken> = tokens.into_iter().skip(2).collect();
                        if trimmed.ends_with('.') {
                            finalize_popup(pop_name, rest, &mut popups);
                        } else {
                            section = Section::Popup {
                                name: pop_name,
                                pairs: rest,
                            };
                        }
                    }
                }
                "TABSET" => {
                    active_tabset_name = tokens.get(1).map(|t| t.value.clone());
                    active_tabset_rect = (0, 0, port_width.max(50), port_height.max(20));
                }
                "FLOC" if active_tabset_name.is_some() && current_tab_index.is_none() => {
                    active_tabset_rect.0 = parse_i32_token(&tokens, 1, active_tabset_rect.0);
                    active_tabset_rect.1 = parse_i32_token(&tokens, 2, active_tabset_rect.1);
                }
                "FSIZE" if active_tabset_name.is_some() && current_tab_index.is_none() => {
                    active_tabset_rect.2 = parse_i32_token(&tokens, 1, active_tabset_rect.2);
                    active_tabset_rect.3 = parse_i32_token(&tokens, 2, active_tabset_rect.3);
                }
                "TAB" => {
                    let tab_title = tokens
                        .get(1)
                        .map(|t| t.value.clone())
                        .unwrap_or_else(|| format!("Tab {}", tabs.len() + 1));
                    let idx = tabs.len();
                    tabs.push(FormTabDef {
                        index: idx,
                        title: tab_title,
                        tabset_name: active_tabset_name.clone().unwrap_or_else(|| "tabset".to_string()),
                        x: active_tabset_rect.0,
                        y: active_tabset_rect.1,
                        width: active_tabset_rect.2,
                        height: active_tabset_rect.3,
                    });
                    current_tab_index = Some(idx);
                }
                "ENDTAB" => {
                    current_tab_index = None;
                }
                "ENDTABSET" => {
                    active_tabset_name = None;
                    current_tab_index = None;
                }
                "GROUP" => {
                    let grp_title = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                    if tokens.len() >= 6 {
                        // Inline single-line form: GROUP "title" x y w h
                        groups.push(FormGroupDef {
                            title: grp_title,
                            x: parse_i32_token(&tokens, 2, 0),
                            y: parse_i32_token(&tokens, 3, 0),
                            width: parse_i32_token(&tokens, 4, 30),
                            height: parse_i32_token(&tokens, 5, 8),
                            tab_index: current_tab_index,
                        });
                    } else {
                        section = Section::Group {
                            item: FormGroupDef {
                                title: grp_title,
                                x: 0,
                                y: 0,
                                width: 30,
                                height: 8,
                                tab_index: current_tab_index,
                            },
                        };
                    }
                }
                "TEXT" => {
                    let label = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                    let name = tokens.get(2).map(|t| t.value.clone());
                    section = Section::Text {
                        item: FormTextDef {
                            text: label,
                            name,
                            x: 0,
                            y: 0,
                            bold: false,
                            tab_index: current_tab_index,
                        },
                    };
                }
                "FIELD" => {
                    let name = tokens.get(1).map(|t| t.value.clone()).unwrap_or_default();
                    section = Section::Field {
                        item: FormFieldDef {
                            name,
                            kind: "unknown".to_string(),
                            raw_type: String::new(),
                            label: String::new(),
                            x: 0,
                            y: 0,
                            width: 12,
                            height: 2,
                            max_len: None,
                            decimal: None,
                            min: None,
                            max: None,
                            default_value: Value::Null,
                            radio_group: None,
                            popup_name: None,
                            multiselect: false,
                            disabled: false,
                            info: None,
                            tab_index: current_tab_index,
                        },
                    };
                }
                _ => {}
            },
            Section::Popup { .. } => {}
        }
    }

    // Flush any unterminated popup
    if let Section::Popup { name, pairs } = section {
        finalize_popup(name, pairs, &mut popups);
    }

    // Compute bounding box fallback if PORT omitted or smaller than content
    let mut max_x = port_width;
    let mut max_y = port_height;
    for g in &groups {
        max_x = max_x.max(g.x + g.width + 2);
        max_y = max_y.max(g.y + g.height + 2);
    }
    for f in &fields {
        max_x = max_x.max(f.x + f.width + 2);
        max_y = max_y.max(f.y + f.height + 2);
    }
    for t in &texts {
        let est_w = (t.text.chars().count() as i32).max(6);
        max_x = max_x.max(t.x + est_w + 2);
        max_y = max_y.max(t.y + 3);
    }
    for tab in &tabs {
        max_x = max_x.max(tab.x + tab.width + 2);
        max_y = max_y.max(tab.y + tab.height + 2);
    }
    if max_x <= 0 {
        max_x = 64;
    }
    if max_y <= 0 {
        max_y = 24;
    }

    VirtualFormSchema {
        title: if title.is_empty() {
            "Allegro SKILL Form".to_string()
        } else {
            title
        },
        width: max_x,
        height: max_y,
        tabs,
        groups,
        texts,
        fields,
        popups,
        unsupported_fields,
        raw_form_text: raw_text.to_string(),
    }
}

#[derive(Debug, Clone)]
enum FprintfArg {
    Literal(String),
    Dynamic,
}

fn unescape_skill_string_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('r') => {}
                Some('t') => out.push(' '),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => out.push(other),
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Strip trailing SKILL line comments (`;...`) outside double-quoted string literals.
fn strip_skill_line_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut i = 0usize;
    let mut in_str = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
            i += 1;
            continue;
        }
        if b == b';' {
            return &line[..i];
        }
        i += 1;
    }
    line
}

/// Tokenizes top-level SKILL arguments after `fprintf(port ` or `(fprintf port `.
fn parse_fprintf_call_on_line(line: &str) -> Option<(String, Vec<FprintfArg>)> {
    let clean = strip_skill_line_comment(line).trim();
    if clean.is_empty() {
        return None;
    }
    let lower = clean.to_ascii_lowercase();
    let fp_idx = lower.find("fprintf")?;
    let after_fp = &clean[fp_idx + "fprintf".len()..];
    let after_trimmed = after_fp.trim_start();

    // Locate the argument slice inside `fprintf(...)` or `(fprintf ...)`
    let args_slice = if let Some(rest) = after_trimmed.strip_prefix('(') {
        rest.trim_end().trim_end_matches(')').trim()
    } else if clean[..fp_idx].trim_end().ends_with('(') {
        after_trimmed.trim_end().trim_end_matches(')').trim()
    } else {
        return None;
    };

    // Tokenize arguments: [port, fmt_string, arg1, arg2, ...]
    let chars: Vec<char> = args_slice.chars().collect();
    let len = chars.len();
    let mut i = 0usize;
    let mut raw_tokens: Vec<(bool, String)> = Vec::new(); // (is_string, text)

    while i < len {
        while i < len && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }
        if chars[i] == '"' {
            i += 1;
            let mut buf = String::new();
            while i < len {
                let c = chars[i];
                i += 1;
                if c == '\\' && i < len {
                    buf.push('\\');
                    buf.push(chars[i]);
                    i += 1;
                    continue;
                }
                if c == '"' {
                    break;
                }
                buf.push(c);
            }
            raw_tokens.push((true, unescape_skill_string_literal(&buf)));
        } else if chars[i] == '(' {
            // Skip balanced parenthesized expression (dynamic arg or port expr)
            let start = i;
            let mut depth = 0i32;
            let mut in_s = false;
            while i < len {
                let c = chars[i];
                if in_s {
                    if c == '\\' && i + 1 < len {
                        i += 2;
                        continue;
                    }
                    if c == '"' {
                        in_s = false;
                    }
                    i += 1;
                    continue;
                }
                match c {
                    '"' => in_s = true,
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth <= 0 {
                            i += 1;
                            break;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            let expr: String = chars[start..i].iter().collect();
            raw_tokens.push((false, expr));
        } else {
            let start = i;
            while i < len && !chars[i].is_whitespace() && chars[i] != ')' && chars[i] != '(' {
                i += 1;
            }
            let tok: String = chars[start..i].iter().collect();
            if !tok.is_empty() {
                raw_tokens.push((false, tok));
            }
            if i < len && chars[i] == ')' {
                break;
            }
        }
    }

    // Need at least [port, format_string]
    if raw_tokens.len() < 2 || !raw_tokens[1].0 {
        return None;
    }
    let fmt = raw_tokens[1].1.clone();
    let mut args = Vec::new();
    for (is_str, text) in raw_tokens.into_iter().skip(2) {
        if is_str {
            args.push(FprintfArg::Literal(text));
        } else if text.parse::<f64>().is_ok() {
            args.push(FprintfArg::Literal(text));
        } else {
            args.push(FprintfArg::Dynamic);
        }
    }
    Some((fmt, args))
}

fn expand_fprintf_format(fmt: &str, args: &[FprintfArg]) -> (String, bool) {
    let chars: Vec<char> = fmt.chars().collect();
    let len = chars.len();
    let mut i = 0usize;
    let mut arg_idx = 0usize;
    let mut out = String::with_capacity(fmt.len() + 16);
    let mut had_unresolved = false;

    while i < len {
        if chars[i] == '%' && i + 1 < len {
            if chars[i + 1] == '%' {
                out.push('%');
                i += 2;
                continue;
            }
            // Scan printf conversion specifier: %[flags][width][.prec][len]<spec>
            let mut j = i + 1;
            while j < len && matches!(chars[j], '-' | '+' | ' ' | '#' | '0') {
                j += 1;
            }
            while j < len && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j < len && chars[j] == '.' {
                j += 1;
                while j < len && chars[j].is_ascii_digit() {
                    j += 1;
                }
            }
            while j < len && matches!(chars[j], 'h' | 'l' | 'L') {
                j += 1;
            }
            if j < len
                && matches!(
                    chars[j],
                    's' | 'S' | 'd' | 'D' | 'i' | 'u' | 'x' | 'X' | 'o' | 'f' | 'F' | 'g' | 'G' | 'e' | 'E' | 'c' | 'L'
                )
            {
                match args.get(arg_idx) {
                    Some(FprintfArg::Literal(val)) => out.push_str(val),
                    _ => {
                        had_unresolved = true;
                        let spec: String = chars[i..=j].iter().collect();
                        out.push_str(&spec);
                    }
                }
                arg_idx += 1;
                i = j + 1;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    (out, had_unresolved)
}

/// Best-effort static `.form` extraction for offline UI preview (when Allegro is not connected).
fn try_extract_static_form_text(skill_source: &str, source_dir: &str) -> Option<String> {
    // 1. Look for referenced `.form` filenames in the source directory
    if !source_dir.trim().is_empty() {
        let re_form_ref = Regex::new(r#""([^"\r\n]+\.form)""#).ok()?;
        for caps in re_form_ref.captures_iter(skill_source) {
            if let Some(m) = caps.get(1) {
                let candidate = Path::new(source_dir).join(m.as_str());
                if candidate.is_file() {
                    if let Ok(text) = read_text_auto_encoding(&candidate) {
                        if text.contains("FILE_TYPE") || text.contains("FORM") {
                            return Some(text);
                        }
                    }
                }
            }
        }
    }

    // 2. Try extracting inline `fprintf(port "...")` lines between FILE_TYPE=FORM_DEFN and ENDFORM
    let mut lines = Vec::new();
    let mut capturing = false;
    let mut unresolved_count = 0usize;
    let re_quoted = Regex::new(r#""((?:\\.|[^"\\])*)""#).ok()?;
    for line in skill_source.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with(';') {
            continue;
        }
        if !capturing && line.contains("FILE_TYPE") && line.contains("FORM_DEFN") {
            capturing = true;
        }
        if capturing {
            if let Some((fmt, args)) = parse_fprintf_call_on_line(line) {
                let (expanded, had_unresolved) = expand_fprintf_format(&fmt, &args);
                if had_unresolved {
                    unresolved_count += 1;
                }
                lines.push(expanded);
            } else {
                // Non-fprintf line: collect quoted literals on the comment-stripped line
                let clean = strip_skill_line_comment(line);
                for caps in re_quoted.captures_iter(clean) {
                    if let Some(m) = caps.get(1) {
                        lines.push(unescape_skill_string_literal(m.as_str()));
                    }
                }
            }
            if line.contains("ENDFORM") {
                break;
            }
        }
    }
    if lines.is_empty() {
        return None;
    }

    let assembled = lines.join("\n");
    // Never render a broken static preview full of unexpanded `%s` / `%d` placeholders
    if unresolved_count > 0 {
        let re_broken_directive = Regex::new(
            r"(?im)^\s*(?:HEADER|FIELD|FLOC|FSIZE|PORT|MENUBUTTON|CHECKLIST|TEXT|GROUP|TAB)\b.*%[sdif]",
        )
        .ok()?;
        if re_broken_directive.is_match(&assembled) {
            return None;
        }
    }
    Some(assembled)
}

// =============================================================================
// Built-in Demo Allegro SKILL (Real Bidirectional Closed-Loop Showcase)
// =============================================================================

const DEMO_SKILL_FILE_NAME: &str = "boomflow_board_inspector_demo.il";

const DEMO_SKILL_SOURCE: &str = r#"/* BoomFlow Custom SKILL Hosting Demo — Allegro Board Inspector & Quick Grid
 *
 * A 100% authentic Allegro SKILL script using standard axlCmdRegister +
 * dynamically generated FORM_DEFN VERSION=2 + axlForm* callbacks.
 * Upload it (or any of your own .il files) to BoomFlow to experience full
 * UI takeover and live bidirectional Allegro execution.
 */

axlCmdRegister("bf_demo_inspector" 'bf_demo_inspector_start ?cmdType "general")

procedure( bf_demo_inspector_read_board_info()
let((designName units etchGroup layers layerCount curGrid gridVal)
	designName = "No design open"
	units = "mils"
	layers = nil
	gridVal = 5.0

	when(axlDBGetDesign()
		designName = or(axlCurrentDesign() "unnamed.brd")
		let((param)
			param = axlGetParam("paramDesign")
			when(param && param->units
				units = param->units
			)
		)
		etchGroup = axlGetParam("paramLayerGroup:ETCH")
		when(etchGroup && etchGroup->groupMembers
			layers = etchGroup->groupMembers
		)
		curGrid = axlDBGridGet("TOP")
		when(curGrid && numberp(curGrid->xGrids)
			gridVal = curGrid->xGrids
		)
	)
	layerCount = length(layers)
	list(designName units layerCount layers gridVal)
)
)

procedure( bf_demo_inspector_build_form_file()
let((tmpDir formPath port)
	tmpDir = or(getShellEnvVar("TEMP") getWorkingDir())
	formPath = strcat(axlOSSlash(tmpDir) "/bf_demo_inspector.form")
	port = outfile(formPath "w")
	fprintf(port "FILE_TYPE=FORM_DEFN VERSION=2\n")
	fprintf(port "FORM AUTOGREYTEXT\n")
	fprintf(port "FIXED\n")
	fprintf(port "PORT 68 28\n")
	fprintf(port "HEADER \"Allegro Board Inspector & Grid Helper (SKILL Demo)\"\n")
	fprintf(port "\n")
	fprintf(port "POPUP <GRID_PRESET> \"1.0\" \"1.0\", \"5.0\" \"5.0\", \"10.0\" \"10.0\", \"25.0\" \"25.0\", \"50.0\" \"50.0\".\n")
	fprintf(port "\n")
	fprintf(port "TILE\n")
	fprintf(port "\n")
	fprintf(port "TABSET \"main_tabs\"\n")
	fprintf(port "FLOC 1 1\n")
	fprintf(port "FSIZE 66 23\n")
	fprintf(port "\n")
	fprintf(port "TAB \"Board & Grid\"\n")
	fprintf(port "\n")
	fprintf(port "GROUP \"Active Allegro Design\"\n")
	fprintf(port "GLOC 2 1\n")
	fprintf(port "GSIZE 62 9\n")
	fprintf(port "ENDGROUP\n")
	fprintf(port "\n")
	fprintf(port "TEXT \"Design Name:\"\n")
	fprintf(port "TLOC 4 3\n")
	fprintf(port "ENDTEXT\n")
	fprintf(port "\n")
	fprintf(port "FIELD design_name\n")
	fprintf(port "FLOC 18 3\n")
	fprintf(port "STRFILLIN 30 128\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "TEXT \"Design Units:\"\n")
	fprintf(port "TLOC 4 5\n")
	fprintf(port "ENDTEXT\n")
	fprintf(port "\n")
	fprintf(port "FIELD design_units\n")
	fprintf(port "FLOC 18 5\n")
	fprintf(port "STRFILLIN 14 32\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "TEXT \"ETCH Layers:\"\n")
	fprintf(port "TLOC 36 5\n")
	fprintf(port "ENDTEXT\n")
	fprintf(port "\n")
	fprintf(port "FIELD layer_count\n")
	fprintf(port "FLOC 50 5\n")
	fprintf(port "INTFILLIN 8 8\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_refresh\n")
	fprintf(port "FLOC 4 7\n")
	fprintf(port "MENUBUTTON \"Refresh Board Info\" 22 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "GROUP \"Quick Working Grid\"\n")
	fprintf(port "GLOC 2 11\n")
	fprintf(port "GSIZE 62 11\n")
	fprintf(port "ENDGROUP\n")
	fprintf(port "\n")
	fprintf(port "TEXT \"Grid Preset:\"\n")
	fprintf(port "TLOC 4 13\n")
	fprintf(port "ENDTEXT\n")
	fprintf(port "\n")
	fprintf(port "FIELD grid_preset\n")
	fprintf(port "FLOC 18 13\n")
	fprintf(port "ENUMSET 14\n")
	fprintf(port "POP \"GRID_PRESET\"\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD unit_mil\n")
	fprintf(port "FLOC 38 13\n")
	fprintf(port "CHECKLIST \"mil\" \"grid_unit_grp\"\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD unit_mm\n")
	fprintf(port "FLOC 48 13\n")
	fprintf(port "CHECKLIST \"mm\" \"grid_unit_grp\"\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD custom_enable\n")
	fprintf(port "FLOC 4 16\n")
	fprintf(port "CHECKLIST \"Enable Custom Grid Value\"\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "TEXT \"Grid Value:\"\n")
	fprintf(port "TLOC 34 16\n")
	fprintf(port "ENDTEXT\n")
	fprintf(port "\n")
	fprintf(port "FIELD grid_value\n")
	fprintf(port "FLOC 46 16\n")
	fprintf(port "REALFILLIN 12 16\n")
	fprintf(port "DECIMAL 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_apply_grid\n")
	fprintf(port "FLOC 4 19\n")
	fprintf(port "MENUBUTTON \"Apply Grid to Allegro\" 24 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "ENDTAB\n")
	fprintf(port "\n")
	fprintf(port "TAB \"Conductive Layers\"\n")
	fprintf(port "\n")
	fprintf(port "TEXT \"Filter Keyword:\"\n")
	fprintf(port "TLOC 3 2\n")
	fprintf(port "ENDTEXT\n")
	fprintf(port "\n")
	fprintf(port "FIELD layer_filter\n")
	fprintf(port "FLOC 18 2\n")
	fprintf(port "STRFILLIN 26 64\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_filter\n")
	fprintf(port "FLOC 47 2\n")
	fprintf(port "MENUBUTTON \"Filter\" 12 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD layer_list\n")
	fprintf(port "FLOC 3 5\n")
	fprintf(port "LIST \"\" 58 11\n")
	fprintf(port "OPTIONS multiselect\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_sel_all\n")
	fprintf(port "FLOC 3 18\n")
	fprintf(port "MENUBUTTON \"Select All\" 14 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_sel_none\n")
	fprintf(port "FLOC 19 18\n")
	fprintf(port "MENUBUTTON \"Clear\" 12 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_log_layers\n")
	fprintf(port "FLOC 34 18\n")
	fprintf(port "MENUBUTTON \"Report Selected Layers\" 27 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "ENDTAB\n")
	fprintf(port "ENDTABSET\n")
	fprintf(port "\n")
	fprintf(port "FIELD btn_close\n")
	fprintf(port "FLOC 54 25\n")
	fprintf(port "MENUBUTTON \"Close\" 12 3\n")
	fprintf(port "ENDFIELD\n")
	fprintf(port "\n")
	fprintf(port "ENDTILE\n")
	fprintf(port "ENDFORM\n")
	close(port)
	formPath
)
)

procedure( bf_demo_inspector_populate(form filterText)
let((info designName units layerCount layers gridVal kw matched)
	info = bf_demo_inspector_read_board_info()
	designName = nth(0 info)
	units = nth(1 info)
	layerCount = nth(2 info)
	layers = nth(3 info)
	gridVal = nth(4 info)

	axlFormSetField(form "design_name" designName)
	axlFormSetField(form "design_units" units)
	axlFormSetField(form "layer_count" layerCount)
	axlFormSetFieldEditable(form "design_name" nil)
	axlFormSetFieldEditable(form "design_units" nil)
	axlFormSetFieldEditable(form "layer_count" nil)

	axlFormListDeleteAll(form "layer_list")
	kw = lowerCase(or(filterText ""))
	matched = nil
	foreach(lyr layers
		when(kw == "" || nindex(lowerCase(lyr) kw)
			matched = cons(lyr matched)
		)
	)
	matched = reverse(matched)
	when(matched
		axlFormListAddItem(form "layer_list" matched -1)
	)
	axlFormMsg(form "info" sprintf(nil "Loaded design '%s' (%d ETCH layers, current grid %.3f %s)" designName layerCount gridVal units))
	t
)
)

procedure( bf_demo_inspector_apply_grid(form)
let((rawVal val isMm curUnit setGrid grid)
	unless(axlDBGetDesign()
		axlFormMsg(form "warn" "No active Allegro design is open.")
		return(nil)
	)
	rawVal = axlFormGetField(form "grid_value")
	val = if(stringp(rawVal) then atof(rawVal) else rawVal)
	unless(numberp(val) && val > 0.0
		axlFormMsg(form "warn" "Grid value must be greater than 0.")
		return(nil)
	)
	isMm = axlFormGetField(form "unit_mm")
	curUnit = axlGetParam("paramDesign")->units
	setGrid = val
	if(isMm then
		case(curUnit
			("mils" setGrid = val * 39.37)
			("millimeters" setGrid = val)
			("inches" setGrid = val * 0.03937)
			("microns" setGrid = val * 1000.0)
			(t setGrid = val)
		)
	else
		case(curUnit
			("mils" setGrid = val)
			("millimeters" setGrid = val / 39.37)
			("inches" setGrid = val / 1000.0)
			("microns" setGrid = val * 25.4)
			(t setGrid = val)
		)
	)
	grid = axlDBGridGet("TOP")
	when(grid
		grid->name = 'all
		grid->xGrids = setGrid
		grid->yGrids = setGrid
		axlDBGridSet(grid)
		axlFormMsg(form "info" sprintf(nil "Applied Allegro grid: %.3f %s (board value: %.3f %s)" val if(isMm then "mm" else "mil") setGrid curUnit))
	)
	t
)
)

procedure( bf_demo_inspector_cb(form)
	case(form->doneState
		(3
			axlFormClose(form)
			return(t)
		)
	)
	case(form->curField
		("btn_refresh"
			bf_demo_inspector_populate(form axlFormGetField(form "layer_filter"))
		)
		("grid_preset"
			when(form->curValue
				axlFormSetField(form "grid_value" atof(sprintf(nil "%s" form->curValue)))
				axlFormMsg(form "info" sprintf(nil "Preset selected: %s" form->curValue))
			)
		)
		("custom_enable"
			axlFormSetFieldEditable(form "grid_value" form->curValue)
			axlFormMsg(form "info" if(form->curValue then "Custom grid input unlocked." else "Custom grid input locked (use preset)."))
		)
		("btn_apply_grid"
			bf_demo_inspector_apply_grid(form)
		)
		("btn_filter"
			bf_demo_inspector_populate(form axlFormGetField(form "layer_filter"))
		)
		("btn_sel_all"
			axlFormListSelAll(form "layer_list" t)
			axlFormMsg(form "info" sprintf(nil "Selected all %d layers." axlFormListGetCount(form "layer_list")))
		)
		("btn_sel_none"
			axlFormListSelAll(form "layer_list" nil)
			axlFormMsg(form "info" "Cleared layer selection.")
		)
		("btn_log_layers"
			let((sel)
				sel = axlFormListGetSelItems(form "layer_list")
				if(sel then
					printf(">>BF Demo Selected Layers: %L\n" sel)
					axlFormMsg(form "info" sprintf(nil "Reported %d layer(s): %s" length(sel) buildString(sel ", ")))
				else
					axlFormMsg(form "warn" "No layers selected in list.")
				)
			)
		)
		("btn_close"
			axlFormClose(form)
		)
	)
)

procedure( bf_demo_inspector_start()
let((formPath form)
	formPath = bf_demo_inspector_build_form_file()
	form = axlFormCreate('bf_demo_inspector_form formPath nil 'bf_demo_inspector_cb t)
	when(form
		axlFormSetField(form "unit_mil" t)
		axlFormSetField(form "unit_mm" nil)
		axlFormSetField(form "grid_preset" "5.0")
		axlFormSetField(form "grid_value" 5.0)
		axlFormSetField(form "custom_enable" t)
		axlFormSetFieldEditable(form "grid_value" t)
		axlFormSetField(form "layer_filter" "")
		bf_demo_inspector_populate(form "")
		axlFormDisplay(form)
	)
	t
)
)
"#;

// =============================================================================
// SKILL Bridge Serialization & Execution
// =============================================================================

fn escape_skill_string_for_file(text: &str) -> String {
    bridge::to_skill_literal_multiline(text)
}

fn value_to_skill_expr(val: &Value) -> String {
    match val {
        Value::Null => "nil".to_string(),
        Value::Bool(flag) => {
            if *flag {
                "t".to_string()
            } else {
                "nil".to_string()
            }
        }
        Value::Number(num) => num.to_string(),
        Value::String(s) => escape_skill_string_for_file(s),
        Value::Array(items) => {
            if items.is_empty() {
                "nil".to_string()
            } else {
                let inner = items
                    .iter()
                    .map(value_to_skill_expr)
                    .collect::<Vec<_>>()
                    .join(" ");
                format!("list({inner})")
            }
        }
        Value::Object(_) => escape_skill_string_for_file(&val.to_string()),
    }
}

fn write_sync_skill_file(
    sync_path: &Path,
    form_id: &str,
    all_fields: &HashMap<String, Value>,
    list_selections: &HashMap<String, Vec<String>>,
) -> CommandResult<()> {
    let mut script = String::new();
    let form_lit = escape_skill_string_for_file(form_id);
    for (field, value) in all_fields {
        let field_lit = escape_skill_string_for_file(field);
        let val_expr = value_to_skill_expr(value);
        script.push_str(&format!(
            "boomflow_vf_sync_field({form_lit} {field_lit} {val_expr})\n"
        ));
    }
    for (field, selected) in list_selections {
        let field_lit = escape_skill_string_for_file(field);
        let sel_expr = if selected.is_empty() {
            "nil".to_string()
        } else {
            let items = selected
                .iter()
                .map(|s| escape_skill_string_for_file(s))
                .collect::<Vec<_>>()
                .join(" ");
            format!("list({items})")
        };
        script.push_str(&format!(
            "boomflow_vf_sync_list_sel({form_lit} {field_lit} {sel_expr})\n"
        ));
    }
    fs::write(sync_path, script).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_SYNC_WRITE_FAILED",
            "Failed to write field sync script.",
            format!("{}: {}", sync_path.display(), error),
        )
    })
}

fn parse_host_snapshot(snapshot_path: &Path, elapsed_ms: u64) -> CommandResult<SkillHostResponse> {
    if !snapshot_path.is_file() {
        return Err(CommandError::new(
            "CUSTOM_SKILL_NO_SNAPSHOT",
            "Allegro SKILL host did not produce a snapshot.",
            format!("Expected snapshot at {}", snapshot_path.display()),
        ));
    }

    let raw_json = read_text_auto_encoding(snapshot_path)?;
    let _ = fs::remove_file(snapshot_path);

    let snapshot: RawHostSnapshot = serde_json::from_str(&raw_json).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_SNAPSHOT_PARSE_FAILED",
            "Failed to parse virtual form snapshot from Allegro.",
            format!("{error}\nPayload preview: {}", &raw_json.chars().take(400).collect::<String>()),
        )
    })?;

    let mut forms = Vec::with_capacity(snapshot.forms.len());
    for raw_form in snapshot.forms {
        let form_text = if !raw_form.form_text_file.trim().is_empty() {
            let p = PathBuf::from(&raw_form.form_text_file);
            let txt = read_text_auto_encoding(&p).unwrap_or_default();
            let _ = fs::remove_file(&p);
            txt
        } else {
            String::new()
        };

        let schema = parse_allegro_form(&form_text);
        let effective_title = raw_form
            .title_override
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| schema.title.clone());

        // Merge defaults from .form schema with live values from SKILL runtime
        let mut merged_values: HashMap<String, Value> = HashMap::new();
        for f in &schema.fields {
            if !f.default_value.is_null() {
                merged_values.insert(f.name.clone(), f.default_value.clone());
            }
        }
        // Build case-insensitive canonical name lookup from schema
        let canonical_map: HashMap<String, String> = schema
            .fields
            .iter()
            .map(|f| (f.name.to_lowercase(), f.name.clone()))
            .collect();

        for (k, v) in raw_form.fields {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_values.insert(canon, v);
        }

        let mut merged_editable: HashMap<String, bool> = HashMap::new();
        for f in &schema.fields {
            if f.disabled {
                merged_editable.insert(f.name.clone(), false);
            }
        }
        for (k, v) in raw_form.editable {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_editable.insert(canon, v);
        }

        let mut merged_visible: HashMap<String, bool> = HashMap::new();
        for (k, v) in raw_form.visible {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_visible.insert(canon, v);
        }

        let mut merged_decimals: HashMap<String, i32> = HashMap::new();
        for f in &schema.fields {
            if let Some(dec) = f.decimal {
                merged_decimals.insert(f.name.clone(), dec);
            }
        }
        for (k, v) in raw_form.decimals {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_decimals.insert(canon, v);
        }

        let mut merged_popups: HashMap<String, Vec<FormPopupOption>> = HashMap::new();
        for (k, v) in raw_form.popups {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_popups.insert(canon, v.unwrap_or_default());
        }

        let mut merged_lists: HashMap<String, Vec<String>> = HashMap::new();
        for (k, v) in raw_form.lists {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_lists.insert(canon, v.unwrap_or_default());
        }

        let mut merged_list_sel: HashMap<String, Vec<String>> = HashMap::new();
        for (k, v) in raw_form.list_selections {
            let canon = canonical_map
                .get(&k.to_lowercase())
                .cloned()
                .unwrap_or(k);
            merged_list_sel.insert(canon, v.unwrap_or_default());
        }

        forms.push(VirtualFormInstance {
            form_id: raw_form.form_id,
            form_file: raw_form.form_file,
            title: effective_title,
            displayed: raw_form.displayed,
            closed: raw_form.closed,
            status_message: raw_form.status_message,
            default_button: raw_form.default_button,
            active_tab: raw_form.active_tab,
            schema,
            values: merged_values,
            editable: merged_editable,
            visible: merged_visible,
            decimals: merged_decimals,
            dynamic_popups: merged_popups,
            lists: merged_lists,
            list_selections: merged_list_sel,
        });
    }

    Ok(SkillHostResponse {
        ok: snapshot.ok,
        error: snapshot.error,
        password_status: snapshot.password_status,
        launch_mode: snapshot.launch_mode,
        launched_command: snapshot.launched_command,
        elapsed_ms,
        active_form_id: snapshot.active_form_id,
        forms,
        registered_commands: snapshot.registered_commands,
        notices: snapshot.notices,
    })
}

fn execute_skill_host_expression(
    app: &AppHandle,
    expression: &str,
) -> CommandResult<crate::models::BridgeCommandResult> {
    let host_path = bridge::get_boomflow_runtime_root(app)?
        .join("Cadence")
        .join("allegro")
        .join("tools")
        .join(format!("{SKILL_HOST_TOOL_NAME}.il"));

    let load_lit = bridge::to_skill_path_literal(&host_path.to_string_lossy());
    let tool_lit = bridge::to_skill_literal(SKILL_HOST_TOOL_NAME);
    // Auto hot-reload skill_host.il from the session's active runtime if host version is older
    let wrapped = format!(
        "progn(unless(and(boundp('boomflow_vf_host_version) boomflow_vf_host_version == {SKILL_HOST_REQUIRED_VERSION} getd('boomflow_vf_launch) getd('bf_vf_call_unknown) getd('bf_vf_load) getd('bf_vf_axlUIWPrint) getd('boomflow_vf_cleanup_session)) if(getd('boomflow_ensure_tool_by_name) boomflow_ensure_tool_by_name({tool_lit} 'boomflow_vf_launch) boomflow_load_skill_file({load_lit}))) {expression})"
    );
    bridge::allegro_expression(app, &wrapped, SKILL_HOST_TIMEOUT_MS)
}

fn sweep_runtime_temp_files(app: &AppHandle) {
    let Ok(dir) = runtime_io_dir(app) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            let _ = fs::remove_file(&path);
        }
    }
}

fn cleanup_allegro_session_best_effort(app: &AppHandle, expected_skill_id: Option<&str>) {
    let exiting = crate::lifecycle::is_exiting();
    let _guard = if exiting {
        match skill_lifecycle_lock().try_lock() {
            Ok(guard) => guard,
            Err(_) => return,
        }
    } else {
        match skill_lifecycle_lock().lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    };
    let should_run_allegro = {
        let Ok(mut active) = active_skill_session().lock() else {
            return;
        };
        match (expected_skill_id, active.as_deref()) {
            (Some(exp), Some(cur)) if cur != exp => {
                // A newer custom SKILL has already taken ownership of Allegro; skip stale cleanup!
                return;
            }
            (Some(_), None) => {
                // Already cleaned up
                false
            }
            _ => {
                *active = None;
                true
            }
        }
    };

    if should_run_allegro {
        let allegro_ready = if exiting {
            bridge::peek_preferred_allegro_port().is_some()
        } else {
            let current_settings = settings::read_settings(app);
            bridge::get_bridge_status(&current_settings).bridge_ready
        };
        if allegro_ready {
            let cleanup_expr =
                "when(getd('boomflow_vf_cleanup_session) boomflow_vf_cleanup_session())";
            let timeout_ms = if exiting {
                900
            } else {
                SKILL_CLEANUP_TIMEOUT_MS
            };
            let _ = bridge::allegro_expression(app, cleanup_expr, timeout_ms);
        }
        if !exiting {
            let _ = app.emit(
                "custom-skill:scope-disposed",
                serde_json::json!({ "all": true }),
            );
        }
    }

    sweep_runtime_temp_files(app);
}

/// Scans a plain-text script for sibling `load("...")` / `loadi("...")` references
/// inside `source_dir`, rewrites plain-text sibling `.il` files into `skill_dir/deps`,
/// and returns `(lookup_key, rewritten_path)` pairs for `boomflow_vf_register_dep`.
fn prepare_sibling_dep_rewrites(
    skill_dir: &Path,
    source_dir: &str,
    raw_source: &str,
) -> Vec<(String, String)> {
    let source_dir_trimmed = source_dir.trim();
    if source_dir_trimmed.is_empty() {
        return Vec::new();
    }
    let base_dir = Path::new(source_dir_trimmed);
    if !base_dir.is_dir() {
        return Vec::new();
    }
    let Ok(re_load) = Regex::new(r#"(?i)\b(?:load|loadi)\s*\(\s*"([^"\r\n]+)"|\(\s*(?:load|loadi)\s+"([^"\r\n]+)""#) else {
        return Vec::new();
    };
    let deps_dir = skill_dir.join("deps");
    let mut visited: HashSet<String> = HashSet::new();
    let mut pairs: Vec<(String, String)> = Vec::new();

    for caps in re_load.captures_iter(raw_source) {
        if visited.len() >= 16 {
            break;
        }
        let raw_ref = caps
            .get(1)
            .or_else(|| caps.get(2))
            .map(|m| m.as_str().trim())
            .unwrap_or("");
        if raw_ref.is_empty() {
            continue;
        }
        let candidate = {
            let p = PathBuf::from(raw_ref);
            if p.is_absolute() && p.is_file() {
                p
            } else {
                let rel = base_dir.join(raw_ref);
                if rel.is_file() {
                    rel
                } else {
                    let with_ext = base_dir.join(format!("{raw_ref}.il"));
                    if with_ext.is_file() {
                        with_ext
                    } else {
                        continue;
                    }
                }
            }
        };
        let canon_key = candidate.to_string_lossy().replace('\\', "/").to_lowercase();
        if !visited.insert(canon_key) {
            continue;
        }
        let Ok(bytes) = fs::read(&candidate) else {
            continue;
        };
        let fname = candidate
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("dep.il");
        if detect_skill_file_kind(&bytes, fname) != "plain" {
            continue;
        }
        let (text, was_utf8) = decode_text_bytes(&bytes);
        let analysis = rewrite_and_analyze_skill_with_hint(&text, fname);
        if analysis.rewritten_call_count == 0 {
            continue;
        }
        if fs::create_dir_all(&deps_dir).is_err() {
            continue;
        }
        let safe_stem: String = fname
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .collect();
        let dep_out = deps_dir.join(format!("dep_{}_{safe_stem}.il", visited.len()));
        if write_skill_for_allegro(&dep_out, &analysis.rewritten_source, was_utf8).is_ok() {
            let out_str = dep_out.to_string_lossy().to_string();
            pairs.push((raw_ref.to_string(), out_str.clone()));
            pairs.push((candidate.to_string_lossy().to_string(), out_str));
        }
    }
    pairs
}

fn save_imported_skill_bytes(
    app: &AppHandle,
    original_file_name: String,
    original_path: String,
    source_dir: String,
    raw_bytes: Vec<u8>,
    custom_name: Option<String>,
    custom_desc: Option<String>,
    is_demo: bool,
) -> CommandResult<CustomSkillEntry> {
    let id = Uuid::new_v4().to_string();
    let skill_dir = custom_skills_root(app)?.join(&id);
    fs::create_dir_all(&skill_dir).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_STORAGE_FAILED",
            "Failed to create skill storage folder.",
            format!("{}: {}", skill_dir.display(), error),
        )
    })?;

    let file_kind = detect_skill_file_kind(&raw_bytes, &original_file_name).to_string();
    let stored_name = if file_kind == "context" {
        "original.cxt"
    } else {
        "original.il"
    };
    let stored_path = skill_dir.join(stored_name);

    // Always store raw original bytes verbatim — never corrupt encrypted binary or GBK bytes!
    fs::write(&stored_path, &raw_bytes).map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_WRITE_FAILED",
            "Failed to write original SKILL file.",
            format!("{}: {}", stored_path.display(), error),
        )
    })?;

    let (rewritten_path, analysis_opt) = if file_kind == "plain" {
        let (raw_source, source_was_utf8) = decode_text_bytes(&raw_bytes);
        let analysis = rewrite_and_analyze_skill_with_hint(&raw_source, &original_file_name);
        let rw_path = skill_dir.join("hosted.il");
        write_skill_for_allegro(&rw_path, &analysis.rewritten_source, source_was_utf8)?;
        (rw_path, Some(analysis))
    } else {
        // Encrypted .il/.ile/.eil and compiled .cxt run directly from untouched original bytes
        (stored_path.clone(), None)
    };

    let stem = Path::new(&original_file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("custom_skill")
        .to_string();
    let display_name = custom_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(stem);
    let description = custom_desc
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if is_demo {
                "Built-in Allegro Board Inspector & Quick Grid demo script.".to_string()
            } else {
                format!("Custom Allegro SKILL ({original_file_name})")
            }
        });

    let (
        detected_commands,
        detected_procedures,
        callable_procedures,
        entry_function,
        has_form_calls,
        is_interactive,
        rewritten_call_count,
        risk_warnings,
    ) = if let Some(analysis) = analysis_opt {
        (
            analysis.detected_commands,
            analysis.detected_procedures,
            analysis.callable_procedures,
            analysis.recommended_entry,
            analysis.has_form_calls,
            analysis.is_interactive,
            analysis.rewritten_call_count,
            analysis.risk_warnings,
        )
    } else {
        (
            Vec::new(),
            Vec::new(),
            Vec::new(),
            "__auto__".to_string(),
            false,
            false,
            0,
            Vec::new(),
        )
    };

    let now = now_unix_ms();

    let entry = CustomSkillEntry {
        id,
        name: display_name,
        description,
        original_file_name,
        original_path,
        source_dir,
        stored_path: stored_path.to_string_lossy().to_string(),
        rewritten_path: rewritten_path.to_string_lossy().to_string(),
        file_kind,
        is_interactive,
        has_saved_password: false,
        preferred_exec_mode: default_preferred_exec_mode(),
        detected_commands,
        detected_procedures,
        callable_procedures,
        entry_function,
        entry_user_selected: false,
        analyzer_version: SKILL_ANALYZER_VERSION,
        has_form_calls,
        rewritten_call_count,
        risk_warnings,
        is_demo,
        created_at: now,
        updated_at: now,
    };

    let mut registry = read_registry(app);
    registry.skills.insert(0, entry.clone());
    write_registry(app, &registry)?;
    Ok(entry)
}

/// Self-heal & re-analyze a single entry (e.g. heals encrypted `.il` files that were
/// previously corrupted by v2's text re-encoding if `original_path` still exists on disk).
fn reanalyze_entry_in_place(entry: &mut CustomSkillEntry) -> bool {
    let stored = PathBuf::from(&entry.stored_path);
    let skill_dir = stored.parent().map(Path::to_path_buf);

    // Sync saved password flag from disk
    if let Some(dir) = &skill_dir {
        entry.has_saved_password = has_persisted_password(dir);
    }

    // If original_path still exists on disk and turns out to be encrypted/context,
    // restore exact untouched binary bytes into stored_path automatically.
    let orig_disk = Path::new(&entry.original_path);
    if !entry.original_path.trim().is_empty() && orig_disk.is_file() {
        if let Ok(orig_bytes) = fs::read(orig_disk) {
            let disk_kind = detect_skill_file_kind(&orig_bytes, &entry.original_file_name);
            if disk_kind != "plain" {
                let _ = fs::write(&stored, &orig_bytes);
                entry.file_kind = disk_kind.to_string();
                entry.rewritten_path = entry.stored_path.clone();
                entry.has_form_calls = false;
                entry.is_interactive = false;
                entry.rewritten_call_count = 0;
                if !entry.entry_user_selected {
                    entry.entry_function = "__auto__".to_string();
                }
                entry.analyzer_version = SKILL_ANALYZER_VERSION;
                entry.updated_at = now_unix_ms();
                return true;
            }
        }
    }

    if !stored.is_file() {
        entry.analyzer_version = SKILL_ANALYZER_VERSION;
        return true;
    }

    let Ok(stored_bytes) = fs::read(&stored) else {
        entry.analyzer_version = SKILL_ANALYZER_VERSION;
        return true;
    };
    let kind = detect_skill_file_kind(&stored_bytes, &entry.original_file_name);
    entry.file_kind = kind.to_string();

    if kind != "plain" {
        entry.rewritten_path = entry.stored_path.clone();
        entry.has_form_calls = false;
        entry.is_interactive = false;
        entry.rewritten_call_count = 0;
        if !entry.entry_user_selected {
            entry.entry_function = "__auto__".to_string();
        }
        entry.analyzer_version = SKILL_ANALYZER_VERSION;
        entry.updated_at = now_unix_ms();
        return true;
    }

    let (raw, was_utf8) = decode_text_bytes(&stored_bytes);
    let analysis = rewrite_and_analyze_skill_with_hint(&raw, &entry.original_file_name);
    let rw_path = if entry.rewritten_path == entry.stored_path {
        skill_dir
            .map(|d| d.join("hosted.il"))
            .unwrap_or_else(|| PathBuf::from(&entry.rewritten_path))
    } else {
        PathBuf::from(&entry.rewritten_path)
    };
    let _ = write_skill_for_allegro(&rw_path, &analysis.rewritten_source, was_utf8);
    entry.rewritten_path = rw_path.to_string_lossy().to_string();
    entry.detected_commands = analysis.detected_commands;
    entry.detected_procedures = analysis.detected_procedures;
    entry.callable_procedures = analysis.callable_procedures;
    entry.has_form_calls = analysis.has_form_calls;
    entry.is_interactive = analysis.is_interactive;
    entry.rewritten_call_count = analysis.rewritten_call_count;
    entry.risk_warnings = analysis.risk_warnings;
    if !entry.entry_user_selected {
        entry.entry_function = analysis.recommended_entry;
    }
    entry.analyzer_version = SKILL_ANALYZER_VERSION;
    entry.updated_at = now_unix_ms();
    true
}

/// Automatically re-analyze already-imported skills when analyzer_version advances
/// so previously mis-detected entry points or encrypted .il files are healed seamlessly.
fn refresh_outdated_entries(app: &AppHandle, registry: &mut CustomSkillRegistry) -> bool {
    let mut dirty = false;
    for entry in &mut registry.skills {
        if entry.analyzer_version >= SKILL_ANALYZER_VERSION {
            if let Some(dir) = Path::new(&entry.stored_path).parent() {
                let persisted = has_persisted_password(dir);
                if entry.has_saved_password != persisted {
                    entry.has_saved_password = persisted;
                    dirty = true;
                }
            }
            continue;
        }
        if reanalyze_entry_in_place(entry) {
            dirty = true;
        }
    }
    if dirty {
        let _ = write_registry(app, registry);
    }
    dirty
}

// =============================================================================
// Tauri Commands
// =============================================================================

#[tauri::command]
pub fn custom_skill_list(app: AppHandle) -> CommandResult<Vec<CustomSkillEntry>> {
    let mut registry = read_registry(&app);
    refresh_outdated_entries(&app, &mut registry);
    Ok(registry.skills)
}

#[tauri::command]
pub fn custom_skill_import(
    app: AppHandle,
    payload: CustomSkillImportPayload,
) -> CommandResult<CustomSkillEntry> {
    let (raw_bytes, file_name, original_path, source_dir) = if let Some(path_str) = payload
        .file_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let path = PathBuf::from(path_str);
        if !path.is_file() {
            return Err(CommandError::new(
                "CUSTOM_SKILL_FILE_NOT_FOUND",
                "Selected SKILL file does not exist.",
                path_str.to_string(),
            ));
        }
        let bytes = fs::read(&path).map_err(|error| {
            CommandError::new(
                "FILE_READ_FAILED",
                "Failed to read SKILL file.",
                format!("{}: {}", path.display(), error),
            )
        })?;
        let fname = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("custom.il")
            .to_string();
        let dir = path
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        (bytes, fname, path_str.to_string(), dir)
    } else if let Some(b64) = payload
        .content_base64
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bytes = decode_base64_bytes(b64).map_err(|detail| {
            CommandError::new(
                "CUSTOM_SKILL_DECODE_FAILED",
                "Failed to decode uploaded SKILL file.",
                detail,
            )
        })?;
        let fname = payload
            .file_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "uploaded_skill.il".to_string());
        (bytes, fname, String::new(), String::new())
    } else if let Some(content) = payload.content.filter(|s| !s.trim().is_empty()) {
        let fname = payload
            .file_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "pasted_skill.il".to_string());
        (content.into_bytes(), fname, String::new(), String::new())
    } else {
        return Err(CommandError::new(
            "CUSTOM_SKILL_INPUT_REQUIRED",
            "Provide either a local SKILL file path or file content.",
            String::new(),
        ));
    };

    save_imported_skill_bytes(
        &app,
        file_name,
        original_path,
        source_dir,
        raw_bytes,
        payload.name,
        payload.description,
        false,
    )
}

#[tauri::command]
pub fn custom_skill_import_demo(app: AppHandle) -> CommandResult<CustomSkillEntry> {
    // Reuse existing demo entry if already imported to avoid duplicates
    let existing = read_registry(&app)
        .skills
        .into_iter()
        .find(|s| s.is_demo && Path::new(&s.rewritten_path).is_file());
    if let Some(entry) = existing {
        return Ok(entry);
    }

    save_imported_skill_bytes(
        &app,
        DEMO_SKILL_FILE_NAME.to_string(),
        String::new(),
        String::new(),
        DEMO_SKILL_SOURCE.as_bytes().to_vec(),
        Some("Board Inspector & Quick Grid (Demo)".to_string()),
        Some("Built-in demo SKILL showcasing live Allegro board read, dynamic checkbox/popup/list callbacks, and grid control.".to_string()),
        true,
    )
}

#[tauri::command]
pub fn custom_skill_delete(app: AppHandle, payload: CustomSkillIdPayload) -> CommandResult<()> {
    if let Ok(mut guard) = session_passwords().lock() {
        guard.remove(&payload.skill_id);
    }
    let mut registry = read_registry(&app);
    let before = registry.skills.len();
    registry.skills.retain(|item| item.id != payload.skill_id);
    if registry.skills.len() != before {
        write_registry(&app, &registry)?;
    }
    let skill_dir = custom_skills_root(&app)?.join(&payload.skill_id);
    if skill_dir.exists() {
        let _ = fs::remove_dir_all(&skill_dir);
    }
    Ok(())
}

#[tauri::command]
pub fn custom_skill_update_meta(
    app: AppHandle,
    payload: CustomSkillUpdateMetaPayload,
) -> CommandResult<CustomSkillEntry> {
    let mut registry = read_registry(&app);
    let item = registry
        .skills
        .iter_mut()
        .find(|s| s.id == payload.skill_id)
        .ok_or_else(|| {
            CommandError::new(
                "CUSTOM_SKILL_NOT_FOUND",
                "Custom SKILL not found.",
                payload.skill_id.clone(),
            )
        })?;

    if let Some(name) = payload.name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        item.name = name;
    }
    if let Some(desc) = payload.description {
        item.description = desc.trim().to_string();
    }
    if let Some(entry) = payload.entry_function.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        if entry == "__auto__" {
            item.entry_user_selected = false;
            let _ = reanalyze_entry_in_place(item);
        } else {
            item.entry_function = entry;
            item.entry_user_selected = true;
        }
    }
    if let Some(mode) = payload
        .preferred_exec_mode
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| matches!(s.as_str(), "auto" | "native"))
    {
        item.preferred_exec_mode = mode;
    }
    if payload.clear_saved_password == Some(true) {
        if let Ok(mut guard) = session_passwords().lock() {
            guard.remove(&item.id);
        }
        if let Some(dir) = Path::new(&item.stored_path).parent() {
            clear_persisted_password(dir);
        }
        item.has_saved_password = false;
    }
    item.updated_at = now_unix_ms();

    let updated = item.clone();
    write_registry(&app, &registry)?;
    Ok(updated)
}

#[tauri::command]
pub fn custom_skill_read_source(
    app: AppHandle,
    payload: CustomSkillIdPayload,
) -> CommandResult<CustomSkillSourceView> {
    let mut registry = read_registry(&app);
    refresh_outdated_entries(&app, &mut registry);
    let entry = registry
        .skills
        .into_iter()
        .find(|s| s.id == payload.skill_id)
        .ok_or_else(|| {
            CommandError::new(
                "CUSTOM_SKILL_NOT_FOUND",
                "Custom SKILL not found.",
                payload.skill_id.clone(),
            )
        })?;

    if entry.file_kind != "plain" {
        let placeholder = format!(
            "; Encrypted/compiled SKILL file ({}) — loaded directly by Allegro without source rewriting.\n",
            entry.original_file_name
        );
        return Ok(CustomSkillSourceView {
            skill_id: entry.id,
            file_kind: entry.file_kind,
            original_source: placeholder.clone(),
            rewritten_source: placeholder,
            rewritten_call_count: 0,
        });
    }

    let original_source = read_text_auto_encoding(Path::new(&entry.stored_path))?;
    let rewritten_source = read_text_auto_encoding(Path::new(&entry.rewritten_path))?;

    Ok(CustomSkillSourceView {
        skill_id: entry.id,
        file_kind: entry.file_kind,
        original_source,
        rewritten_source,
        rewritten_call_count: entry.rewritten_call_count,
    })
}

#[tauri::command]
pub fn custom_skill_preview_static_form(
    app: AppHandle,
    payload: CustomSkillIdPayload,
) -> CommandResult<Option<VirtualFormSchema>> {
    let mut registry = read_registry(&app);
    refresh_outdated_entries(&app, &mut registry);
    let entry = registry
        .skills
        .into_iter()
        .find(|s| s.id == payload.skill_id)
        .ok_or_else(|| {
            CommandError::new(
                "CUSTOM_SKILL_NOT_FOUND",
                "Custom SKILL not found.",
                payload.skill_id.clone(),
            )
        })?;

    if entry.file_kind != "plain" {
        return Ok(None);
    }

    let source = read_text_auto_encoding(Path::new(&entry.stored_path))?;
    let form_text = try_extract_static_form_text(&source, &entry.source_dir);
    Ok(form_text.map(|txt| parse_allegro_form(&txt)))
}

#[tauri::command]
pub async fn custom_skill_launch(
    app: AppHandle,
    payload: CustomSkillLaunchPayload,
) -> CommandResult<SkillHostResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lifecycle_guard = skill_lifecycle_lock().lock();
        let started = Instant::now();
        let mut registry = read_registry(&app);
        refresh_outdated_entries(&app, &mut registry);
        let entry = registry
            .skills
            .iter_mut()
            .find(|s| s.id == payload.skill_id)
            .ok_or_else(|| {
                CommandError::new(
                    "CUSTOM_SKILL_NOT_FOUND",
                    "Custom SKILL not found.",
                    payload.skill_id.clone(),
                )
            })?;

        // Claim active session ownership immediately so any late cleanup from a previous skill becomes a no-op
        if let Ok(mut active) = active_skill_session().lock() {
            *active = Some(entry.id.clone());
        }

        let skill_dir = Path::new(&entry.stored_path)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(&entry.stored_path));

        // Re-detect file kind & re-rewrite plain-text scripts on launch so rewriter updates apply automatically
        let mut dep_rewrites: Vec<(String, String)> = Vec::new();
        if Path::new(&entry.stored_path).is_file() {
            if let Ok(bytes) = fs::read(&entry.stored_path) {
                let kind = detect_skill_file_kind(&bytes, &entry.original_file_name);
                entry.file_kind = kind.to_string();
                if kind == "plain" {
                    let (raw, was_utf8) = decode_text_bytes(&bytes);
                    let analysis = rewrite_and_analyze_skill_with_hint(&raw, &entry.original_file_name);
                    let rw_path = if entry.rewritten_path == entry.stored_path {
                        skill_dir.join("hosted.il")
                    } else {
                        PathBuf::from(&entry.rewritten_path)
                    };
                    let _ = write_skill_for_allegro(&rw_path, &analysis.rewritten_source, was_utf8);
                    entry.rewritten_path = rw_path.to_string_lossy().to_string();
                    entry.rewritten_call_count = analysis.rewritten_call_count;
                    entry.has_form_calls = analysis.has_form_calls;
                    entry.is_interactive = analysis.is_interactive;
                    dep_rewrites = prepare_sibling_dep_rewrites(&skill_dir, &entry.source_dir, &raw);
                } else {
                    entry.rewritten_path = entry.stored_path.clone();
                }
            }
        }

        // Resolve password: explicit input -> session cache -> DPAPI saved secret
        let explicit_password = payload
            .password
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let mut used_saved_password = false;
        let effective_password = if let Some(pwd) = explicit_password.clone() {
            pwd
        } else if let Some(cached) = session_passwords()
            .lock()
            .ok()
            .and_then(|g| g.get(&entry.id).cloned())
        {
            cached
        } else if let Some(persisted) = load_persisted_password(&skill_dir) {
            used_saved_password = true;
            persisted
        } else {
            String::new()
        };

        let explicit_exec_mode = payload
            .exec_mode
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| matches!(s.as_str(), "auto" | "native"));
        let exec_mode = if let Some(m) = explicit_exec_mode {
            m
        } else if entry.preferred_exec_mode == "native"
            || entry.file_kind != "plain"
            || (entry.is_interactive && !entry.has_form_calls)
        {
            "native".to_string()
        } else {
            "auto".to_string()
        };

        let file_to_load = if exec_mode == "native" || entry.file_kind != "plain" {
            entry.stored_path.clone()
        } else {
            entry.rewritten_path.clone()
        };

        let requested_cmd = payload
            .command
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let requested_entry = if let Some(ef) = payload
            .entry_function
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            ef.to_string()
        } else if entry.entry_user_selected {
            entry.entry_function.clone()
        } else {
            String::new()
        };

        // Fallback entry: for plain-text form scripts, pass scored primary entry;
        // for .cxt / encrypted scripts already discovered with 1 command, pass that command for clean reloads.
        let fallback_entry = if entry.file_kind == "plain" && entry.has_form_calls {
            entry.entry_function.clone()
        } else if entry.file_kind != "plain" && entry.detected_commands.len() == 1 {
            entry.detected_commands[0].command.clone()
        } else if entry.file_kind == "plain"
            && entry.detected_commands.is_empty()
            && entry.entry_function != "__top_level__"
            && entry.entry_function != "__auto__"
        {
            entry.entry_function.clone()
        } else {
            String::new()
        };

        let source_dir = entry.source_dir.clone();
        let load_kind = entry.file_kind.clone();

        let runtime_dir = runtime_io_dir(&app)?;
        let snapshot_path = runtime_dir.join(format!("snap_launch_{}.json", Uuid::new_v4()));

        let mut dep_setup = String::from("boomflow_vf_clear_deps()");
        if exec_mode != "native" && load_kind == "plain" && !dep_rewrites.is_empty() {
            for (k, v) in &dep_rewrites {
                dep_setup.push(' ');
                dep_setup.push_str(&format!(
                    "boomflow_vf_register_dep({} {})",
                    bridge::to_skill_path_literal(k),
                    bridge::to_skill_path_literal(v),
                ));
            }
        }

        let launch_call = format!(
            "boomflow_vf_launch({} {} {} {} {} {} {} {} {})",
            bridge::to_skill_path_literal(&file_to_load),
            bridge::to_skill_path_literal(&source_dir),
            bridge::to_skill_literal(&load_kind),
            bridge::to_skill_literal(&effective_password),
            bridge::to_skill_literal(&requested_cmd),
            bridge::to_skill_literal(&requested_entry),
            bridge::to_skill_literal(&fallback_entry),
            bridge::to_skill_literal(&exec_mode),
            bridge::to_skill_path_literal(&snapshot_path.to_string_lossy()),
        );
        let expr = format!("progn({dep_setup} {launch_call})");

        let result = execute_skill_host_expression(&app, &expr)?;

        if !result.status.eq_ignore_ascii_case("OK") {
            let _ = fs::remove_file(&snapshot_path);
            return Err(CommandError::new(
                "CUSTOM_SKILL_ALLEGRO_ERROR",
                "Allegro returned an error while launching custom SKILL.",
                format!(
                    "{}: {:?}",
                    result.status,
                    result.result.unwrap_or(Value::Null)
                ),
            ));
        }

        let host_resp = parse_host_snapshot(&snapshot_path, started.elapsed().as_millis() as u64)?;
        let mut registry_dirty = false;

        // Handle password persistence / invalidation
        if host_resp.password_status.as_deref() == Some("wrong") {
            if let Ok(mut guard) = session_passwords().lock() {
                guard.remove(&entry.id);
            }
            if used_saved_password {
                clear_persisted_password(&skill_dir);
                if entry.has_saved_password {
                    entry.has_saved_password = false;
                    registry_dirty = true;
                }
            }
        } else if host_resp.ok && !effective_password.is_empty() {
            if let Ok(mut guard) = session_passwords().lock() {
                guard.insert(entry.id.clone(), effective_password.clone());
            }
            if payload.remember_password == Some(true) {
                if save_persisted_password(&skill_dir, &effective_password) && !entry.has_saved_password {
                    entry.has_saved_password = true;
                    registry_dirty = true;
                }
            } else if payload.remember_password == Some(false) {
                clear_persisted_password(&skill_dir);
                if entry.has_saved_password {
                    entry.has_saved_password = false;
                    registry_dirty = true;
                }
            }
        }

        // Merge dynamically discovered axlCmdRegister / axlCmdList entries back into registry
        if !host_resp.registered_commands.is_empty() {
            for cmd in &host_resp.registered_commands {
                if let Some(existing) = entry
                    .detected_commands
                    .iter_mut()
                    .find(|c| c.command.eq_ignore_ascii_case(&cmd.command))
                {
                    if existing.function.is_empty() && !cmd.function.is_empty() {
                        existing.function = cmd.function.clone();
                        registry_dirty = true;
                    }
                    if existing.cmd_type == "general" && cmd.cmd_type != "general" {
                        existing.cmd_type = cmd.cmd_type.clone();
                        registry_dirty = true;
                    }
                } else {
                    entry.detected_commands.push(cmd.clone());
                    registry_dirty = true;
                }
            }
        }

        if registry_dirty {
            entry.updated_at = now_unix_ms();
            let _ = write_registry(&app, &registry);
        }

        if !SHUTDOWN_CLEANUP_REGISTERED.swap(true, Ordering::SeqCst) {
            let app_handle = app.clone();
            app.state::<SessionScopeManager>().register_cleanup(
                "allegro:custom-skill:session",
                Box::new(move || {
                    cleanup_allegro_session_best_effort(&app_handle, None);
                }),
            );
        }

        Ok(host_resp)
    })
    .await
    .map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_TASK_JOIN_FAILED",
            "Failed to join custom SKILL launch task.",
            error.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn custom_skill_dispatch_event(
    app: AppHandle,
    payload: CustomSkillDispatchPayload,
) -> CommandResult<SkillHostResponse> {
    tauri::async_runtime::spawn_blocking(move || {
        let started = Instant::now();
        let runtime_dir = runtime_io_dir(&app)?;
        let req_uuid = Uuid::new_v4();
        let sync_path = runtime_dir.join(format!("sync_{req_uuid}.il"));
        let snapshot_path = runtime_dir.join(format!("snap_evt_{req_uuid}.json"));

        write_sync_skill_file(
            &sync_path,
            &payload.form_id,
            &payload.all_fields,
            &payload.list_selections,
        )?;

        let cur_field_lit = bridge::to_skill_literal(payload.cur_field.as_deref().unwrap_or(""));
        let cur_val_expr = value_to_skill_expr(&payload.cur_value);
        let cur_val_int_expr = payload
            .cur_value_int
            .map(|n| n.to_string())
            .unwrap_or_else(|| "nil".to_string());
        let done_state = payload.done_state.unwrap_or(0);

        let expr = format!(
            "boomflow_vf_dispatch({} {} {} {} {} {} {})",
            bridge::to_skill_literal(&payload.form_id),
            bridge::to_skill_path_literal(&sync_path.to_string_lossy()),
            cur_field_lit,
            cur_val_expr,
            cur_val_int_expr,
            done_state,
            bridge::to_skill_path_literal(&snapshot_path.to_string_lossy()),
        );

        let exec_res = execute_skill_host_expression(&app, &expr);
        let _ = fs::remove_file(&sync_path);

        let result = exec_res?;
        if !result.status.eq_ignore_ascii_case("OK") {
            let _ = fs::remove_file(&snapshot_path);
            return Err(CommandError::new(
                "CUSTOM_SKILL_DISPATCH_ERROR",
                "Allegro returned an error while dispatching form event.",
                format!(
                    "{}: {:?}",
                    result.status,
                    result.result.unwrap_or(Value::Null)
                ),
            ));
        }

        let host_resp = parse_host_snapshot(&snapshot_path, started.elapsed().as_millis() as u64)?;
        if !host_resp.forms.iter().any(|f| f.displayed && !f.closed) {
            if let Ok(mut active) = active_skill_session().lock() {
                *active = None;
            }
            sweep_runtime_temp_files(&app);
        }
        Ok(host_resp)
    })
    .await
    .map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_TASK_JOIN_FAILED",
            "Failed to join custom SKILL dispatch task.",
            error.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn custom_skill_close_form(
    app: AppHandle,
    payload: CustomSkillCloseFormPayload,
) -> CommandResult<SkillHostResponse> {
    let result = custom_skill_dispatch_event(
        app.clone(),
        CustomSkillDispatchPayload {
            form_id: payload.form_id,
            cur_field: None,
            cur_value: Value::Null,
            cur_value_int: None,
            done_state: Some(3),
            all_fields: payload.all_fields.unwrap_or_default(),
            list_selections: payload.list_selections.unwrap_or_default(),
        },
    )
    .await;
    if let Ok(resp) = &result {
        if !resp.forms.iter().any(|f| f.displayed && !f.closed) {
            if let Ok(mut active) = active_skill_session().lock() {
                *active = None;
            }
            sweep_runtime_temp_files(&app);
        }
    }
    result
}

#[tauri::command]
pub async fn custom_skill_cleanup_session(
    app: AppHandle,
    payload: Option<CustomSkillCleanupPayload>,
) -> CommandResult<()> {
    let expected_skill_id = payload
        .and_then(|p| p.skill_id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    tauri::async_runtime::spawn_blocking(move || {
        cleanup_allegro_session_best_effort(&app, expected_skill_id.as_deref());
    })
    .await
    .map_err(|error| {
        CommandError::new(
            "CUSTOM_SKILL_CLEANUP_JOIN_FAILED",
            "Failed to join custom SKILL cleanup task.",
            error.to_string(),
        )
    })?;
    Ok(())
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rewriter_handles_c_and_lisp_styles_and_preserves_comments_and_strings() {
        let src = r#"
; axlFormCreate should not be rewritten in line comment
/* axlFormDisplay(f) in block comment */
axlCmdRegister("my_tool" 'my_tool_main)
procedure( my_tool_main()
  let((f msg)
    msg = "axlFormSetField inside string"
    f = axlFormCreate('my_form "demo.form" nil 'my_cb t)
    (axlFormSetField f "name" "test")
    when(axlIsFormType(f)
      axlFormDisplay(f)
    )
    ; property access should never be rewritten
    f->axlFormDisplay
  )
)
"#;
        let res = rewrite_and_analyze_skill(src);
        assert!(res.has_form_calls);
        assert_eq!(res.rewritten_call_count, 5);
        assert!(res.rewritten_source.contains("; axlFormCreate should not be rewritten"));
        assert!(res.rewritten_source.contains("/* axlFormDisplay(f) in block comment */"));
        assert!(res.rewritten_source.contains("\"axlFormSetField inside string\""));
        assert!(res.rewritten_source.contains("bf_vf_axlCmdRegister(\"my_tool\" 'my_tool_main)"));
        assert!(res.rewritten_source.contains("bf_vf_axlFormCreate('my_form"));
        assert!(res.rewritten_source.contains("(bf_vf_axlFormSetField f \"name\" \"test\")"));
        assert!(res.rewritten_source.contains("bf_vf_axlIsFormType(f)"));
        assert!(res.rewritten_source.contains("bf_vf_axlFormDisplay(f)"));
        assert!(res.rewritten_source.contains("f->axlFormDisplay"));

        assert_eq!(res.detected_commands.len(), 1);
        assert_eq!(res.detected_commands[0].command, "my_tool");
        assert_eq!(res.detected_commands[0].function, "my_tool_main");
        assert_eq!(res.detected_procedures, vec!["my_tool_main"]);
    }

    #[test]
    fn parser_parses_demo_form_controls_tabs_groups_and_popups() {
        let form_text = try_extract_static_form_text(DEMO_SKILL_SOURCE, "")
            .expect("demo source should yield static form");
        let schema = parse_allegro_form(&form_text);

        assert_eq!(schema.title, "Allegro Board Inspector & Grid Helper (SKILL Demo)");
        assert_eq!(schema.tabs.len(), 2);
        assert_eq!(schema.tabs[0].title, "Board & Grid");
        assert_eq!(schema.tabs[1].title, "Conductive Layers");
        assert_eq!(schema.groups.len(), 2);

        let popup_opts = schema.popups.get("GRID_PRESET").expect("popup options");
        assert_eq!(popup_opts.len(), 5);
        assert_eq!(popup_opts[1].label, "5.0");
        assert_eq!(popup_opts[1].value, "5.0");

        let unit_mil = schema.fields.iter().find(|f| f.name == "unit_mil").unwrap();
        assert_eq!(unit_mil.kind, "radio");
        assert_eq!(unit_mil.radio_group.as_deref(), Some("grid_unit_grp"));

        let custom_enable = schema
            .fields
            .iter()
            .find(|f| f.name == "custom_enable")
            .unwrap();
        assert_eq!(custom_enable.kind, "checkbox");

        let layer_list = schema.fields.iter().find(|f| f.name == "layer_list").unwrap();
        assert_eq!(layer_list.kind, "list");
        assert!(layer_list.multiselect);
        assert_eq!(layer_list.tab_index, Some(1));

        let close_btn = schema.fields.iter().find(|f| f.name == "btn_close").unwrap();
        assert_eq!(close_btn.kind, "button");
        assert_eq!(close_btn.tab_index, None);
    }

    #[test]
    fn parser_handles_multiline_popup_and_unsupported_grid() {
        let raw = r#"
FILE_TYPE=FORM_DEFN VERSION=2
FORM
PORT 50 20
HEADER "Complex Form"
POPUP <LAYERS> "TOP" "TOP",
  "BOTTOM" "BOTTOM".
TILE
FIELD my_pop
FLOC 2 2
ENUMSET 16
POP "LAYERS"
ENDFIELD
FIELD my_grid
FLOC 2 5
GRID my_grid
FSIZE 40 10
ENDFIELD
ENDTILE
ENDFORM
"#;
        let schema = parse_allegro_form(raw);
        assert_eq!(schema.popups.get("LAYERS").unwrap().len(), 2);
        let grid = schema.fields.iter().find(|f| f.name == "my_grid").unwrap();
        assert_eq!(grid.kind, "unsupported");
        assert_eq!(schema.unsupported_fields.len(), 1);
    }

    #[test]
    fn rewriter_proxies_set_decimal_and_unknown_axlform_calls() {
        let src = r#"
procedure( _cale_Form()
  let((f)
    f = axlFormCreate((gensym) "cale.form" '("E" "OUTER") 'cale_Callback t)
    axlFormDisplay(f)
    axlFormSetDecimal(f "jieguo" 4)
    axlFormSomeFutureApi(f "a" 123)
    (axlFormAnotherRareApi f "b")
    axlFormZeroArgApi()
  )
)
"#;
        let res = rewrite_and_analyze_skill(src);
        assert!(res.rewritten_source.contains("bf_vf_axlFormSetDecimal(f \"jieguo\" 4)"));
        assert!(res
            .rewritten_source
            .contains("bf_vf_call_unknown('axlFormSomeFutureApi f \"a\" 123)"));
        assert!(res
            .rewritten_source
            .contains("(bf_vf_call_unknown 'axlFormAnotherRareApi f \"b\")"));
        assert!(res
            .rewritten_source
            .contains("bf_vf_call_unknown('axlFormZeroArgApi)"));
    }

    #[test]
    fn pick_default_entry_prefers_procedure_calling_form_create() {
        let src = r#"
procedure( helper_calc(a b)
  a + b
)
procedure( cale_Callback(form)
  t
)
procedure( _cale_Form()
  axlFormCreate('f "cale.form" nil 'cale_Callback t)
)
"#;
        let res = rewrite_and_analyze_skill_with_hint(src, "cale.il");
        assert_eq!(res.recommended_entry, "_cale_Form");
    }

    #[test]
    fn entry_analyzer_handles_backquote_cmd_register_nested_defun_and_zero_arg_scoring() {
        // 1. Backquote axlCmdRegister + nested defun (like lgs_hilight_no_fanout.il)
        let nested_src = r#"
axlCmdRegister( "hl_nf_top" `_lgs_top ?cmdType "general")
axlCmdRegister( "hl_nf" `_lgs_main ?cmdType "general")
(defun _lgs_main ()
  (defun _lgs_create_main_form ()
    f = axlFormCreate((gensym) "main.form" `("E" "OUTER") `main_cb t)
    axlFormDisplay(f)
  )
  _lgs_create_main_form()
)
(defun _lgs_top ()
  t
)
"#;
        let res1 = rewrite_and_analyze_skill_with_hint(nested_src, "lgs_hilight_no_fanout.il");
        assert_eq!(res1.detected_commands.len(), 2);
        assert_eq!(res1.recommended_entry, "_lgs_main");

        // 2. No axlCmdRegister, first defun has required arg (like gridsa.il)
        let no_cmd_src = r#"
defun(CreateFormForGrids (units)
  t
)
defun(grids ()
  gridsform = axlFormCreate((gensym) "g.form" nil 'g_Action t)
  axlFormDisplay(gridsform)
)
defun(g_Action (gridsform)
  t
)
"#;
        let res2 = rewrite_and_analyze_skill_with_hint(no_cmd_src, "gridsa.il");
        assert!(res2.detected_commands.is_empty());
        assert_eq!(res2.recommended_entry, "grids");
        assert_eq!(res2.callable_procedures, vec!["grids"]);
    }

    #[test]
    fn snapshot_parser_tolerates_null_lists_and_selections_from_skill_nil() {
        let json = r#"{
            "ok": true,
            "error": null,
            "activeFormId": "vf_1",
            "registeredCommands": [],
            "notices": [],
            "forms": [{
                "formId": "vf_1",
                "formFile": "demo.form",
                "formTextFile": "",
                "titleOverride": null,
                "displayed": true,
                "closed": false,
                "statusMessage": "",
                "defaultButton": null,
                "activeTab": null,
                "fields": {},
                "editable": {},
                "visible": {},
                "decimals": {},
                "popups": {"p1": null},
                "lists": {"layer_list": ["TOP", "BOTTOM"], "empty_list": null},
                "listSelections": {"layer_list": null}
            }]
        }"#;
        let parsed: RawHostSnapshot = serde_json::from_str(json).expect("must accept SKILL nil as null");
        assert_eq!(parsed.forms.len(), 1);
        assert!(parsed.forms[0].list_selections["layer_list"].is_none());
        assert!(parsed.forms[0].lists["empty_list"].is_none());
    }

    #[test]
    fn detects_encrypted_context_and_plain_skill_files() {
        assert_eq!(detect_skill_file_kind(b"\x02MUU\x03binary", "via_shape.il"), "encrypted");
        assert_eq!(detect_skill_file_kind(b"anything", "tool.ile"), "encrypted");
        assert_eq!(detect_skill_file_kind(b"anything", "tool.cxt"), "context");
        assert_eq!(
            detect_skill_file_kind(b"axlCmdRegister(\"demo\" 'demo_fn)\n", "demo.il"),
            "plain"
        );
        let decoded = decode_base64_bytes("Ak1VVQM=").expect("valid base64");
        assert_eq!(decoded, vec![0x02, b'M', b'U', b'U', 0x03]);
    }

    #[test]
    fn rewriter_proxies_load_calls_and_extracts_interactive_cmd_type() {
        let src = r#"
axlCmdRegister("CS_DistributeCline" 'CS_DistributeCline ?cmdType "interactive")
procedure( CS_DistributeCline()
  let((load)
    load("helper.il")
    (loadi "other.il")
    axlSelect(?prompt "Pick")
  )
)
"#;
        let res = rewrite_and_analyze_skill(src);
        assert!(res.is_interactive);
        assert!(!res.has_form_calls);
        assert_eq!(res.detected_commands.len(), 1);
        assert_eq!(res.detected_commands[0].cmd_type, "interactive");
        assert!(res.rewritten_source.contains("let((load)"));
        assert!(res.rewritten_source.contains("bf_vf_load(\"helper.il\")"));
        assert!(res.rewritten_source.contains("(bf_vf_loadi \"other.il\")"));
    }

    #[test]
    fn rewriter_intercepts_axl_uiw_print_and_close_safely() {
        let src = r#"
procedure( qte_test()
  f = axlFormCreate((gensym) "qte.form" nil 'qte_cb t)
  axlFormDisplay(f)
  axlUIWPrint(f "Status bar note")
  axlUIWPrint(nil "Command window note")
  axlUIWHide(f)
  axlUIWClose(f)
)
"#;
        let res = rewrite_and_analyze_skill(src);
        assert!(res.has_form_calls);
        assert!(res.rewritten_source.contains("bf_vf_axlUIWPrint(f \"Status bar note\")"));
        assert!(res.rewritten_source.contains("bf_vf_axlUIWPrint(nil \"Command window note\")"));
        assert!(res.rewritten_source.contains("bf_vf_call_unknown('axlUIWHide f)"));
        assert!(res.rewritten_source.contains("bf_vf_axlUIWClose(f)"));

        // Non-form script calling axlUIWPrint(nil ...) must NOT be misclassified as has_form_calls
        let non_form = "procedure( hello() axlUIWPrint(nil \"hi\") )\n";
        let res_nf = rewrite_and_analyze_skill(non_form);
        assert!(!res_nf.has_form_calls);
        assert!(res_nf.rewritten_source.contains("bf_vf_axlUIWPrint(nil \"hi\")"));
    }

    #[test]
    fn static_form_extractor_expands_fprintf_format_args_and_rejects_unresolved() {
        let qte_snippet = r#"
defun(QTEFormCreate ()
	QTEFormPort = outfile("QTEForm.form" "w")
	fprintf(QTEFormPort "FILE_TYPE=FORM_DEFN VERSION=2\n")
	fprintf(QTEFormPort "FORM\n")
	fprintf(QTEFormPort "FIXED\n")
	fprintf(QTEFormPort "PORT %d %d\n" 35 25);定义form的大小
	fprintf(QTEFormPort "HEADER \"%s\"\n" "快速导出");标题栏
	fprintf(QTEFormPort "TILE\n\n")
	fprintf(QTEFormPort "FIELD %s\n" "adddrill_en")
	fprintf(QTEFormPort "FLOC %d %d\n" 4 1);坐标x：y
	fprintf(QTEFormPort "CHECKLIST \"%s\" \n" " ")
	fprintf(QTEFormPort "ENDFIELD\n\n")
	fprintf(QTEFormPort "FIELD %s\n" "adddrill")
	fprintf(QTEFormPort "FLOC %d %d\n" 8 1)
	fprintf(QTEFormPort "MENUBUTTON \"%s\" %d %d\n" "钻孔设置" 22 3)
	fprintf(QTEFormPort "ENDFIELD\n\n")
	fprintf(QTEFormPort "ENDTILE\n")
	fprintf(QTEFormPort "ENDFORM\n")
	close(QTEFormPort)
)
"#;
        let form_text = try_extract_static_form_text(qte_snippet, "").expect("should expand fprintf");
        let schema = parse_allegro_form(&form_text);
        assert_eq!(schema.title, "快速导出");
        assert_eq!(schema.fields.len(), 2);
        assert_eq!(schema.fields[0].name, "adddrill_en");
        assert_eq!(schema.fields[0].kind, "checkbox");
        assert_eq!(schema.fields[0].x, 4);
        assert_eq!(schema.fields[0].y, 1);
        assert_eq!(schema.fields[0].width, 3);
        assert_eq!(schema.fields[1].name, "adddrill");
        assert_eq!(schema.fields[1].label, "钻孔设置");
        assert_eq!(schema.fields[1].x, 8);
        assert_eq!(schema.fields[1].y, 1);
        assert_eq!(schema.fields[1].width, 22);

        // Unresolvable dynamic variables in format args must return None instead of broken `%s`
        let dynamic_snippet = r#"
	fprintf(p "FILE_TYPE=FORM_DEFN VERSION=2\n")
	fprintf(p "FORM\nTILE\n")
	fprintf(p "HEADER \"%s\"\n" titleVar)
	fprintf(p "FIELD %s\n" fieldNameVar)
	fprintf(p "FLOC %d %d\n" xVar yVar)
	fprintf(p "MENUBUTTON \"%s\" 10 3\n" btnLabelVar)
	fprintf(p "ENDFIELD\nENDTILE\nENDFORM\n")
"#;
        assert!(try_extract_static_form_text(dynamic_snippet, "").is_none());
    }

    #[test]
    fn escape_skill_string_for_file_is_pure_ascii_acp_octal_and_preserves_newlines() {
        let sample = "D:\\项目\\测试目录\\廫\r\n第二行\t\"引号\"";
        let lit = escape_skill_string_for_file(sample);
        assert!(lit.is_ascii(), "generated .il string must be pure ASCII: {lit}");
        assert!(lit.contains("\\n"));
        assert!(!lit.contains('\n') && !lit.contains('\r'));
        assert_eq!(
            bridge::normalize_skill_result_text(&Value::String(lit)),
            "D:\\项目\\测试目录\\廫\n第二行\t\"引号\""
        );
    }
}
