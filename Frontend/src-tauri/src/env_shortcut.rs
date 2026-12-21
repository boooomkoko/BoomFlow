use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    settings, system,
};

const MAX_UNDO_HISTORY: usize = 30;
const SKILL_TOOL_NAME: &str = "env_shortcut";
const BRIDGE_TIMEOUT_MS: u64 = 15_000;

// =============================================================================
// Data Models
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShortcutKind {
    Funckey,
    Alias,
}

impl ShortcutKind {
    fn as_str(self) -> &'static str {
        match self {
            ShortcutKind::Funckey => "funckey",
            ShortcutKind::Alias => "alias",
        }
    }

    fn from_str_ci(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "funckey" => Some(ShortcutKind::Funckey),
            "alias" => Some(ShortcutKind::Alias),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvFileCandidate {
    pub path: String,
    pub source: String,
    pub exists: bool,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvShortcutEntry {
    pub id: String,
    pub line_number: usize,
    pub kind: ShortcutKind,
    pub key: String,
    pub canonical_key: String,
    pub command: String,
    pub live_command: String,
    pub comment: String,
    pub enabled: bool,
    pub raw_line: String,
    pub is_duplicate: bool,
    pub is_shadowed_by_later: bool,
    pub duplicate_lines: Vec<usize>,
    pub shadowed_by_telenv: bool,
    pub overrides_telenv: bool,
    pub live_sync_state: String,
    pub live_actual_command: Option<String>,
    pub live_actual_kind: Option<ShortcutKind>,
    pub live_protected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelenvShortcutEntry {
    pub line_number: usize,
    pub kind: ShortcutKind,
    pub key: String,
    pub canonical_key: String,
    pub command: String,
    pub live_command: String,
    pub comment: String,
    pub overridden_by_local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveOnlyShortcut {
    pub kind: ShortcutKind,
    pub key: String,
    pub canonical_key: String,
    pub command: String,
    pub protected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvShortcutSnapshot {
    pub ok: bool,
    pub env_file: String,
    pub exists: bool,
    pub source: String,
    pub encoding: String,
    pub line_ending: String,
    pub design_name: String,
    pub allegro_online: bool,
    pub telenv_file: String,
    pub candidates: Vec<EnvFileCandidate>,
    pub entries: Vec<EnvShortcutEntry>,
    pub telenv_entries: Vec<TelenvShortcutEntry>,
    pub live_only_entries: Vec<LiveOnlyShortcut>,
    pub source_telenv_lines: Vec<usize>,
    pub trailing_source_telenv_line: Option<usize>,
    pub user_prefs_line: Option<usize>,
    pub duplicate_count: usize,
    pub out_of_sync_count: usize,
    pub has_undo: bool,
    pub undo_depth: usize,
    pub backup_path: Option<String>,
    pub live_sync_applied: Option<usize>,
    pub live_sync_failed: Option<usize>,
    pub live_sync_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvRawContent {
    pub env_file: String,
    pub exists: bool,
    pub encoding: String,
    pub line_ending: String,
    pub content: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadEnvPayload {
    pub file_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveEntryPayload {
    pub file_path: Option<String>,
    pub line_number: Option<usize>,
    pub kind: ShortcutKind,
    pub key: String,
    pub command: String,
    #[serde(default)]
    pub comment: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_scope_env")]
    pub scope: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleEntryPayload {
    pub file_path: Option<String>,
    pub line_number: usize,
    pub enabled: bool,
    #[serde(default = "default_scope_env")]
    pub scope: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteEntryPayload {
    pub file_path: Option<String>,
    pub line_number: usize,
    #[serde(default = "default_scope_env")]
    pub scope: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRawPayload {
    pub file_path: Option<String>,
    pub content: String,
    #[serde(default = "default_true")]
    pub sync_live: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateShortcutItem {
    pub kind: ShortcutKind,
    pub key: String,
    pub command: String,
    #[serde(default)]
    pub comment: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyTemplatePayload {
    pub file_path: Option<String>,
    pub items: Vec<TemplateShortcutItem>,
    #[serde(default = "default_conflict_skip")]
    pub conflict_mode: String,
    #[serde(default = "default_scope_env")]
    pub scope: String,
}

fn default_true() -> bool {
    true
}

fn default_scope_env() -> String {
    "env".to_string()
}

fn default_conflict_skip() -> String {
    "skip".to_string()
}

// =============================================================================
// Internal State (Undo Stack)
// =============================================================================

#[derive(Debug, Clone)]
struct UndoEntry {
    existed: bool,
    raw_bytes: Vec<u8>,
}

static UNDO_STACKS: LazyLock<Mutex<HashMap<String, Vec<UndoEntry>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn undo_key(path: &str) -> String {
    system::normalize_windows_path(path).to_lowercase()
}

fn push_undo_snapshot(path: &Path) {
    let key = undo_key(&path.to_string_lossy());
    let entry = if path.is_file() {
        match fs::read(path) {
            Ok(bytes) => UndoEntry {
                existed: true,
                raw_bytes: bytes,
            },
            Err(_) => return,
        }
    } else {
        UndoEntry {
            existed: false,
            raw_bytes: Vec::new(),
        }
    };
    if let Ok(mut guard) = UNDO_STACKS.lock() {
        let stack = guard.entry(key).or_default();
        stack.push(entry);
        if stack.len() > MAX_UNDO_HISTORY {
            let overflow = stack.len() - MAX_UNDO_HISTORY;
            stack.drain(0..overflow);
        }
    }
}

fn pop_undo_snapshot(path: &Path) -> Option<UndoEntry> {
    let key = undo_key(&path.to_string_lossy());
    UNDO_STACKS
        .lock()
        .ok()
        .and_then(|mut guard| guard.get_mut(&key).and_then(Vec::pop))
}

fn get_undo_depth(path: &str) -> usize {
    let key = undo_key(path);
    UNDO_STACKS
        .lock()
        .ok()
        .and_then(|guard| guard.get(&key).map(Vec::len))
        .unwrap_or(0)
}

// =============================================================================
// Encoding Helpers (UTF-8 BOM / UTF-8 / Windows CP_ACP GBK)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextEncoding {
    Utf8,
    Utf8Bom,
    AnsiAcp,
}

impl TextEncoding {
    fn label(self) -> &'static str {
        match self {
            TextEncoding::Utf8 => "UTF-8",
            TextEncoding::Utf8Bom => "UTF-8-BOM",
            TextEncoding::AnsiAcp => "ANSI/GBK",
        }
    }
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

fn decode_bytes_auto(raw: &[u8]) -> (String, TextEncoding) {
    if let Some(rest) = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(rest) {
            return (s.to_string(), TextEncoding::Utf8Bom);
        }
    }
    if let Ok(s) = std::str::from_utf8(raw) {
        return (s.to_string(), TextEncoding::Utf8);
    }
    let decoded =
        decode_ansi_acp(raw).unwrap_or_else(|| String::from_utf8_lossy(raw).to_string());
    (decoded, TextEncoding::AnsiAcp)
}

fn encode_text_preserving(text: &str, encoding: TextEncoding) -> Vec<u8> {
    match encoding {
        TextEncoding::Utf8 => text.as_bytes().to_vec(),
        TextEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(text.len() + 3);
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            out.extend_from_slice(text.as_bytes());
            out
        }
        TextEncoding::AnsiAcp => {
            encode_ansi_acp(text).unwrap_or_else(|| text.as_bytes().to_vec())
        }
    }
}

fn detect_line_ending(text: &str) -> &'static str {
    if text.contains("\r\n") {
        "\r\n"
    } else if text.contains('\n') {
        "\n"
    } else {
        "\r\n"
    }
}

// =============================================================================
// Allegro Key Normalization & Env Document Parser
// =============================================================================

fn is_named_or_modified_allegro_key(key: &str) -> bool {
    if key.starts_with('~') {
        return true;
    }
    let lower = key.to_ascii_lowercase();
    let stripped = lower.trim_start_matches(|c| matches!(c, 'c' | 's' | 'a'));
    if stripped.is_empty() {
        return false;
    }
    if let Some(rest) = stripped.strip_prefix('f') {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    matches!(
        stripped,
        "up" | "down"
            | "left"
            | "right"
            | "pgup"
            | "pgdown"
            | "home"
            | "end"
            | "insert"
            | "ins"
            | "del"
            | "delete"
            | "esc"
            | "escape"
            | "tab"
            | "backspace"
            | "return"
            | "enter"
            | "space"
    )
}

pub fn canonical_allegro_key(key: &str) -> String {
    if key == " " {
        return " ".to_string();
    }
    if is_named_or_modified_allegro_key(key) {
        return key.to_ascii_lowercase();
    }
    key.to_string()
}

pub fn unwrap_outer_quotes(cmd: &str) -> String {
    let trimmed = cmd.trim();
    if trimmed.len() < 2 {
        return trimmed.to_string();
    }
    let bytes = trimmed.as_bytes();
    let quote = bytes[0];
    if (quote != b'\'' && quote != b'"') || bytes[bytes.len() - 1] != quote {
        return trimmed.to_string();
    }
    // Verify the opening quote doesn't close before the end (e.g., `'a' 'b'`)
    let inner = &trimmed[1..trimmed.len() - 1];
    if inner.contains(quote as char) {
        return trimmed.to_string();
    }
    inner.to_string()
}

fn normalize_cmd_for_compare(cmd: &str) -> String {
    cmd.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_input_key(raw: &str) -> CommandResult<String> {
    if raw.contains('\r') || raw.contains('\n') {
        return Err(CommandError::new(
            "ENV_SHORTCUT_KEY_INVALID",
            "Shortcut key cannot contain line breaks.",
            raw.to_string(),
        ));
    }
    if raw == " " || raw == "\" \"" || raw == "' '" {
        return Ok(" ".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CommandError::new(
            "ENV_SHORTCUT_KEY_EMPTY",
            "Shortcut key cannot be empty.",
            String::new(),
        ));
    }
    let unquoted = if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
    if unquoted.is_empty() {
        return Err(CommandError::new(
            "ENV_SHORTCUT_KEY_EMPTY",
            "Shortcut key cannot be empty.",
            String::new(),
        ));
    }
    Ok(unquoted.to_string())
}

pub fn format_env_key(key: &str) -> String {
    if key.chars().any(|c| c.is_whitespace() || c == '#' || c == ';') {
        format!("\"{}\"", key.replace('"', ""))
    } else {
        key.to_string()
    }
}

pub fn format_env_command(raw_cmd: &str) -> String {
    let trimmed = raw_cmd.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    // If already cleanly wrapped in outer quotes, keep as-is
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\'')
            || (bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"'))
    {
        let inner = &trimmed[1..trimmed.len() - 1];
        if !inner.contains(bytes[0] as char) {
            return trimmed.to_string();
        }
    }
    // Compound command or command containing `#` needs quotes in Allegro env
    if trimmed.contains(';') || trimmed.contains('#') {
        if !trimmed.contains('\'') {
            return format!("'{}'", trimmed);
        }
        return format!("\"{}\"", trimmed.replace('"', "\\\""));
    }
    trimmed.to_string()
}

pub fn format_env_shortcut_line(
    indent: &str,
    kind: ShortcutKind,
    key: &str,
    command: &str,
    comment: &str,
    enabled: bool,
) -> String {
    let prefix = if enabled { "" } else { "#" };
    let fmt_key = format_env_key(key);
    let fmt_cmd = format_env_command(command);
    let trimmed_comment = comment.trim();

    let mut line = if fmt_cmd.is_empty() {
        format!("{indent}{prefix}{} {fmt_key}", kind.as_str())
    } else {
        format!("{indent}{prefix}{} {fmt_key} {fmt_cmd}", kind.as_str())
    };
    if !trimmed_comment.is_empty() {
        line.push_str("  # ");
        line.push_str(trimmed_comment);
    }
    line
}

#[derive(Debug, Clone)]
struct ParsedLineEntry {
    line_number: usize,
    indent: String,
    kind: ShortcutKind,
    key: String,
    canonical_key: String,
    command: String,
    live_command: String,
    comment: String,
    enabled: bool,
    raw_line: String,
}

#[derive(Debug, Clone)]
struct ParsedEnvDocument {
    lines: Vec<String>,
    line_ending: &'static str,
    encoding: TextEncoding,
    entries: Vec<ParsedLineEntry>,
    source_telenv_lines: Vec<usize>,
    user_prefs_line: Option<usize>,
}

fn is_unlikely_commented_prose_key(key: &str) -> bool {
    if key.len() > 24 {
        return true;
    }
    if key.chars().any(|c| matches!(c, ':' | '(' | ')' | ',' | '.' | '!')) {
        return true;
    }
    matches!(
        key.to_ascii_lowercase().as_str(),
        "is" | "are"
            | "to"
            | "for"
            | "can"
            | "may"
            | "the"
            | "use"
            | "when"
            | "example"
            | "examples"
            | "settings"
            | "commands"
            | "changes"
            | "with"
            | "and"
            | "or"
            | "syntax"
            | "note"
            | "notes"
    )
}

fn split_command_and_comment(rest: &str) -> (String, String) {
    let mut in_single = false;
    let mut in_double = false;
    let mut comment_byte_idx: Option<usize> = None;

    for (idx, ch) in rest.char_indices() {
        match ch {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '#' if !in_single && !in_double => {
                comment_byte_idx = Some(idx);
                break;
            }
            _ => {}
        }
    }

    match comment_byte_idx {
        Some(idx) => {
            let cmd = rest[..idx].trim().to_string();
            let comment = rest[idx + 1..].trim().to_string();
            (cmd, comment)
        }
        None => (rest.trim().to_string(), String::new()),
    }
}

fn parse_shortcut_line(line: &str, line_number: usize) -> Option<ParsedLineEntry> {
    let trimmed_start = line.trim_start_matches([' ', '\t']);
    let indent_len = line.len() - trimmed_start.len();
    let indent = line[..indent_len].to_string();

    if trimmed_start.is_empty() || trimmed_start.starts_with("##") {
        return None;
    }

    let (enabled, body) = if let Some(after_hash) = trimmed_start.strip_prefix('#') {
        (false, after_hash.trim_start_matches([' ', '\t']))
    } else {
        (true, trimmed_start)
    };

    // Extract directive token (`funckey` or `alias`)
    let dir_end = body
        .find(|c: char| c == ' ' || c == '\t')
        .unwrap_or(body.len());
    let directive = &body[..dir_end];
    let kind = ShortcutKind::from_str_ci(directive)?;
    let after_dir = body[dir_end..].trim_start_matches([' ', '\t']);
    if after_dir.is_empty() || after_dir.starts_with('#') {
        return None;
    }

    // Parse key token (either quoted like " " / ' ' or bare token)
    let (key, after_key) = if let Some(first_ch) = after_dir.chars().next() {
        if first_ch == '"' || first_ch == '\'' {
            let rest = &after_dir[1..];
            let close_idx = rest.find(first_ch)?;
            let inner = &rest[..close_idx];
            if inner.is_empty() {
                return None;
            }
            let remainder = &rest[close_idx + 1..];
            (inner.to_string(), remainder)
        } else {
            let key_end = after_dir
                .find(|c: char| c == ' ' || c == '\t' || c == '#')
                .unwrap_or(after_dir.len());
            let token = &after_dir[..key_end];
            if token.is_empty() {
                return None;
            }
            (token.to_string(), &after_dir[key_end..])
        }
    } else {
        return None;
    };

    if !enabled && is_unlikely_commented_prose_key(&key) {
        return None;
    }

    let (command, comment) = split_command_and_comment(after_key.trim_start_matches([' ', '\t']));
    let live_command = unwrap_outer_quotes(&command);
    let canonical_key = canonical_allegro_key(&key);

    Some(ParsedLineEntry {
        line_number,
        indent,
        kind,
        key,
        canonical_key,
        command,
        live_command,
        comment,
        enabled,
        raw_line: line.to_string(),
    })
}

fn is_source_telenv_line(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return false;
    }
    let mut parts = trimmed.split_whitespace();
    let Some(first) = parts.next() else {
        return false;
    };
    let Some(second) = parts.next() else {
        return false;
    };
    first.eq_ignore_ascii_case("source")
        && second.trim_matches(['"', '\'']).eq_ignore_ascii_case("$TELENV")
}

fn is_user_prefs_marker(line: &str) -> bool {
    line.trim()
        .to_ascii_lowercase()
        .starts_with("### user preferences section")
}

fn parse_env_text(text: &str, encoding: TextEncoding) -> ParsedEnvDocument {
    let line_ending = detect_line_ending(text);
    let normalized = text.replace("\r\n", "\n");
    let lines: Vec<String> = if normalized.is_empty() {
        Vec::new()
    } else {
        let mut items: Vec<String> = normalized.split('\n').map(ToOwned::to_owned).collect();
        if items.last().map(|s| s.is_empty()).unwrap_or(false) {
            items.pop();
        }
        items
    };

    let mut entries = Vec::new();
    let mut source_telenv_lines = Vec::new();
    let mut user_prefs_line: Option<usize> = None;

    for (idx, line) in lines.iter().enumerate() {
        let line_no = idx + 1;
        if is_user_prefs_marker(line) {
            user_prefs_line = Some(line_no);
            break;
        }
        if is_source_telenv_line(line) {
            source_telenv_lines.push(line_no);
            continue;
        }
        if let Some(entry) = parse_shortcut_line(line, line_no) {
            entries.push(entry);
        }
    }

    ParsedEnvDocument {
        lines,
        line_ending,
        encoding,
        entries,
        source_telenv_lines,
        user_prefs_line,
    }
}

fn serialize_env_lines(lines: &[String], line_ending: &str) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let mut out = lines.join(line_ending);
    out.push_str(line_ending);
    out
}

fn read_env_document(path: &Path) -> CommandResult<(ParsedEnvDocument, bool)> {
    if !path.is_file() {
        return Ok((
            ParsedEnvDocument {
                lines: Vec::new(),
                line_ending: "\r\n",
                encoding: TextEncoding::Utf8,
                entries: Vec::new(),
                source_telenv_lines: Vec::new(),
                user_prefs_line: None,
            },
            false,
        ));
    }
    let raw = fs::read(path).map_err(|error| {
        CommandError::new(
            "ENV_READ_FAILED",
            "Failed to read Allegro env file.",
            format!("{}: {}", path.display(), error),
        )
    })?;
    let (text, encoding) = decode_bytes_auto(&raw);
    Ok((parse_env_text(&text, encoding), true))
}

// =============================================================================
// Backup & Safe File Writing
// =============================================================================

fn backup_file_path_for(app: &AppHandle, env_path: &Path) -> Option<PathBuf> {
    let base = crate::portable::app_data_dir(app).ok()?;
    let dir = base.join("env_backups");
    let normalized = system::normalize_windows_path(env_path.to_string_lossy());
    let mut safe_tag: String = normalized
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    if safe_tag.len() > 80 {
        safe_tag = safe_tag[safe_tag.len() - 80..].to_string();
    }
    Some(dir.join(format!("{safe_tag}.orig.bak")))
}

fn ensure_first_backup(app: &AppHandle, env_path: &Path) -> Option<String> {
    let bak_path = backup_file_path_for(app, env_path)?;
    if bak_path.is_file() {
        return Some(system::normalize_windows_path(bak_path.to_string_lossy()));
    }
    if !env_path.is_file() {
        return None;
    }
    if let Some(parent) = bak_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::copy(env_path, &bak_path).is_ok() {
        Some(system::normalize_windows_path(bak_path.to_string_lossy()))
    } else {
        None
    }
}

fn write_env_bytes_safely(app: &AppHandle, env_path: &Path, bytes: &[u8], record_undo: bool) -> CommandResult<()> {
    if let Some(parent) = env_path.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            CommandError::new(
                "ENV_WRITE_FAILED",
                "Failed to create pcbenv directory.",
                format!("{}: {}", parent.display(), error),
            )
        })?;
    }
    let _ = ensure_first_backup(app, env_path);
    if record_undo {
        push_undo_snapshot(env_path);
    }

    // Write via temp file in same directory for atomic replace when possible
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_path = env_path.with_file_name(format!(".env.boomflow.{stamp}.tmp"));
    let write_res = fs::write(&tmp_path, bytes);
    match write_res {
        Ok(()) => {
            if fs::rename(&tmp_path, env_path).is_ok() {
                return Ok(());
            }
            // Fallback on Windows if rename over existing fails due to sharing lock
            let _ = fs::remove_file(&tmp_path);
            fs::write(env_path, bytes).map_err(|error| {
                CommandError::new(
                    "ENV_WRITE_FAILED",
                    "Failed to write Allegro env file.",
                    format!("{}: {}", env_path.display(), error),
                )
            })
        }
        Err(_) => fs::write(env_path, bytes).map_err(|error| {
            CommandError::new(
                "ENV_WRITE_FAILED",
                "Failed to write Allegro env file.",
                format!("{}: {}", env_path.display(), error),
            )
        }),
    }
}

// =============================================================================
// Live Allegro Bridge Interaction
// =============================================================================

#[derive(Debug, Clone)]
struct LiveBinding {
    kind: ShortcutKind,
    key: String,
    command: String,
    protected: bool,
}

#[derive(Debug, Clone, Default)]
struct LiveAllegroContext {
    online: bool,
    design_name: String,
    env_file: String,
    telenv: String,
    bindings: Vec<LiveBinding>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LiveSyncOp {
    Set {
        kind: ShortcutKind,
        key: String,
        command: String,
    },
    Unset {
        kind: ShortcutKind,
        key: String,
    },
}

#[derive(Debug, Clone, Default)]
struct LiveSyncResult {
    applied: usize,
    failed: usize,
    errors: Vec<String>,
}

fn temp_bridge_file(prefix: &str, ext: &str) -> PathBuf {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    crate::util::ascii_temp_dir().join(format!(
        "bf_es_{prefix}_{}_{}.{ext}",
        std::process::id(),
        stamp
    ))
}

fn query_live_allegro_context(app: &AppHandle) -> LiveAllegroContext {
    let current_settings = settings::read_settings(app);
    let status = bridge::get_bridge_status(&current_settings);
    if !status.bridge_ready {
        return LiveAllegroContext::default();
    }

    let out_file = temp_bridge_file("ctx", "json");
    let out_path_str = bridge::to_skill_path(&out_file.to_string_lossy());
    let call_res = bridge::execute_allegro_command(
        app,
        "boomflow_EnvShortcut_GetContext",
        vec![Value::String(out_path_str)],
        Some(SKILL_TOOL_NAME),
        false,
        BRIDGE_TIMEOUT_MS,
    );
    if call_res.is_err() {
        let _ = fs::remove_file(&out_file);
        return LiveAllegroContext::default();
    }

    let raw_bytes = match fs::read(&out_file) {
        Ok(b) => {
            let _ = fs::remove_file(&out_file);
            b
        }
        Err(_) => {
            let _ = fs::remove_file(&out_file);
            return LiveAllegroContext::default();
        }
    };
    let (json_text, _) = decode_bytes_auto(&raw_bytes);
    let Ok(parsed) = serde_json::from_str::<Value>(&json_text) else {
        return LiveAllegroContext::default();
    };
    if !parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return LiveAllegroContext::default();
    }

    let design_name = parsed
        .get("designName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let env_file = system::normalize_windows_path(
        parsed.get("envFile").and_then(Value::as_str).unwrap_or(""),
    );
    let telenv = system::normalize_windows_path(
        parsed.get("telenv").and_then(Value::as_str).unwrap_or(""),
    );

    let mut bindings = Vec::new();
    for (field, kind) in [
        ("liveFunckeys", ShortcutKind::Funckey),
        ("liveAliases", ShortcutKind::Alias),
    ] {
        if let Some(arr) = parsed.get(field).and_then(Value::as_array) {
            for item in arr {
                let Some(key) = item.get("key").and_then(Value::as_str) else {
                    continue;
                };
                let Some(command) = item.get("command").and_then(Value::as_str) else {
                    continue;
                };
                if key.is_empty() {
                    continue;
                }
                let protected = item
                    .get("protected")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                bindings.push(LiveBinding {
                    kind,
                    key: key.to_string(),
                    command: command.to_string(),
                    protected,
                });
            }
        }
    }

    LiveAllegroContext {
        online: true,
        design_name,
        env_file,
        telenv,
        bindings,
    }
}

fn apply_live_ops(app: &AppHandle, ops: &[LiveSyncOp]) -> CommandResult<LiveSyncResult> {
    if ops.is_empty() {
        return Ok(LiveSyncResult::default());
    }

    let ops_file = temp_bridge_file("ops", "txt");
    let out_file = temp_bridge_file("res", "json");

    let mut body = String::new();
    for op in ops {
        match op {
            LiveSyncOp::Set { kind, key, command } => {
                let tag = match kind {
                    ShortcutKind::Funckey => "SET_FUNCKEY",
                    ShortcutKind::Alias => "SET_ALIAS",
                };
                body.push_str(tag);
                body.push('\n');
                body.push_str(&key.replace(['\r', '\n'], ""));
                body.push('\n');
                body.push_str(&command.replace(['\r', '\n'], " "));
                body.push('\n');
            }
            LiveSyncOp::Unset { kind, key } => {
                let tag = match kind {
                    ShortcutKind::Funckey => "UNSET_FUNCKEY",
                    ShortcutKind::Alias => "UNSET_ALIAS",
                };
                body.push_str(tag);
                body.push('\n');
                body.push_str(&key.replace(['\r', '\n'], ""));
                body.push('\n');
                body.push('\n');
            }
        }
    }

    // Encode as CP_ACP on Windows when non-ASCII appears, matching Allegro SKILL
    let encoded_ops = if body.is_ascii() {
        body.as_bytes().to_vec()
    } else {
        encode_ansi_acp(&body).unwrap_or_else(|| body.as_bytes().to_vec())
    };
    fs::write(&ops_file, encoded_ops).map_err(|error| {
        CommandError::new(
            "ENV_SYNC_TMP_FAILED",
            "Failed to prepare live sync payload for Allegro.",
            error.to_string(),
        )
    })?;

    let call_res = bridge::execute_allegro_command(
        app,
        "boomflow_EnvShortcut_ApplyBatch",
        vec![
            Value::String(bridge::to_skill_path(&ops_file.to_string_lossy())),
            Value::String(bridge::to_skill_path(&out_file.to_string_lossy())),
        ],
        Some(SKILL_TOOL_NAME),
        false,
        BRIDGE_TIMEOUT_MS,
    );
    let _ = fs::remove_file(&ops_file);

    call_res?;

    let raw = fs::read(&out_file).map_err(|error| {
        let _ = fs::remove_file(&out_file);
        CommandError::new(
            "ENV_SYNC_RESULT_MISSING",
            "Allegro did not return live shortcut sync result.",
            error.to_string(),
        )
    })?;
    let _ = fs::remove_file(&out_file);

    let (json_text, _) = decode_bytes_auto(&raw);
    let parsed: Value = serde_json::from_str(&json_text).map_err(|error| {
        CommandError::new(
            "ENV_SYNC_RESULT_INVALID",
            "Invalid live sync response from Allegro.",
            error.to_string(),
        )
    })?;

    let applied = parsed.get("applied").and_then(Value::as_u64).unwrap_or(0) as usize;
    let failed = parsed.get("failed").and_then(Value::as_u64).unwrap_or(0) as usize;
    let errors = parsed
        .get("errors")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    if applied > 0 {
        crate::layer_view::refresh_env_profile_async(app.clone());
    }

    Ok(LiveSyncResult {
        applied,
        failed,
        errors,
    })
}

// =============================================================================
// Active ENV Path Discovery (Allegro Live -> Official OS Precedence)
// =============================================================================

fn push_candidate(
    list: &mut Vec<EnvFileCandidate>,
    seen: &mut HashSet<String>,
    raw_path: PathBuf,
    source: &str,
) {
    let normalized = system::normalize_windows_path(raw_path.to_string_lossy());
    if normalized.is_empty() {
        return;
    }
    let key = normalized.to_lowercase();
    if !seen.insert(key) {
        return;
    }
    let exists = Path::new(&normalized).is_file();
    list.push(EnvFileCandidate {
        path: normalized,
        source: source.to_string(),
        exists,
        active: false,
    });
}

fn discover_env_candidates(
    app: &AppHandle,
    live: &LiveAllegroContext,
) -> (Vec<EnvFileCandidate>, String) {
    let mut list = Vec::new();
    let mut seen = HashSet::new();

    // 1. Live Allegro localenv (100% authoritative when running)
    if live.online && !live.env_file.is_empty() {
        push_candidate(&mut list, &mut seen, PathBuf::from(&live.env_file), "allegro-live");
    }

    // 2. ALLEGRO_PCBENV (official OS override documented in $TELENV)
    if let Ok(pcbenv) = env::var("ALLEGRO_PCBENV") {
        let trimmed = pcbenv.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_dir() {
            push_candidate(
                &mut list,
                &mut seen,
                PathBuf::from(trimmed).join("env"),
                "env-var:ALLEGRO_PCBENV",
            );
        }
    }

    // 3. HOME/pcbenv/env (standard Cadence SPB_Data location on Windows)
    if let Ok(home) = env::var("HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            let base = PathBuf::from(trimmed);
            let target = if base
                .file_name()
                .map(|n| n.to_string_lossy().eq_ignore_ascii_case("pcbenv"))
                .unwrap_or(false)
            {
                base.join("env")
            } else {
                base.join("pcbenv").join("env")
            };
            push_candidate(&mut list, &mut seen, target, "env-var:HOME");
        }
    }

    // 4. CDSHOME/pcbenv/env
    if let Ok(cdshome) = env::var("CDSHOME") {
        let trimmed = cdshome.trim();
        if !trimmed.is_empty() {
            push_candidate(
                &mut list,
                &mut seen,
                PathBuf::from(trimmed).join("pcbenv").join("env"),
                "env-var:CDSHOME",
            );
        }
    }

    // 5. USERPROFILE/pcbenv/env
    if let Ok(profile) = env::var("USERPROFILE") {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            push_candidate(
                &mut list,
                &mut seen,
                PathBuf::from(trimmed).join("pcbenv").join("env"),
                "env-var:USERPROFILE",
            );
        }
    }

    // 6. Cadence installations adjacent SPB_Data/pcbenv/env + TELENV discovery
    let current_settings = settings::read_settings(app);
    let cadence_env = system::resolve_cadence_env(&current_settings, None);
    let mut telenv_path = if !live.telenv.is_empty() {
        live.telenv.clone()
    } else {
        String::new()
    };

    if telenv_path.is_empty() && !cadence_env.root.is_empty() {
        let candidate_telenv = PathBuf::from(&cadence_env.root)
            .join("share")
            .join("pcb")
            .join("text")
            .join("env");
        if candidate_telenv.is_file() {
            telenv_path = system::normalize_windows_path(candidate_telenv.to_string_lossy());
        }
    }

    for inst in &cadence_env.installations {
        let root_path = PathBuf::from(&inst.root);
        if let Some(parent) = root_path.parent() {
            let spb_data_env = parent.join("SPB_Data").join("pcbenv").join("env");
            push_candidate(&mut list, &mut seen, spb_data_env, "cadence-spb-data");
        }
        if telenv_path.is_empty() {
            let candidate_telenv = root_path
                .join("share")
                .join("pcb")
                .join("text")
                .join("env");
            if candidate_telenv.is_file() {
                telenv_path = system::normalize_windows_path(candidate_telenv.to_string_lossy());
            }
        }
    }

    // Common SPB_Data fallback paths
    for drive in ["C", "D", "E"] {
        let p = PathBuf::from(format!("{drive}:\\SPB_Data\\pcbenv\\env"));
        if p.is_file() {
            push_candidate(&mut list, &mut seen, p, "cadence-spb-data");
        }
    }

    (list, telenv_path)
}

fn resolve_target_env(
    app: &AppHandle,
    override_path: Option<&str>,
    live: &LiveAllegroContext,
) -> CommandResult<(String, String, Vec<EnvFileCandidate>, String)> {
    let (mut candidates, telenv_file) = discover_env_candidates(app, live);

    if let Some(custom) = override_path.map(str::trim).filter(|s| !s.is_empty()) {
        let norm = system::normalize_windows_path(custom);
        let mut matched_source: Option<String> = None;
        for cand in &mut candidates {
            if system::paths_equal_ignore_case(&cand.path, &norm) {
                cand.active = true;
                matched_source = Some(cand.source.clone());
            }
        }
        let source = match matched_source {
            Some(s) => s,
            None => {
                candidates.insert(
                    0,
                    EnvFileCandidate {
                        path: norm.clone(),
                        source: "custom".to_string(),
                        exists: Path::new(&norm).is_file(),
                        active: true,
                    },
                );
                "custom".to_string()
            }
        };
        return Ok((norm, source, candidates, telenv_file));
    }

    // Auto-select: prefer live Allegro path (even if not yet created on disk),
    // otherwise first existing candidate, otherwise first writable candidate.
    if let Some(idx) = candidates.iter().position(|c| c.source == "allegro-live") {
        candidates[idx].active = true;
        return Ok((
            candidates[idx].path.clone(),
            candidates[idx].source.clone(),
            candidates,
            telenv_file,
        ));
    }
    if let Some(idx) = candidates.iter().position(|c| c.exists) {
        candidates[idx].active = true;
        return Ok((
            candidates[idx].path.clone(),
            candidates[idx].source.clone(),
            candidates,
            telenv_file,
        ));
    }
    if let Some(first) = candidates.first_mut() {
        first.active = true;
        return Ok((
            first.path.clone(),
            first.source.clone(),
            candidates,
            telenv_file,
        ));
    }

    Err(CommandError::new(
        "ENV_FILE_NOT_FOUND",
        "Could not locate an Allegro pcbenv/env file on this machine.",
        "Set HOME or ALLEGRO_PCBENV, launch Allegro, or choose an env file manually.",
    ))
}

// =============================================================================
// Snapshot Assembly & Diff Computation
// =============================================================================

fn compute_effective_map(doc: &ParsedEnvDocument) -> HashMap<String, ParsedLineEntry> {
    let mut map = HashMap::new();
    for entry in &doc.entries {
        if entry.enabled {
            map.insert(entry.canonical_key.clone(), entry.clone());
        }
    }
    map
}

fn compute_live_diff_ops(
    before: &ParsedEnvDocument,
    after: &ParsedEnvDocument,
) -> Vec<LiveSyncOp> {
    let old_map = compute_effective_map(before);
    let new_map = compute_effective_map(after);
    let mut ops = Vec::new();

    // Unset keys that were active before and removed/disabled now
    for (canon, old_entry) in &old_map {
        if !new_map.contains_key(canon) {
            ops.push(LiveSyncOp::Unset {
                kind: old_entry.kind,
                key: old_entry.key.clone(),
            });
        }
    }

    // Set/update keys that were added or changed
    for (canon, new_entry) in &new_map {
        let changed = match old_map.get(canon) {
            None => true,
            Some(old_entry) => {
                old_entry.kind != new_entry.kind
                    || old_entry.key != new_entry.key
                    || old_entry.live_command != new_entry.live_command
            }
        };
        if changed {
            if new_entry.live_command.trim().is_empty() {
                ops.push(LiveSyncOp::Unset {
                    kind: new_entry.kind,
                    key: new_entry.key.clone(),
                });
            } else {
                ops.push(LiveSyncOp::Set {
                    kind: new_entry.kind,
                    key: new_entry.key.clone(),
                    command: new_entry.live_command.clone(),
                });
            }
        }
    }

    ops
}

fn build_snapshot(
    app: &AppHandle,
    env_file: String,
    source: String,
    candidates: Vec<EnvFileCandidate>,
    telenv_file: String,
    live: &LiveAllegroContext,
    sync_result: Option<LiveSyncResult>,
) -> CommandResult<EnvShortcutSnapshot> {
    let env_path = Path::new(&env_file);
    let (doc, exists) = read_env_document(env_path)?;

    // Parse read-only $TELENV if present
    let telenv_doc = if !telenv_file.is_empty() && Path::new(&telenv_file).is_file() {
        read_env_document(Path::new(&telenv_file))
            .ok()
            .map(|(d, _)| d)
    } else {
        None
    };

    let mut telenv_keys: HashSet<String> = HashSet::new();
    if let Some(ref td) = telenv_doc {
        for item in &td.entries {
            if item.enabled {
                telenv_keys.insert(item.canonical_key.clone());
            }
        }
    }

    // Track enabled lines per canonical key to detect duplicates & shadowing
    let mut enabled_lines_by_key: HashMap<String, Vec<usize>> = HashMap::new();
    let mut last_enabled_line_by_key: HashMap<String, usize> = HashMap::new();
    for entry in &doc.entries {
        if entry.enabled {
            enabled_lines_by_key
                .entry(entry.canonical_key.clone())
                .or_default()
                .push(entry.line_number);
            last_enabled_line_by_key.insert(entry.canonical_key.clone(), entry.line_number);
        }
    }

    // Detect if a `source $TELENV` appears AFTER any active shortcut
    let first_enabled_line = doc
        .entries
        .iter()
        .filter(|e| e.enabled)
        .map(|e| e.line_number)
        .min();
    let trailing_source_telenv_line = first_enabled_line.and_then(|first_line| {
        doc.source_telenv_lines
            .iter()
            .copied()
            .filter(|&src_line| src_line > first_line)
            .max()
    });

    // Index live Allegro bindings (exact key first, then canonical key)
    let mut live_exact: HashMap<String, &LiveBinding> = HashMap::new();
    let mut live_canon: HashMap<String, &LiveBinding> = HashMap::new();
    for b in &live.bindings {
        live_exact.insert(b.key.clone(), b);
        live_canon.insert(canonical_allegro_key(&b.key), b);
    }

    let mut entries = Vec::with_capacity(doc.entries.len());
    let mut out_of_sync_count = 0usize;

    for item in &doc.entries {
        let dup_lines = enabled_lines_by_key
            .get(&item.canonical_key)
            .cloned()
            .unwrap_or_default();
        let is_duplicate = item.enabled && dup_lines.len() > 1;
        let is_winning_enabled = item.enabled
            && last_enabled_line_by_key.get(&item.canonical_key).copied() == Some(item.line_number);
        let is_shadowed_by_later = item.enabled && !is_winning_enabled;
        let overrides_telenv = telenv_keys.contains(&item.canonical_key);
        let shadowed_by_telenv = item.enabled
            && overrides_telenv
            && trailing_source_telenv_line
                .map(|src_line| item.line_number < src_line)
                .unwrap_or(false);

        let live_match = live_exact
            .get(&item.key)
            .or_else(|| live_canon.get(&item.canonical_key))
            .copied();

        let (live_sync_state, live_actual_command, live_actual_kind, live_protected) = if !live.online
        {
            ("offline".to_string(), None, None, false)
        } else if !item.enabled {
            (
                "disabled".to_string(),
                live_match.map(|b| b.command.clone()),
                live_match.map(|b| b.kind),
                live_match.map(|b| b.protected).unwrap_or(false),
            )
        } else if is_shadowed_by_later {
            (
                "shadowed".to_string(),
                live_match.map(|b| b.command.clone()),
                live_match.map(|b| b.kind),
                live_match.map(|b| b.protected).unwrap_or(false),
            )
        } else {
            match live_match {
                None => {
                    if item.live_command.trim().is_empty() {
                        ("synced".to_string(), None, None, false)
                    } else {
                        out_of_sync_count += 1;
                        ("unbound_live".to_string(), None, None, false)
                    }
                }
                Some(lb) => {
                    let expected_norm = normalize_cmd_for_compare(&item.live_command);
                    let actual_norm = normalize_cmd_for_compare(&lb.command);
                    let same_cmd = if expected_norm.is_empty() {
                        false
                    } else if expected_norm == actual_norm {
                        true
                    } else if item.live_command.contains('$') {
                        // Variable-expanded command (e.g. `roam y -$roamInc` -> `roam y -96`)
                        let first_word_exp = expected_norm.split_whitespace().next().unwrap_or("");
                        let first_word_act = actual_norm.split_whitespace().next().unwrap_or("");
                        !first_word_exp.is_empty()
                            && first_word_exp.eq_ignore_ascii_case(first_word_act)
                    } else {
                        false
                    };
                    if same_cmd && lb.kind == item.kind {
                        (
                            "synced".to_string(),
                            Some(lb.command.clone()),
                            Some(lb.kind),
                            lb.protected,
                        )
                    } else {
                        out_of_sync_count += 1;
                        (
                            "out_of_sync".to_string(),
                            Some(lb.command.clone()),
                            Some(lb.kind),
                            lb.protected,
                        )
                    }
                }
            }
        };

        entries.push(EnvShortcutEntry {
            id: format!("line-{}", item.line_number),
            line_number: item.line_number,
            kind: item.kind,
            key: item.key.clone(),
            canonical_key: item.canonical_key.clone(),
            command: item.command.clone(),
            live_command: item.live_command.clone(),
            comment: item.comment.clone(),
            enabled: item.enabled,
            raw_line: item.raw_line.clone(),
            is_duplicate,
            is_shadowed_by_later,
            duplicate_lines: if is_duplicate {
                dup_lines
                    .into_iter()
                    .filter(|&l| l != item.line_number)
                    .collect()
            } else {
                Vec::new()
            },
            shadowed_by_telenv,
            overrides_telenv,
            live_sync_state,
            live_actual_command,
            live_actual_kind,
            live_protected,
        });
    }

    let duplicate_count = enabled_lines_by_key
        .values()
        .filter(|lines| lines.len() > 1)
        .count();

    // Build $TELENV read-only entries
    let mut telenv_entries = Vec::new();
    if let Some(td) = telenv_doc {
        for item in td.entries {
            if !item.enabled {
                continue;
            }
            let overridden = last_enabled_line_by_key.contains_key(&item.canonical_key);
            telenv_entries.push(TelenvShortcutEntry {
                line_number: item.line_number,
                kind: item.kind,
                key: item.key,
                canonical_key: item.canonical_key,
                command: item.command,
                live_command: item.live_command,
                comment: item.comment,
                overridden_by_local: overridden,
            });
        }
    }

    // Collect live-only bindings (present in Allegro session, not in local env or $TELENV)
    let mut live_only_entries = Vec::new();
    if live.online {
        let mut sorted: BTreeMap<(u8, String), &LiveBinding> = BTreeMap::new();
        for b in &live.bindings {
            let canon = canonical_allegro_key(&b.key);
            if !last_enabled_line_by_key.contains_key(&canon) && !telenv_keys.contains(&canon) {
                let rank = match b.kind {
                    ShortcutKind::Funckey => 0,
                    ShortcutKind::Alias => 1,
                };
                sorted.insert((rank, b.key.to_lowercase()), b);
            }
        }
        for b in sorted.into_values() {
            live_only_entries.push(LiveOnlyShortcut {
                kind: b.kind,
                key: b.key.clone(),
                canonical_key: canonical_allegro_key(&b.key),
                command: b.command.clone(),
                protected: b.protected,
            });
        }
    }

    let undo_depth = get_undo_depth(&env_file);
    let backup_path = backup_file_path_for(app, env_path)
        .filter(|p| p.is_file())
        .map(|p| system::normalize_windows_path(p.to_string_lossy()));

    let (live_sync_applied, live_sync_failed, live_sync_errors) = match sync_result {
        Some(res) => (Some(res.applied), Some(res.failed), res.errors),
        None => (None, None, Vec::new()),
    };

    Ok(EnvShortcutSnapshot {
        ok: true,
        env_file,
        exists,
        source,
        encoding: doc.encoding.label().to_string(),
        line_ending: if doc.line_ending == "\r\n" {
            "CRLF".to_string()
        } else {
            "LF".to_string()
        },
        design_name: live.design_name.clone(),
        allegro_online: live.online,
        telenv_file,
        candidates,
        entries,
        telenv_entries,
        live_only_entries,
        source_telenv_lines: doc.source_telenv_lines,
        trailing_source_telenv_line,
        user_prefs_line: doc.user_prefs_line,
        duplicate_count,
        out_of_sync_count,
        has_undo: undo_depth > 0,
        undo_depth,
        backup_path,
        live_sync_applied,
        live_sync_failed,
        live_sync_errors,
    })
}

fn find_insertion_index(doc: &ParsedEnvDocument, kind: ShortcutKind) -> usize {
    let limit = doc
        .user_prefs_line
        .map(|l| l.saturating_sub(1))
        .unwrap_or(doc.lines.len());

    // If there is a trailing `source $TELENV` before User Preferences, insert right after it
    // (before User Preferences) so new shortcuts are never overwritten by `$TELENV`.
    let last_source_telenv = doc
        .source_telenv_lines
        .iter()
        .copied()
        .filter(|&l| l <= limit)
        .max();

    let last_same_kind = doc
        .entries
        .iter()
        .filter(|e| e.kind == kind && e.line_number <= limit)
        .map(|e| e.line_number)
        .max();

    let last_any_shortcut = doc
        .entries
        .iter()
        .filter(|e| e.line_number <= limit)
        .map(|e| e.line_number)
        .max();

    if let Some(src_line) = last_source_telenv {
        if let Some(same_line) = last_same_kind {
            if same_line > src_line {
                return same_line.min(limit);
            }
        }
        if let Some(any_line) = last_any_shortcut {
            if any_line > src_line {
                return any_line.min(limit);
            }
        }
        return src_line.min(limit);
    }

    if let Some(same_line) = last_same_kind {
        return same_line.min(limit);
    }
    if let Some(any_line) = last_any_shortcut {
        return any_line.min(limit);
    }

    // Trim trailing blank lines immediately above User Preferences section
    let mut idx = limit;
    while idx > 0 && doc.lines[idx - 1].trim().is_empty() {
        idx -= 1;
    }
    idx
}

async fn run_blocking<T, F>(task: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CommandResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| {
            CommandError::new(
                "ENV_SHORTCUT_TASK_FAILED",
                "Background env shortcut task failed.",
                error.to_string(),
            )
        })?
}

// =============================================================================
// Tauri Commands
// =============================================================================

#[tauri::command]
pub async fn env_shortcut_load(
    app: AppHandle,
    payload: Option<LoadEnvPayload>,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let override_path = payload.and_then(|p| p.file_path);
        let live = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, override_path.as_deref(), &live)?;
        build_snapshot(&app, env_file, source, candidates, telenv_file, &live, None)
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_save_entry(
    app: AppHandle,
    payload: SaveEntryPayload,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let key = normalize_input_key(&payload.key)?;
        if payload.command.contains('\r') || payload.command.contains('\n') {
            return Err(CommandError::new(
                "ENV_SHORTCUT_COMMAND_INVALID",
                "Shortcut command cannot contain line breaks.",
                String::new(),
            ));
        }
        if payload.comment.contains('\r') || payload.comment.contains('\n') {
            return Err(CommandError::new(
                "ENV_SHORTCUT_COMMENT_INVALID",
                "Shortcut comment cannot contain line breaks.",
                String::new(),
            ));
        }

        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, payload.file_path.as_deref(), &live_before)?;
        let is_session_only = payload.scope.eq_ignore_ascii_case("session");

        if is_session_only {
            if !live_before.online {
                return Err(CommandError::new(
                    "NO_ACTIVE_ALLEGRO",
                    "Allegro bridge is offline. Session-only changes require a connected Allegro session.",
                    String::new(),
                ));
            }
            let live_cmd = unwrap_outer_quotes(&format_env_command(&payload.command));
            let op = if payload.enabled && !live_cmd.trim().is_empty() {
                LiveSyncOp::Set {
                    kind: payload.kind,
                    key,
                    command: live_cmd,
                }
            } else {
                LiveSyncOp::Unset {
                    kind: payload.kind,
                    key,
                }
            };
            let sync_res = apply_live_ops(&app, &[op])?;
            let live_after = query_live_allegro_context(&app);
            return build_snapshot(
                &app,
                env_file,
                source,
                candidates,
                telenv_file,
                &live_after,
                Some(sync_res),
            );
        }

        let env_path = PathBuf::from(&env_file);
        let (before_doc, existed) = read_env_document(&env_path)?;
        let mut next_lines = before_doc.lines.clone();

        if let Some(line_no) = payload.line_number {
            let existing = before_doc
                .entries
                .iter()
                .find(|e| e.line_number == line_no)
                .ok_or_else(|| {
                    CommandError::new(
                        "ENV_SHORTCUT_LINE_NOT_FOUND",
                        "Target shortcut line no longer exists in env file. Refresh and try again.",
                        format!("line {line_no}"),
                    )
                })?;
            let formatted = format_env_shortcut_line(
                &existing.indent,
                payload.kind,
                &key,
                &payload.command,
                &payload.comment,
                payload.enabled,
            );
            next_lines[line_no - 1] = formatted;
        } else {
            if !existed || next_lines.is_empty() {
                next_lines = vec!["source $TELENV".to_string(), String::new()];
                next_lines.push(format_env_shortcut_line(
                    "",
                    payload.kind,
                    &key,
                    &payload.command,
                    &payload.comment,
                    payload.enabled,
                ));
            } else {
                let insert_at = find_insertion_index(&before_doc, payload.kind);
                let formatted = format_env_shortcut_line(
                    "",
                    payload.kind,
                    &key,
                    &payload.command,
                    &payload.comment,
                    payload.enabled,
                );
                next_lines.insert(insert_at, formatted);
            }
        }

        let next_text = serialize_env_lines(&next_lines, before_doc.line_ending);
        let next_bytes = encode_text_preserving(&next_text, before_doc.encoding);
        write_env_bytes_safely(&app, &env_path, &next_bytes, true)?;

        let after_doc = parse_env_text(&next_text, before_doc.encoding);
        let mut sync_result = None;
        if live_before.online {
            let mut ops = compute_live_diff_ops(&before_doc, &after_doc);
            // If the saved key is enabled and currently out of sync in Allegro, push it too
            let saved_canon = canonical_allegro_key(&key);
            if payload.enabled {
                if let Some(effective) = compute_effective_map(&after_doc).get(&saved_canon) {
                    let already_in_ops = ops.iter().any(|op| match op {
                        LiveSyncOp::Set { key: k, .. } | LiveSyncOp::Unset { key: k, .. } => {
                            canonical_allegro_key(k) == saved_canon
                        }
                    });
                    if !already_in_ops {
                        let live_matches = live_before.bindings.iter().any(|b| {
                            canonical_allegro_key(&b.key) == saved_canon
                                && b.kind == effective.kind
                                && normalize_cmd_for_compare(&b.command)
                                    == normalize_cmd_for_compare(&effective.live_command)
                        });
                        if !live_matches {
                            if effective.live_command.trim().is_empty() {
                                ops.push(LiveSyncOp::Unset {
                                    kind: effective.kind,
                                    key: effective.key.clone(),
                                });
                            } else {
                                ops.push(LiveSyncOp::Set {
                                    kind: effective.kind,
                                    key: effective.key.clone(),
                                    command: effective.live_command.clone(),
                                });
                            }
                        }
                    }
                }
            }
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_toggle_entry(
    app: AppHandle,
    payload: ToggleEntryPayload,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, payload.file_path.as_deref(), &live_before)?;
        let env_path = PathBuf::from(&env_file);
        let (before_doc, _) = read_env_document(&env_path)?;

        let existing = before_doc
            .entries
            .iter()
            .find(|e| e.line_number == payload.line_number)
            .ok_or_else(|| {
                CommandError::new(
                    "ENV_SHORTCUT_LINE_NOT_FOUND",
                    "Target shortcut line no longer exists in env file.",
                    format!("line {}", payload.line_number),
                )
            })?;

        if payload.scope.eq_ignore_ascii_case("session") {
            if !live_before.online {
                return Err(CommandError::new(
                    "NO_ACTIVE_ALLEGRO",
                    "Allegro bridge is offline.",
                    String::new(),
                ));
            }
            let op = if payload.enabled && !existing.live_command.trim().is_empty() {
                LiveSyncOp::Set {
                    kind: existing.kind,
                    key: existing.key.clone(),
                    command: existing.live_command.clone(),
                }
            } else {
                LiveSyncOp::Unset {
                    kind: existing.kind,
                    key: existing.key.clone(),
                }
            };
            let sync_res = apply_live_ops(&app, &[op])?;
            let live_after = query_live_allegro_context(&app);
            return build_snapshot(
                &app,
                env_file,
                source,
                candidates,
                telenv_file,
                &live_after,
                Some(sync_res),
            );
        }

        let mut next_lines = before_doc.lines.clone();
        let raw = &before_doc.lines[payload.line_number - 1];
        let trimmed_start = raw.trim_start_matches([' ', '\t']);
        let indent = &raw[..raw.len() - trimmed_start.len()];
        let next_line = if payload.enabled {
            if let Some(after_hash) = trimmed_start.strip_prefix('#') {
                let body = after_hash.strip_prefix(' ').unwrap_or(after_hash);
                format!("{indent}{body}")
            } else {
                raw.clone()
            }
        } else if trimmed_start.starts_with('#') {
            raw.clone()
        } else {
            format!("{indent}#{trimmed_start}")
        };

        next_lines[payload.line_number - 1] = next_line;
        let next_text = serialize_env_lines(&next_lines, before_doc.line_ending);
        let next_bytes = encode_text_preserving(&next_text, before_doc.encoding);
        write_env_bytes_safely(&app, &env_path, &next_bytes, true)?;

        let after_doc = parse_env_text(&next_text, before_doc.encoding);
        let mut sync_result = None;
        if live_before.online {
            let ops = compute_live_diff_ops(&before_doc, &after_doc);
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_delete_entry(
    app: AppHandle,
    payload: DeleteEntryPayload,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, payload.file_path.as_deref(), &live_before)?;
        let env_path = PathBuf::from(&env_file);
        let (before_doc, _) = read_env_document(&env_path)?;

        let existing = before_doc
            .entries
            .iter()
            .find(|e| e.line_number == payload.line_number)
            .ok_or_else(|| {
                CommandError::new(
                    "ENV_SHORTCUT_LINE_NOT_FOUND",
                    "Target shortcut line no longer exists in env file.",
                    format!("line {}", payload.line_number),
                )
            })?;

        if payload.scope.eq_ignore_ascii_case("session") {
            if !live_before.online {
                return Err(CommandError::new(
                    "NO_ACTIVE_ALLEGRO",
                    "Allegro bridge is offline.",
                    String::new(),
                ));
            }
            let op = LiveSyncOp::Unset {
                kind: existing.kind,
                key: existing.key.clone(),
            };
            let sync_res = apply_live_ops(&app, &[op])?;
            let live_after = query_live_allegro_context(&app);
            return build_snapshot(
                &app,
                env_file,
                source,
                candidates,
                telenv_file,
                &live_after,
                Some(sync_res),
            );
        }

        let mut next_lines = before_doc.lines.clone();
        next_lines.remove(payload.line_number - 1);
        let next_text = serialize_env_lines(&next_lines, before_doc.line_ending);
        let next_bytes = encode_text_preserving(&next_text, before_doc.encoding);
        write_env_bytes_safely(&app, &env_path, &next_bytes, true)?;

        let after_doc = parse_env_text(&next_text, before_doc.encoding);
        let mut sync_result = None;
        if live_before.online {
            let ops = compute_live_diff_ops(&before_doc, &after_doc);
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_sync_all_live(
    app: AppHandle,
    payload: Option<LoadEnvPayload>,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let override_path = payload.and_then(|p| p.file_path);
        let live_before = query_live_allegro_context(&app);
        if !live_before.online {
            return Err(CommandError::new(
                "NO_ACTIVE_ALLEGRO",
                "Allegro bridge is offline. Start Allegro with BoomFlow Bridge to sync shortcuts live.",
                String::new(),
            ));
        }

        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, override_path.as_deref(), &live_before)?;
        let (doc, _) = read_env_document(Path::new(&env_file))?;

        // Push every effective enabled shortcut in file order (last definition wins)
        let mut ordered_effective: Vec<ParsedLineEntry> = Vec::new();
        let mut index_by_canon: HashMap<String, usize> = HashMap::new();
        for entry in &doc.entries {
            if !entry.enabled {
                continue;
            }
            if let Some(&pos) = index_by_canon.get(&entry.canonical_key) {
                ordered_effective[pos] = entry.clone();
            } else {
                index_by_canon.insert(entry.canonical_key.clone(), ordered_effective.len());
                ordered_effective.push(entry.clone());
            }
        }

        let ops: Vec<LiveSyncOp> = ordered_effective
            .into_iter()
            .map(|e| {
                if e.live_command.trim().is_empty() {
                    LiveSyncOp::Unset {
                        kind: e.kind,
                        key: e.key,
                    }
                } else {
                    LiveSyncOp::Set {
                        kind: e.kind,
                        key: e.key,
                        command: e.live_command,
                    }
                }
            })
            .collect();

        let sync_res = apply_live_ops(&app, &ops)?;
        let live_after = query_live_allegro_context(&app);
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            Some(sync_res),
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_fix_source_telenv(
    app: AppHandle,
    payload: Option<LoadEnvPayload>,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let override_path = payload.and_then(|p| p.file_path);
        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, override_path.as_deref(), &live_before)?;
        let env_path = PathBuf::from(&env_file);
        let (before_doc, existed) = read_env_document(&env_path)?;
        if !existed {
            return build_snapshot(
                &app,
                env_file,
                source,
                candidates,
                telenv_file,
                &live_before,
                None,
            );
        }

        let limit = before_doc
            .user_prefs_line
            .map(|l| l.saturating_sub(1))
            .unwrap_or(before_doc.lines.len());
        let mut next_lines = Vec::with_capacity(before_doc.lines.len());
        let mut kept_first_source = false;

        for (idx, line) in before_doc.lines.iter().enumerate() {
            if idx < limit && is_source_telenv_line(line) {
                if !kept_first_source && idx == 0 {
                    next_lines.push(line.clone());
                    kept_first_source = true;
                }
                continue;
            }
            next_lines.push(line.clone());
        }
        if !kept_first_source {
            next_lines.insert(0, "source $TELENV".to_string());
        }

        let next_text = serialize_env_lines(&next_lines, before_doc.line_ending);
        let next_bytes = encode_text_preserving(&next_text, before_doc.encoding);
        write_env_bytes_safely(&app, &env_path, &next_bytes, true)?;

        // Also re-sync all effective shortcuts to live Allegro if connected
        let after_doc = parse_env_text(&next_text, before_doc.encoding);
        let mut sync_result = None;
        if live_before.online {
            let effective = compute_effective_map(&after_doc);
            let ops: Vec<LiveSyncOp> = effective
                .into_values()
                .map(|e| {
                    if e.live_command.trim().is_empty() {
                        LiveSyncOp::Unset {
                            kind: e.kind,
                            key: e.key,
                        }
                    } else {
                        LiveSyncOp::Set {
                            kind: e.kind,
                            key: e.key,
                            command: e.live_command,
                        }
                    }
                })
                .collect();
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_apply_template(
    app: AppHandle,
    payload: ApplyTemplatePayload,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        if payload.items.is_empty() {
            return Err(CommandError::new(
                "ENV_TEMPLATE_EMPTY",
                "Template contains no shortcut items.",
                String::new(),
            ));
        }

        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, payload.file_path.as_deref(), &live_before)?;
        let overwrite = payload.conflict_mode.eq_ignore_ascii_case("overwrite");

        if payload.scope.eq_ignore_ascii_case("session") {
            if !live_before.online {
                return Err(CommandError::new(
                    "NO_ACTIVE_ALLEGRO",
                    "Allegro bridge is offline.",
                    String::new(),
                ));
            }
            let existing_live: HashSet<String> = live_before
                .bindings
                .iter()
                .map(|b| canonical_allegro_key(&b.key))
                .collect();
            let mut ops = Vec::new();
            for item in &payload.items {
                let key = normalize_input_key(&item.key)?;
                let canon = canonical_allegro_key(&key);
                if !overwrite && existing_live.contains(&canon) {
                    continue;
                }
                let live_cmd = unwrap_outer_quotes(&format_env_command(&item.command));
                if !live_cmd.is_empty() {
                    ops.push(LiveSyncOp::Set {
                        kind: item.kind,
                        key,
                        command: live_cmd,
                    });
                }
            }
            let sync_res = apply_live_ops(&app, &ops)?;
            let live_after = query_live_allegro_context(&app);
            return build_snapshot(
                &app,
                env_file,
                source,
                candidates,
                telenv_file,
                &live_after,
                Some(sync_res),
            );
        }

        let env_path = PathBuf::from(&env_file);
        let (before_doc, existed) = read_env_document(&env_path)?;
        let mut next_lines = if !existed || before_doc.lines.is_empty() {
            vec!["source $TELENV".to_string(), String::new()]
        } else {
            before_doc.lines.clone()
        };

        let mut existing_enabled_line: HashMap<String, usize> = HashMap::new();
        for entry in &before_doc.entries {
            if entry.enabled {
                existing_enabled_line.insert(entry.canonical_key.clone(), entry.line_number);
            }
        }

        let mut to_insert = Vec::new();
        for item in &payload.items {
            let key = normalize_input_key(&item.key)?;
            let canon = canonical_allegro_key(&key);
            let formatted = format_env_shortcut_line(
                "",
                item.kind,
                &key,
                &item.command,
                &item.comment,
                true,
            );
            if let Some(&line_no) = existing_enabled_line.get(&canon) {
                if overwrite && line_no >= 1 && line_no <= next_lines.len() {
                    next_lines[line_no - 1] = formatted;
                }
            } else {
                to_insert.push(formatted);
            }
        }

        if !to_insert.is_empty() {
            let insert_at = if !existed || before_doc.lines.is_empty() {
                next_lines.len()
            } else {
                find_insertion_index(&before_doc, ShortcutKind::Funckey)
            };
            for (offset, line) in to_insert.into_iter().enumerate() {
                next_lines.insert(insert_at + offset, line);
            }
        }

        let next_text = serialize_env_lines(&next_lines, before_doc.line_ending);
        let next_bytes = encode_text_preserving(&next_text, before_doc.encoding);
        write_env_bytes_safely(&app, &env_path, &next_bytes, true)?;

        let after_doc = parse_env_text(&next_text, before_doc.encoding);
        let mut sync_result = None;
        if live_before.online {
            let ops = compute_live_diff_ops(&before_doc, &after_doc);
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_undo(
    app: AppHandle,
    payload: Option<LoadEnvPayload>,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let override_path = payload.and_then(|p| p.file_path);
        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, override_path.as_deref(), &live_before)?;
        let env_path = PathBuf::from(&env_file);
        let (before_doc, _) = read_env_document(&env_path)?;

        let prev = pop_undo_snapshot(&env_path).ok_or_else(|| {
            CommandError::new(
                "ENV_UNDO_EMPTY",
                "No previous env snapshot available to undo.",
                String::new(),
            )
        })?;

        if prev.existed {
            write_env_bytes_safely(&app, &env_path, &prev.raw_bytes, false)?;
        } else if env_path.is_file() {
            let _ = fs::remove_file(&env_path);
        }

        let (after_doc, _) = read_env_document(&env_path)?;
        let mut sync_result = None;
        if live_before.online {
            let ops = compute_live_diff_ops(&before_doc, &after_doc);
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_read_raw(
    app: AppHandle,
    payload: Option<LoadEnvPayload>,
) -> CommandResult<EnvRawContent> {
    run_blocking(move || {
        let override_path = payload.and_then(|p| p.file_path);
        let live = query_live_allegro_context(&app);
        let (env_file, _source, _candidates, _telenv) =
            resolve_target_env(&app, override_path.as_deref(), &live)?;
        let path = Path::new(&env_file);
        if !path.is_file() {
            return Ok(EnvRawContent {
                env_file,
                exists: false,
                encoding: TextEncoding::Utf8.label().to_string(),
                line_ending: "CRLF".to_string(),
                content: "source $TELENV\n".to_string(),
            });
        }
        let raw = fs::read(path).map_err(|error| {
            CommandError::new(
                "ENV_READ_FAILED",
                "Failed to read Allegro env file.",
                format!("{}: {}", path.display(), error),
            )
        })?;
        let (text, encoding) = decode_bytes_auto(&raw);
        let line_ending = detect_line_ending(&text);
        Ok(EnvRawContent {
            env_file,
            exists: true,
            encoding: encoding.label().to_string(),
            line_ending: if line_ending == "\r\n" {
                "CRLF".to_string()
            } else {
                "LF".to_string()
            },
            content: text.replace("\r\n", "\n"),
        })
    })
    .await
}

#[tauri::command]
pub async fn env_shortcut_save_raw(
    app: AppHandle,
    payload: SaveRawPayload,
) -> CommandResult<EnvShortcutSnapshot> {
    run_blocking(move || {
        let live_before = query_live_allegro_context(&app);
        let (env_file, source, candidates, telenv_file) =
            resolve_target_env(&app, payload.file_path.as_deref(), &live_before)?;
        let env_path = PathBuf::from(&env_file);
        let (before_doc, _) = read_env_document(&env_path)?;

        let normalized = payload.content.replace("\r\n", "\n");
        let with_ending = if before_doc.line_ending == "\r\n" {
            normalized.replace('\n', "\r\n")
        } else {
            normalized
        };
        let bytes = encode_text_preserving(&with_ending, before_doc.encoding);
        write_env_bytes_safely(&app, &env_path, &bytes, true)?;

        let after_doc = parse_env_text(&with_ending, before_doc.encoding);
        let mut sync_result = None;
        if payload.sync_live && live_before.online {
            let ops = compute_live_diff_ops(&before_doc, &after_doc);
            if !ops.is_empty() {
                sync_result = Some(apply_live_ops(&app, &ops)?);
            }
        }

        let live_after = if live_before.online {
            query_live_allegro_context(&app)
        } else {
            live_before
        };
        build_snapshot(
            &app,
            env_file,
            source,
            candidates,
            telenv_file,
            &live_after,
            sync_result,
        )
    })
    .await
}

// =============================================================================
// Unit Tests
// =============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_ENV: &str = "\
source $TELENV\r\n\
\r\n\
## F1 is normally reserved by the system\r\n\
#alias F2 zoom fit\r\n\
funckey w add connect\t\t# route trace\r\n\
funckey ~a add fshape\t\t# add shape\r\n\
#funckey c color192\t\t# colors\r\n\
funckey p 'settoggle no_shape_fill ;redraw'\r\n\
funckey \" \" iangle 90\r\n\
alias ~A toggle\r\n\
alias ~W \r\n\
alias Pgdown zoom out\r\n\
funckey ~1 'pop bbdrill;pop swap;subclass top'\r\n\
source $TELENV\r\n\
### User Preferences section\r\n\
### This section is computer generated.\r\n\
set padpath = . symbols\r\n\
alias should_not_be_parsed foo\r\n";

    #[test]
    fn parses_real_world_env_and_stops_at_user_prefs() {
        let doc = parse_env_text(SAMPLE_ENV, TextEncoding::Utf8);
        assert_eq!(doc.line_ending, "\r\n");
        assert_eq!(doc.source_telenv_lines, vec![1, 14]);
        assert_eq!(doc.user_prefs_line, Some(15));

        // Should NOT include ## doc header or anything after User Preferences
        assert_eq!(doc.entries.len(), 10);

        // #alias F2 zoom fit -> disabled
        assert_eq!(doc.entries[0].kind, ShortcutKind::Alias);
        assert_eq!(doc.entries[0].key, "F2");
        assert!(!doc.entries[0].enabled);
        assert_eq!(doc.entries[0].command, "zoom fit");

        // funckey w add connect # route trace
        assert_eq!(doc.entries[1].kind, ShortcutKind::Funckey);
        assert_eq!(doc.entries[1].key, "w");
        assert!(doc.entries[1].enabled);
        assert_eq!(doc.entries[1].command, "add connect");
        assert_eq!(doc.entries[1].comment, "route trace");

        // funckey p 'settoggle no_shape_fill ;redraw'
        assert_eq!(doc.entries[4].key, "p");
        assert_eq!(
            doc.entries[4].command,
            "'settoggle no_shape_fill ;redraw'"
        );
        assert_eq!(
            doc.entries[4].live_command,
            "settoggle no_shape_fill ;redraw"
        );

        // funckey " " iangle 90 -> space key!
        assert_eq!(doc.entries[5].key, " ");
        assert_eq!(doc.entries[5].canonical_key, " ");
        assert_eq!(doc.entries[5].command, "iangle 90");

        // ~a and ~A normalize to the same canonical key!
        assert_eq!(doc.entries[2].canonical_key, "~a");
        assert_eq!(doc.entries[6].canonical_key, "~a");

        // Empty unbind alias ~W
        assert_eq!(doc.entries[7].key, "~W");
        assert_eq!(doc.entries[7].command, "");
        assert_eq!(doc.entries[7].live_command, "");
    }

    #[test]
    fn single_letter_case_sensitivity_vs_modifier_insensitivity() {
        assert_ne!(canonical_allegro_key("m"), canonical_allegro_key("M"));
        assert_eq!(canonical_allegro_key("~a"), canonical_allegro_key("~A"));
        assert_eq!(canonical_allegro_key("F2"), canonical_allegro_key("f2"));
        assert_eq!(canonical_allegro_key("SF5"), canonical_allegro_key("sf5"));
        assert_eq!(
            canonical_allegro_key("PgUp"),
            canonical_allegro_key("pgup")
        );
        assert_eq!(canonical_allegro_key("Tab"), canonical_allegro_key("tab"));
        assert_eq!(canonical_allegro_key(" "), " ");
    }

    #[test]
    fn formats_space_key_and_compound_commands_safely() {
        assert_eq!(
            format_env_shortcut_line("", ShortcutKind::Funckey, " ", "iangle 90", "rotate", true),
            "funckey \" \" iangle 90  # rotate"
        );
        assert_eq!(
            format_env_shortcut_line(
                "",
                ShortcutKind::Funckey,
                "p",
                "settoggle no_shape_fill;redraw",
                "",
                true
            ),
            "funckey p 'settoggle no_shape_fill;redraw'"
        );
        assert_eq!(
            format_env_shortcut_line("", ShortcutKind::Alias, "F2", "zoom fit", "", false),
            "#alias F2 zoom fit"
        );
    }

    #[test]
    fn computes_live_diff_ops_accurately() {
        let before = parse_env_text(
            "source $TELENV\nfunckey w add connect\nfunckey m move\nalias F2 zoom fit\n",
            TextEncoding::Utf8,
        );
        let after = parse_env_text(
            "source $TELENV\nfunckey w slide\n#funckey m move\nalias F2 zoom fit\nfunckey \" \" iangle 90\n",
            TextEncoding::Utf8,
        );
        let ops = compute_live_diff_ops(&before, &after);
        assert!(ops.contains(&LiveSyncOp::Unset {
            kind: ShortcutKind::Funckey,
            key: "m".to_string()
        }));
        assert!(ops.contains(&LiveSyncOp::Set {
            kind: ShortcutKind::Funckey,
            key: "w".to_string(),
            command: "slide".to_string()
        }));
        assert!(ops.contains(&LiveSyncOp::Set {
            kind: ShortcutKind::Funckey,
            key: " ".to_string(),
            command: "iangle 90".to_string()
        }));
        assert_eq!(ops.len(), 3);
    }

    #[test]
    fn insertion_stays_above_user_prefs_and_after_trailing_source_telenv() {
        let doc = parse_env_text(SAMPLE_ENV, TextEncoding::Utf8);
        let idx = find_insertion_index(&doc, ShortcutKind::Funckey);
        // Line 14 is `source $TELENV`, line 15 is `### User Preferences section`
        // 0-based index 14 places the new line right after `source $TELENV` and before User Prefs!
        assert_eq!(idx, 14);
    }

    #[test]
    fn preserves_utf8_and_gbk_chinese_comments_round_trip() {
        let utf8_text = "source $TELENV\r\nfunckey w add connect  # 走线\r\n";
        let (decoded, enc) = decode_bytes_auto(utf8_text.as_bytes());
        assert_eq!(enc, TextEncoding::Utf8);
        let doc = parse_env_text(&decoded, enc);
        assert_eq!(doc.entries.len(), 1);
        assert_eq!(doc.entries[0].comment, "走线");
        let reencoded = encode_text_preserving(&decoded, enc);
        assert_eq!(reencoded, utf8_text.as_bytes());

        // Non-UTF-8 GBK bytes for "# 走线" (0xD7 0xDF 0xCF 0xDF)
        let mut gbk_bytes = b"funckey w add connect  # ".to_vec();
        gbk_bytes.extend_from_slice(&[0xD7, 0xDF, 0xCF, 0xDF, b'\r', b'\n']);
        let (decoded_gbk, enc_gbk) = decode_bytes_auto(&gbk_bytes);
        assert_eq!(enc_gbk, TextEncoding::AnsiAcp);
        let doc_gbk = parse_env_text(&decoded_gbk, enc_gbk);
        assert_eq!(doc_gbk.entries.len(), 1);
        assert_eq!(doc_gbk.entries[0].key, "w");
        assert_eq!(doc_gbk.entries[0].command, "add connect");
    }

    #[test]
    fn ignores_prose_comments_and_handles_quoted_hashes() {
        let sample = "\
# alias is used for shortcuts\n\
# funckey example: press m to move\n\
funckey a 'add text #1'  # label note\n\
#funckey b move  # disabled move\n";
        let doc = parse_env_text(sample, TextEncoding::Utf8);
        assert_eq!(doc.entries.len(), 2);
        assert_eq!(doc.entries[0].key, "a");
        assert_eq!(doc.entries[0].command, "'add text #1'");
        assert_eq!(doc.entries[0].live_command, "add text #1");
        assert_eq!(doc.entries[0].comment, "label note");
        assert!(doc.entries[0].enabled);

        assert_eq!(doc.entries[1].key, "b");
        assert_eq!(doc.entries[1].command, "move");
        assert_eq!(doc.entries[1].comment, "disabled move");
        assert!(!doc.entries[1].enabled);
    }
}
