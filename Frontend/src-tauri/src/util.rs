//! Shared payload extraction, blocking-task orchestration, ASCII temp-dir resolution,
//! and SKILL JSON parsing helpers.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

use encoding_rs::Encoding;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::{
    bridge,
    error::{CommandError, CommandResult},
    models::BridgeCommandResult,
};

const PUBLIC_TEMP_DIR_NAME: &str = "boomflow_temp";
const DEFAULT_PUBLIC_ROOT: &str = r"C:\Users\Public";

fn strip_extended_path_prefix(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn resolve_public_temp_dir_from(public_env: Option<&str>) -> PathBuf {
    if let Some(raw) = public_env {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && trimmed.is_ascii() {
            return strip_extended_path_prefix(&PathBuf::from(trimmed).join(PUBLIC_TEMP_DIR_NAME));
        }
    }
    PathBuf::from(DEFAULT_PUBLIC_ROOT).join(PUBLIC_TEMP_DIR_NAME)
}

fn choose_ascii_temp_dir(primary: PathBuf, public_env: Option<&str>) -> (PathBuf, bool) {
    let cleaned = strip_extended_path_prefix(&primary);
    if cleaned.to_string_lossy().is_ascii() {
        (cleaned, false)
    } else {
        (resolve_public_temp_dir_from(public_env), true)
    }
}

/// Returns the pure-ASCII Public fallback temp root (`%PUBLIC%\boomflow_temp`, defaulting to
/// `C:\Users\Public\boomflow_temp`), used when the system temp path contains Chinese or other
/// non-ASCII characters that Cadence Allegro / OrCAD Capture cannot load.
pub fn public_temp_dir() -> PathBuf {
    let public_env = env::var("PUBLIC").ok();
    resolve_public_temp_dir_from(public_env.as_deref())
}

/// Returns a pure-ASCII temp directory suitable for passing paths to Cadence Allegro / Capture.
///
/// - When `std::env::temp_dir()` is already pure ASCII, returns it unchanged.
/// - When `std::env::temp_dir()` contains Chinese or other non-ASCII characters (for example,
///   a Chinese Windows username like `C:\Users\测试用户\AppData\Local\Temp`), creates and returns
///   `%PUBLIC%\boomflow_temp` (defaulting to `C:\Users\Public\boomflow_temp`).
pub fn ascii_temp_dir() -> PathBuf {
    let public_env = env::var("PUBLIC").ok();
    let (chosen, used_fallback) = choose_ascii_temp_dir(env::temp_dir(), public_env.as_deref());
    if used_fallback {
        let _ = fs::create_dir_all(&chosen);
    }
    chosen
}

/// Returns `Some(public_temp_dir)` only when the inherited system temp directory contains
/// non-ASCII characters and Cadence child processes should override `TEMP` / `TMP`.
pub fn ascii_temp_override_dir() -> Option<PathBuf> {
    let public_env = env::var("PUBLIC").ok();
    let (chosen, used_fallback) = choose_ascii_temp_dir(env::temp_dir(), public_env.as_deref());
    if used_fallback {
        let _ = fs::create_dir_all(&chosen);
        Some(chosen)
    } else {
        None
    }
}

/// Overrides `TEMP` and `TMP` on a Cadence child process when the system temp path contains
/// non-ASCII characters so Allegro/Capture internal scratch files also stay pure ASCII.
pub fn apply_ascii_temp_env(cmd: &mut Command) {
    if let Some(dir) = ascii_temp_override_dir() {
        cmd.env("TEMP", &dir);
        cmd.env("TMP", &dir);
    }
}

pub async fn run_blocking_command<T, F>(task: F) -> CommandResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> CommandResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| {
            CommandError::new(
                "COMMAND_TASK_JOIN_FAILED",
                "Blocking command task failed.",
                error.to_string(),
            )
        })?
}

pub fn string_field(payload: &Value, key: &str, default: &str) -> String {
    payload
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or(default)
        .trim()
        .to_string()
}

pub fn number_field(payload: &Value, key: &str, default: f64) -> f64 {
    payload.get(key).and_then(Value::as_f64).unwrap_or(default)
}

pub fn bool_field(payload: &Value, key: &str, default: bool) -> bool {
    payload.get(key).and_then(Value::as_bool).unwrap_or(default)
}

pub fn parse_skill_json_result(result: &BridgeCommandResult) -> Result<Value, String> {
    if result.status.eq_ignore_ascii_case("ERROR") {
        let detail = result
            .result
            .as_ref()
            .map(bridge::normalize_skill_result_text)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "SKILL evaluation failed".to_string());
        return Err(format!("Allegro SKILL error: {}", detail));
    }
    let Some(raw) = result.result.as_ref() else {
        return Err("Allegro returned an empty result.".to_string());
    };
    if bridge::is_skill_nil_like(raw) {
        return Err("Allegro returned nil.".to_string());
    }
    if raw.is_object() {
        return Ok(raw.clone());
    }

    let decoded_bytes = bridge::decode_skill_result_bytes(raw);
    let mut last_err: Option<String> = None;

    match parse_allegro_json_bytes::<Value>(&decoded_bytes) {
        Ok(Value::Object(map)) => return Ok(Value::Object(map)),
        Ok(Value::String(inner)) => {
            if let Ok(Value::Object(map)) = parse_allegro_json_bytes::<Value>(inner.as_bytes()) {
                return Ok(Value::Object(map));
            }
        }
        Ok(_) => {}
        Err(err) => {
            last_err = Some(err.to_string());
        }
    }

    if let Some(raw_str) = raw.as_str() {
        let trimmed = raw_str.trim();
        if let Ok(Value::Object(map)) = parse_allegro_json_bytes::<Value>(trimmed.as_bytes()) {
            return Ok(Value::Object(map));
        }
    }

    let normalized = decode_allegro_text_bytes(&decoded_bytes);
    let preview: String = normalized.trim().chars().take(240).collect();
    match last_err {
        Some(err) => Err(format!("JSON parse error ({}): {}", err, preview)),
        None => Err(format!("Unexpected Allegro response: {}", preview)),
    }
}

/// Parses a SKILL JSON object response and validates its boolean `ok` field,
/// mapping parse errors and `ok == false` payloads to structured `CommandError`s.
pub fn parse_skill_json_ok(
    result: &BridgeCommandResult,
    invalid_code: &str,
    invalid_msg: &str,
    failed_code: &str,
    failed_default_msg: &str,
) -> CommandResult<Value> {
    let parsed = parse_skill_json_result(result)
        .map_err(|detail| CommandError::new(invalid_code, invalid_msg, detail))?;
    if !parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let err_msg = parsed
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or(failed_default_msg)
            .to_string();
        return Err(CommandError::new(failed_code, err_msg.clone(), err_msg));
    }
    Ok(parsed)
}

/// Unwraps SKILL JSON array results that may be double-encoded as a JSON string.
pub fn parse_skill_json_array(result: &BridgeCommandResult) -> Vec<Value> {
    if result.status.eq_ignore_ascii_case("ERROR") {
        return Vec::new();
    }
    let Some(raw) = result.result.as_ref() else {
        return Vec::new();
    };
    if let Some(arr) = raw.as_array() {
        return arr.clone();
    }
    let bytes = bridge::decode_skill_result_bytes(raw);
    if bytes.is_empty() {
        return Vec::new();
    }
    let first = parse_allegro_json_bytes::<Value>(&bytes)
        .unwrap_or_else(|_| Value::String(decode_allegro_text_bytes(&bytes)));
    let parsed = if let Value::String(inner) = first {
        parse_allegro_json_bytes::<Value>(inner.as_bytes()).unwrap_or(Value::String(inner))
    } else {
        first
    };
    parsed.as_array().cloned().unwrap_or_default()
}

// =============================================================================
// Allegro / Cadence Multi-Encoding Text & JSON Helpers (UTF-8 / CP_ACP / GB18030)
// =============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DbcsBackslashTrailKind {
    /// CP936 (GBK / GB18030): lead 0x81..=0xFE, trail 0x40..=0xFE (excluding 0x7F)
    Gbk,
    /// CP950 (Big5): lead 0x81..=0xFE, trail 0x40..=0x7E or 0xA1..=0xFE
    Big5,
    /// CP932 (Shift_JIS): lead 0x81..=0x9F or 0xE0..=0xFC, trail 0x40..=0xFC (excluding 0x7F)
    ShiftJis,
}

/// Code page passed to MultiByteToWideChar / WideCharToMultiByte.
/// Production: CP_ACP (0) = live system ANSI code page (what Allegro/Capture use).
/// Unit tests: pinned to 936 (GBK) so GBK fixtures are deterministic on any runner
/// locale (GitHub windows-latest is CP1252).
#[cfg(all(windows, not(test)))]
const ANSI_CODE_PAGE_ARG: u32 = 0;
#[cfg(all(windows, test))]
const ANSI_CODE_PAGE_ARG: u32 = 936;

#[cfg(all(windows, not(test)))]
fn active_windows_acp() -> Option<u32> {
    extern "system" {
        fn GetACP() -> u32;
    }
    let cp = unsafe { GetACP() };
    (cp != 0).then_some(cp)
}

#[cfg(all(windows, test))]
fn active_windows_acp() -> Option<u32> {
    Some(936)
}

#[cfg(not(windows))]
fn active_windows_acp() -> Option<u32> {
    None
}

#[cfg(windows)]
fn decode_ansi_acp_with_flags(bytes: &[u8], flags: u32) -> Option<String> {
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
    let len = i32::try_from(bytes.len()).ok()?;
    unsafe {
        let wide_len = MultiByteToWideChar(
            ANSI_CODE_PAGE_ARG,
            flags,
            bytes.as_ptr(),
            len,
            std::ptr::null_mut(),
            0,
        );
        if wide_len <= 0 {
            return None;
        }
        let mut wide_buf = vec![0u16; wide_len as usize];
        let written = MultiByteToWideChar(
            ANSI_CODE_PAGE_ARG,
            flags,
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

#[cfg(windows)]
fn decode_ansi_acp_strict(bytes: &[u8]) -> Option<String> {
    const MB_ERR_INVALID_CHARS: u32 = 0x0000_0008;
    decode_ansi_acp_with_flags(bytes, MB_ERR_INVALID_CHARS)
}

#[cfg(not(windows))]
fn decode_ansi_acp_strict(_bytes: &[u8]) -> Option<String> {
    None
}

#[cfg(windows)]
fn decode_ansi_acp_lossy(bytes: &[u8]) -> Option<String> {
    decode_ansi_acp_with_flags(bytes, 0)
}

#[cfg(not(windows))]
fn decode_ansi_acp_lossy(_bytes: &[u8]) -> Option<String> {
    None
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
    let wide: Vec<u16> = text.encode_utf16().collect();
    let wide_len = i32::try_from(wide.len()).ok()?;
    unsafe {
        let mb_len = WideCharToMultiByte(
            ANSI_CODE_PAGE_ARG,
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
            ANSI_CODE_PAGE_ARG,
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

fn whatwg_encoding_for_windows_cp(cp: u32) -> Option<&'static Encoding> {
    match cp {
        936 | 54936 => Some(encoding_rs::GB18030),
        950 => Some(encoding_rs::BIG5),
        932 => Some(encoding_rs::SHIFT_JIS),
        949 => Some(encoding_rs::EUC_KR),
        874 => Some(encoding_rs::WINDOWS_874),
        1250 => Some(encoding_rs::WINDOWS_1250),
        1251 => Some(encoding_rs::WINDOWS_1251),
        1252 => Some(encoding_rs::WINDOWS_1252),
        1253 => Some(encoding_rs::WINDOWS_1253),
        1254 => Some(encoding_rs::WINDOWS_1254),
        1255 => Some(encoding_rs::WINDOWS_1255),
        1256 => Some(encoding_rs::WINDOWS_1256),
        1257 => Some(encoding_rs::WINDOWS_1257),
        1258 => Some(encoding_rs::WINDOWS_1258),
        _ => None,
    }
}

fn preferred_dbcs_backslash_kind() -> Option<DbcsBackslashTrailKind> {
    match active_windows_acp() {
        Some(936) | Some(54936) | Some(65001) | None => Some(DbcsBackslashTrailKind::Gbk),
        Some(950) => Some(DbcsBackslashTrailKind::Big5),
        Some(932) => Some(DbcsBackslashTrailKind::ShiftJis),
        Some(_) => None,
    }
}

fn is_dbcs_lead(b: u8, kind: DbcsBackslashTrailKind) -> bool {
    match kind {
        DbcsBackslashTrailKind::Gbk | DbcsBackslashTrailKind::Big5 => (0x81..=0xFE).contains(&b),
        DbcsBackslashTrailKind::ShiftJis => {
            (0x81..=0x9F).contains(&b) || (0xE0..=0xFC).contains(&b)
        }
    }
}

fn is_dbcs_trail(b: u8, kind: DbcsBackslashTrailKind) -> bool {
    match kind {
        DbcsBackslashTrailKind::Gbk => (0x40..=0x7E).contains(&b) || (0x80..=0xFE).contains(&b),
        DbcsBackslashTrailKind::Big5 => (0x40..=0x7E).contains(&b) || (0xA1..=0xFE).contains(&b),
        DbcsBackslashTrailKind::ShiftJis => {
            (0x40..=0x7E).contains(&b) || (0x80..=0xFC).contains(&b)
        }
    }
}

/// Repairs DBCS JSON byte streams produced by SKILL's byte-wise `json_escape`, which doubles
/// every `0x5C` (`\`) byte—including `0x5C` trail bytes inside GBK / Big5 / Shift-JIS characters
/// (e.g. GBK `尃` `0x8F 0x5C` -> `0x8F 0x5C 0x5C`). Also escapes any bare ASCII control bytes
/// (`< 0x20`) inside JSON string literals.
fn repair_allegro_dbcs_json_bytes(raw: &[u8], kind: DbcsBackslashTrailKind) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut in_string = false;
    let mut i = 0;

    while i < raw.len() {
        let b = raw[i];
        if !in_string {
            out.push(b);
            if b == b'"' {
                in_string = true;
            }
            i += 1;
            continue;
        }

        if b == b'"' {
            out.push(b);
            in_string = false;
            i += 1;
        } else if b == b'\\' {
            out.push(b);
            if i + 1 < raw.len() {
                out.push(raw[i + 1]);
                i += 2;
            } else {
                i += 1;
            }
        } else if is_dbcs_lead(b, kind) && i + 1 < raw.len() {
            let next = raw[i + 1];
            if next == b'\\' {
                if i + 2 < raw.len() && raw[i + 2] == b'\\' {
                    out.push(b);
                    out.push(b'\\');
                    i += 3;
                } else {
                    out.push(b);
                    i += 1;
                }
            } else if is_dbcs_trail(next, kind) {
                out.push(b);
                out.push(next);
                i += 2;
            } else {
                out.push(b);
                i += 1;
            }
        } else if b < 0x20 {
            out.extend_from_slice(format!("\\u{:04x}", b).as_bytes());
            i += 1;
        } else {
            out.push(b);
            i += 1;
        }
    }

    out
}

fn escape_bare_control_chars_in_json_strings(text: &str) -> Option<String> {
    let mut out: Option<String> = None;
    let mut in_string = false;
    let mut escaped = false;

    for (idx, ch) in text.char_indices() {
        if !in_string {
            if ch == '"' {
                in_string = true;
            }
            if let Some(buf) = out.as_mut() {
                buf.push(ch);
            }
            continue;
        }

        if escaped {
            escaped = false;
            if let Some(buf) = out.as_mut() {
                buf.push(ch);
            }
            continue;
        }

        if ch == '\\' {
            escaped = true;
            if let Some(buf) = out.as_mut() {
                buf.push(ch);
            }
        } else if ch == '"' {
            in_string = false;
            if let Some(buf) = out.as_mut() {
                buf.push(ch);
            }
        } else if (ch as u32) < 0x20 {
            let buf = out.get_or_insert_with(|| {
                let mut s = String::with_capacity(text.len() + 16);
                s.push_str(&text[..idx]);
                s
            });
            match ch {
                '\n' => buf.push_str("\\n"),
                '\r' => buf.push_str("\\r"),
                '\t' => buf.push_str("\\t"),
                _ => buf.push_str(&format!("\\u{:04x}", ch as u32)),
            }
        } else if let Some(buf) = out.as_mut() {
            buf.push(ch);
        }
    }

    out
}

fn decode_non_utf8_allegro_bytes(bytes: &[u8]) -> String {
    let acp = active_windows_acp();

    // 1. Strict native Windows CP_ACP (exact match for GBK/Big5/Shift-JIS/CP1252/etc. with zero
    //    silent replacement or quote-swallowing). Skip when CP_ACP is already UTF-8 (65001).
    if !matches!(acp, Some(65001)) {
        if let Some(strict_acp) = decode_ansi_acp_strict(bytes) {
            return strict_acp;
        }
    }

    // 2. Strict GB18030 (superset of GBK/CP936): cleanly decodes Chinese Allegro files even when
    //    Windows UTF-8 Beta (CP_ACP == 65001) is enabled or on non-Windows hosts.
    if let Some(strict_gb) =
        encoding_rs::GB18030.decode_without_bom_handling_and_without_replacement(bytes)
    {
        return strict_gb.into_owned();
    }

    // 3. Lossy WHATWG decoder matching the host's Windows code page (never swallows ASCII syntax
    //    characters like '"' or '}' after a stray lead byte).
    if let Some(cp) = acp {
        if let Some(enc) = whatwg_encoding_for_windows_cp(cp) {
            return enc.decode_without_bom_handling(bytes).0.into_owned();
        }
        if cp != 65001 {
            if let Some(lossy_acp) = decode_ansi_acp_lossy(bytes) {
                return lossy_acp;
            }
        }
    }

    // 4. Final lossy fallback via GB18030 (preserves surrounding Chinese text and ASCII syntax).
    encoding_rs::GB18030
        .decode_without_bom_handling(bytes)
        .0
        .into_owned()
}

/// Decodes raw bytes written by Cadence Allegro SKILL / OrCAD Capture safely across UTF-8
/// (with or without BOM), UTF-16 LE/BE with BOM, Windows `CP_ACP` (GBK / Big5 / Shift-JIS /
/// CP1252), and `GB18030` fallback without failing on non-UTF-8 byte streams.
pub fn decode_allegro_text_bytes(raw: &[u8]) -> String {
    if let Some(rest) = raw.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if let Some(rest) = raw.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    let body = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
    if let Ok(utf8) = std::str::from_utf8(body) {
        return utf8.to_string();
    }
    decode_non_utf8_allegro_bytes(body)
}

/// Reads a text file produced by Allegro SKILL / Capture using encoding-tolerant decoding.
pub fn read_allegro_text_file(path: &Path) -> std::io::Result<String> {
    let bytes = fs::read(path)?;
    Ok(decode_allegro_text_bytes(&bytes))
}

/// Encodes text for consumption by Allegro SKILL (`infile` / `load`).
/// Pure ASCII passes through unchanged; non-ASCII strings are encoded with Windows `CP_ACP`
/// so symbol names, refdes, and paths match Allegro's internal byte representation.
pub fn encode_allegro_text(text: &str) -> Vec<u8> {
    if text.is_ascii() {
        return text.as_bytes().to_vec();
    }
    encode_ansi_acp(text).unwrap_or_else(|| text.as_bytes().to_vec())
}

/// Parses JSON bytes exported by Allegro SKILL, transparently handling:
/// - Pure ASCII / UTF-8 (with or without UTF-8 BOM) with zero overhead on the fast path
/// - Windows `CP_ACP` / GBK / GB18030 / Big5 / Shift-JIS strings (e.g. Chinese board paths,
///   design names, footprint names, or silkscreen texts)
/// - SKILL byte-wise `json_escape` doubling of `0x5C` (`\`) DBCS trail bytes
/// - Bare ASCII control characters (`< 0x20`) inside JSON strings
pub fn parse_allegro_json_bytes<T: DeserializeOwned>(raw: &[u8]) -> Result<T, serde_json::Error> {
    let body = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);

    // 1. Fast path: valid UTF-8 (zero overhead for ASCII / UTF-8 exports)
    if let Ok(utf8) = std::str::from_utf8(body) {
        return match serde_json::from_str(utf8) {
            Ok(parsed) => Ok(parsed),
            Err(orig_err) => {
                if let Some(sanitized) = escape_bare_control_chars_in_json_strings(utf8) {
                    if let Ok(parsed) = serde_json::from_str(&sanitized) {
                        return Ok(parsed);
                    }
                }
                Err(orig_err)
            }
        };
    }

    // 2. Non-UTF-8 DBCS repair path (prevents SKILL's byte-wise escaping of 0x5C trail bytes
    //    from silently turning `\<n|t|r>` into control chars or breaking closing quotes).
    let preferred_dbcs = preferred_dbcs_backslash_kind();
    let mut first_err: Option<serde_json::Error> = None;

    if let Some(kind) = preferred_dbcs {
        let repaired = repair_allegro_dbcs_json_bytes(body, kind);
        let decoded = decode_non_utf8_allegro_bytes(&repaired);
        match serde_json::from_str(&decoded) {
            Ok(parsed) => return Ok(parsed),
            Err(err) => first_err = Some(err),
        }
    }

    // 3. Direct non-UTF-8 decode (covers single-byte ACP like CP1252 and already-clean DBCS JSON)
    let direct = decode_non_utf8_allegro_bytes(body);
    match serde_json::from_str(&direct) {
        Ok(parsed) => return Ok(parsed),
        Err(err) => {
            if let Some(sanitized) = escape_bare_control_chars_in_json_strings(&direct) {
                if let Ok(parsed) = serde_json::from_str(&sanitized) {
                    return Ok(parsed);
                }
            }
            if first_err.is_none() {
                first_err = Some(err);
            }
        }
    }

    // 4. Cross-locale fallback (e.g. CP1252 host opening a GBK board containing a 0x5C trail byte)
    if preferred_dbcs.is_none() {
        let repaired = repair_allegro_dbcs_json_bytes(body, DbcsBackslashTrailKind::Gbk);
        let (decoded, _) = encoding_rs::GB18030.decode_without_bom_handling(&repaired);
        if let Ok(parsed) = serde_json::from_str(&decoded) {
            return Ok(parsed);
        }
    }

    Err(first_err.expect("at least one JSON parse attempt failed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_temp_dir_keeps_pure_ascii_system_temp() {
        let primary = PathBuf::from(r"C:\Users\alice\AppData\Local\Temp");
        let (chosen, used_fallback) = choose_ascii_temp_dir(primary.clone(), Some(r"C:\Users\Public"));
        assert!(!used_fallback);
        assert_eq!(chosen, primary);
    }

    #[test]
    fn ascii_temp_dir_falls_back_to_public_for_chinese_username() {
        let primary = PathBuf::from(r"C:\Users\测试用户\AppData\Local\Temp");
        let (chosen, used_fallback) = choose_ascii_temp_dir(primary, Some(r"C:\Users\Public"));
        assert!(used_fallback);
        assert_eq!(chosen, PathBuf::from(r"C:\Users\Public\boomflow_temp"));
    }

    #[test]
    fn ascii_temp_dir_uses_custom_ascii_public_env_and_guards_non_ascii_public() {
        let primary = PathBuf::from(r"\\?\C:\Users\测试用户\AppData\Local\Temp");
        let (custom, used_custom) = choose_ascii_temp_dir(primary.clone(), Some(r"D:\Public"));
        assert!(used_custom);
        assert_eq!(custom, PathBuf::from(r"D:\Public\boomflow_temp"));

        let (defaulted, used_default) = choose_ascii_temp_dir(primary.clone(), Some(r"D:\公共"));
        assert!(used_default);
        assert_eq!(defaulted, PathBuf::from(r"C:\Users\Public\boomflow_temp"));

        let (missing, used_missing) = choose_ascii_temp_dir(primary, None);
        assert!(used_missing);
        assert_eq!(missing, PathBuf::from(r"C:\Users\Public\boomflow_temp"));
    }

    fn simulate_skill_json_escape(raw: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(raw.len());
        for &b in raw {
            match b {
                b'\\' => out.extend_from_slice(b"\\\\"),
                b'"' => out.extend_from_slice(b"\\\""),
                b'\n' => out.extend_from_slice(b"\\n"),
                b'\r' => out.extend_from_slice(b"\\r"),
                b'\t' => out.extend_from_slice(b"\\t"),
                _ => out.push(b),
            }
        }
        out
    }

    #[test]
    fn parses_utf8_and_bom_and_bare_control_chars() {
        let bom_json = b"\xEF\xBB\xBF{\"name\":\"\xE4\xB8\xBB\xE6\x9D\xBF\"}";
        let v: Value = parse_allegro_json_bytes(bom_json).expect("utf8 bom json");
        assert_eq!(v["name"], "主板");

        let ctrl_json = b"{\"text\":\"A\x0BB\x1BC\"}";
        let v2: Value = parse_allegro_json_bytes(ctrl_json).expect("bare control char json");
        assert_eq!(v2["text"], "A\u{000B}B\u{001B}C");
    }

    #[test]
    fn parses_gbk_chinese_json_exported_by_allegro_skill() {
        // Build raw GBK strings just like Allegro SKILL on Chinese Windows
        let (path_gbk, _, _) = encoding_rs::GB18030.encode(r"D:\项目\主板_V1.0\board.brd");
        let (name_gbk, _, _) = encoding_rs::GB18030.encode("主板_电源板");
        let mut raw = Vec::new();
        raw.extend_from_slice(br#"{"designPath":""#);
        raw.extend_from_slice(&simulate_skill_json_escape(&path_gbk));
        raw.extend_from_slice(br#"","designName":""#);
        raw.extend_from_slice(&simulate_skill_json_escape(&name_gbk));
        raw.extend_from_slice(br#""}"#);

        assert!(std::str::from_utf8(&raw).is_err(), "fixture must be non-UTF-8 GBK");
        let v: Value = parse_allegro_json_bytes(&raw).expect("parse GBK json");
        assert_eq!(v["designPath"], r"D:\项目\主板_V1.0\board.brd");
        assert_eq!(v["designName"], "主板_电源板");
    }

    #[test]
    fn parses_gbk_0x5c_trail_byte_doubled_by_skill_json_escape() {
        // 廫 = 0x8F 0x5C (trail byte is ASCII backslash 0x5C)
        // 项 = 0xCF 0xEE (trail byte 0xEE is >= 0x81, followed by real backslash)
        let path_orig = "D:\\项\\廫\\new.brd";
        let tail_orig = "测试廫";
        let quote_orig = "廫\"quoted\"";

        let (path_gbk, _, had_err1) = encoding_rs::GB18030.encode(path_orig);
        let (tail_gbk, _, had_err2) = encoding_rs::GB18030.encode(tail_orig);
        let (quote_gbk, _, had_err3) = encoding_rs::GB18030.encode(quote_orig);
        assert!(!had_err1 && !had_err2 && !had_err3);
        assert!(path_gbk.windows(2).any(|w| w == [0x8F, 0x5C]));

        let mut raw = Vec::new();
        raw.extend_from_slice(br#"{"path":""#);
        raw.extend_from_slice(&simulate_skill_json_escape(&path_gbk));
        raw.extend_from_slice(br#"","tail":""#);
        raw.extend_from_slice(&simulate_skill_json_escape(&tail_gbk));
        raw.extend_from_slice(br#"","quote":""#);
        raw.extend_from_slice(&simulate_skill_json_escape(&quote_gbk));
        raw.extend_from_slice(br#""}"#);

        let v: Value = parse_allegro_json_bytes(&raw).expect("parse GBK with 0x5C trail byte");
        assert_eq!(v["path"], path_orig);
        assert_eq!(v["tail"], tail_orig);
        assert_eq!(v["quote"], quote_orig);
    }

    #[test]
    fn parses_already_clean_gbk_json_and_stray_lead_byte_before_quote() {
        // Already-clean GBK JSON (0x5C trail byte NOT doubled) ending in literal backslash: "廫\\"
        let clean_gbk: Vec<u8> = b"{\"s\":\"\x8F\x5C\\\\\"}".to_vec();
        let v: Value = parse_allegro_json_bytes(&clean_gbk).expect("already-clean GBK json");
        assert_eq!(v["s"], "廫\\");

        // Stray non-UTF-8 byte (e.g. Latin-1 0xB0 degree sign) immediately before closing quote
        let stray_latin1: Vec<u8> = b"{\"deg\":\"90\xB0\",\"ok\":true}".to_vec();
        let v2: Value = parse_allegro_json_bytes(&stray_latin1).expect("stray 0xB0 before quote");
        assert_eq!(v2["ok"], true);
        assert!(v2["deg"].as_str().unwrap().starts_with("90"));
    }

    #[test]
    fn decodes_text_across_utf8_utf16le_and_gbk() {
        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode("封装路径=D:\\封装库");
        assert!(std::str::from_utf8(&gbk_bytes).is_err());
        assert_eq!(decode_allegro_text_bytes(&gbk_bytes), "封装路径=D:\\封装库");

        let mut utf16le = vec![0xFF, 0xFE];
        for u in "你好BOM".encode_utf16() {
            utf16le.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(decode_allegro_text_bytes(&utf16le), "你好BOM");
    }

    fn bridge_ok(result_str: &str) -> BridgeCommandResult {
        BridgeCommandResult {
            ok: true,
            via: "tcp-bridge".to_string(),
            status: "OK".to_string(),
            result: Some(Value::String(result_str.to_string())),
        }
    }

    #[test]
    fn parses_skill_json_with_octal_gbk_chinese_paths_and_quotes() {
        // Real SKILL %L / ASCII-encoded output for Chinese Windows GBK paths:
        // "项目" = CF EE C4 BF -> \317\356\304\277
        // "测试板" = B2 E2 CA D4 B0 E5 -> \262\342\312\324\260\345
        // Also includes escaped double quotes \" inside JSON string and trailing \\ before closing quote
        let wire = concat!(
            "\"{\\\"ok\\\":true,",
            "\\\"designPath\\\":\\\"D:/\\317\\356\\304\\277/\\262\\342\\312\\324\\260\\34501/demo.brd\\\",",
            "\\\"material\\\":\\\"FR-4 \\\\\\\"High Tg\\\\\\\"\\\",",
            "\\\"trail\\\":\\\"C:\\\\\\\\dir\\\\\\\\\\\"}\""
        );
        let v = parse_skill_json_result(&bridge_ok(wire)).expect("parse SKILL octal GBK JSON");
        assert_eq!(v["ok"], true);
        assert_eq!(v["designPath"], "D:/项目/测试板01/demo.brd");
        assert_eq!(v["material"], "FR-4 \"High Tg\"");
        assert_eq!(v["trail"], "C:\\dir\\");
    }

    #[test]
    fn parses_skill_json_from_legacy_bridge_with_mixed_octal_and_gbk_0x5c_and_fffd() {
        // 1) Legacy SKILL %L emitted \317\356 + accidental UTF-8 Ŀ (0xC4 0xBF) for GBK "项目",
        //    and \262\342\312 + accidental UTF-8 ԰ (0xD4 0xB0) + \345 for GBK "测试板"
        let mixed_utf8 = "\"{\\\"ok\\\":true,\\\"dir\\\":\\\"D:/\\317\\356Ŀ/\\262\\342\\312԰\\345\\\"}\"";
        let v1 = parse_skill_json_result(&bridge_ok(mixed_utf8))
            .expect("mixed octal + accidental 2-byte UTF-8 GBK pairs");
        assert_eq!(v1["dir"], "D:/项目/测试板");

        // 2) GBK 0x5C trail byte ("廫" = 0x8F 0x5C) doubled by SKILL JsonEscape then %L-encoded
        let gbk_5c = "\"{\\\"ok\\\":true,\\\"name\\\":\\\"\\217\\\\\\\\\\\"}\"";
        let v2 = parse_skill_json_result(&bridge_ok(gbk_5c))
            .expect("octal GBK lead + doubled 0x5C trail byte");
        assert_eq!(v2["name"], "廫");

        // 3) Unrestarted legacy Go bridge replaced raw GBK bytes with U+FFFD alongside octal escapes
        let legacy_fffd = "\"{\\\"ok\\\":true,\\\"p\\\":\\\"D:/\\262\\342\\312\u{FFFD}\u{FFFD}\\345/a.brd\\\"}\"";
        let v3 = parse_skill_json_result(&bridge_ok(legacy_fffd))
            .expect("legacy bridge U+FFFD + octal should still parse JSON");
        assert_eq!(v3["ok"], true);

        // 4) Bridge ERROR status surfaces explicit SKILL error detail instead of raw JSON failure
        let err_res = BridgeCommandResult {
            ok: true,
            via: "tcp-bridge".to_string(),
            status: "ERROR".to_string(),
            result: Some(Value::String("EVAL_FAILED:(\"upperCase\" 0 t nil)".to_string())),
        };
        let err = parse_skill_json_result(&err_res).expect_err("ERROR status must fail");
        assert!(err.contains("Allegro SKILL error"), "got: {err}");
        assert!(err.contains("EVAL_FAILED"), "got: {err}");
    }
}
