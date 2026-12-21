//! Low-level OrCAD `.DSN` binary stream reader, CFBF (OLE) container opener,
//! Sapphire II (`SYENCRYPT01`) decryption, UTF-8/GBK/Latin-1 string decoding,
//! and auto-detecting prefix/preamble framing (`OpenOrCadParser` + `universal-netlist`).

use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read},
    path::Path,
};

use encoding_rs::GBK;

pub const PREAMBLE_MAGIC: [u8; 4] = [0xFF, 0xE4, 0x5C, 0x39];
const PREAMBLE_STRIDE: usize = 9;

const ENCRYPT_MARKER: &[u8] = b"FILE_FMT_SYENCRYPT01";
const LIBRARY_CLEAR_BYTES: usize = 22;
const LIBRARY_HEADER_BYTES: usize = 50;

// =============================================================================
// String Decoding (UTF-8 -> GBK/CP936 -> Latin-1)
// =============================================================================

/// Decode OrCAD Capture strings cleanly: ASCII/UTF-8 first, then GBK (for Chinese
/// Windows OrCAD schematics), falling back to Windows-1252/Latin-1.
pub fn decode_capture_str(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if bytes.is_ascii() {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_string();
    }
    let (decoded, _, had_errors) = GBK.decode(bytes);
    if !had_errors {
        return decoded.into_owned();
    }
    bytes.iter().map(|&b| b as char).collect()
}

// =============================================================================
// Sapphire II Stream Cipher (OrCAD SYENCRYPT01)
// =============================================================================

/// Decrypt OrCAD `SYENCRYPT01` ciphertext using OrCAD's Sapphire II variant.
pub fn decrypt_sapphire_ii(ciphertext: &[u8], key: &[u8]) -> Result<Vec<u8>, String> {
    if key.is_empty() || key.len() > 255 {
        return Err("OrCAD Sapphire II password must be 1 to 255 ASCII characters".to_string());
    }
    let mut cards: [u8; 256] = core::array::from_fn(|i| i as u8);
    let mut key_pos: usize = 0;
    let mut sum: u8 = 0;

    for limit in (0..=255usize).rev() {
        let mut mask: usize = 1;
        while mask < limit {
            mask = mask * 2 + 1;
        }
        let mut attempts = 0usize;
        let mut swap: usize;
        loop {
            sum = cards[sum as usize].wrapping_add(key[key_pos]);
            key_pos += 1;
            if key_pos >= key.len() {
                key_pos = 0;
                sum = sum.wrapping_add(key.len() as u8);
            }
            swap = (sum as usize) & mask;
            attempts += 1;
            if attempts > 11 {
                swap = if limit == 0 { 0 } else { swap % limit };
            }
            if swap <= limit {
                break;
            }
        }
        cards.swap(limit, swap);
    }

    let mut rotor = cards[1];
    let mut ratchet = cards[3];
    let mut avalanche = cards[5];
    let mut last_plain = cards[7];
    let mut last_cipher = cards[sum as usize];
    let mut plaintext = Vec::with_capacity(ciphertext.len());

    for &cipher_byte in ciphertext {
        ratchet = ratchet.wrapping_add(cards[rotor as usize]);
        rotor = rotor.wrapping_add(1);
        let held = cards[last_cipher as usize];
        cards[last_cipher as usize] = cards[ratchet as usize];
        cards[ratchet as usize] = cards[last_plain as usize];
        cards[last_plain as usize] = cards[rotor as usize];
        cards[rotor as usize] = held;
        avalanche = avalanche.wrapping_add(cards[held as usize]);
        let idx1 = cards[ratchet as usize].wrapping_add(cards[rotor as usize]) as usize;
        let idx2 = cards[last_plain as usize]
            .wrapping_add(cards[last_cipher as usize])
            .wrapping_add(cards[avalanche as usize]) as usize;
        last_plain = cipher_byte ^ cards[idx1] ^ cards[cards[idx2] as usize];
        last_cipher = cipher_byte;
        plaintext.push(last_plain);
    }
    Ok(plaintext)
}

fn is_library_header(library: &[u8]) -> bool {
    if library.len() < LIBRARY_HEADER_BYTES {
        return false;
    }
    if !library.starts_with(b"OrCAD Windows Design")
        && !library.starts_with(b"OrCAD Windows Library")
    {
        return false;
    }
    let major = u16::from_le_bytes([library[32], library[33]]);
    let minor = u16::from_le_bytes([library[34], library[35]]);
    let zeros = u32::from_le_bytes([library[44], library[45], library[46], library[47]]);
    let fonts = u16::from_le_bytes([library[48], library[49]]);
    (1..=9).contains(&major) && minor <= 99 && zeros == 0 && (1..=1024).contains(&fonts)
}

fn marker_offset(path: &str) -> usize {
    if path == "Library" {
        LIBRARY_CLEAR_BYTES
    } else {
        0
    }
}

fn find_encryption_marker(path: &str, data: &[u8]) -> Result<Option<usize>, String> {
    let at = marker_offset(path);
    if data.len() < at + 9 {
        return Ok(None);
    }
    let tag = &data[at..at + 9];
    if tag != b"FILE_FMT_" && tag != b"FILE_FMT=" {
        return Ok(None);
    }
    if data.len() < at + ENCRYPT_MARKER.len() || &data[at..at + ENCRYPT_MARKER.len()] != ENCRYPT_MARKER {
        return Err(format!(
            "加密流 '{path}' 使用了非 SYENCRYPT01 加密格式，暂不支持解析。"
        ));
    }
    Ok(Some(at))
}

fn decrypt_stream(data: &[u8], at: usize, key: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(data.len().saturating_sub(ENCRYPT_MARKER.len()));
    out.extend_from_slice(&data[..at]);
    let plain = decrypt_sapphire_ii(&data[at + ENCRYPT_MARKER.len()..], key)?;
    out.extend_from_slice(&plain);
    Ok(out)
}

// =============================================================================
// CFBF (OLE Compound File) Container Reader
// =============================================================================

pub struct DsnContainer {
    /// Normalized forward-slash stream paths without leading `/` -> raw (decrypted) bytes.
    pub streams: BTreeMap<String, Vec<u8>>,
}

impl DsnContainer {
    pub fn open_file(path: &Path, password: Option<&str>) -> Result<Self, String> {
        let bytes = fs::read(path)
            .map_err(|err| format!("读取 .DSN 文件失败 ({}): {err}", path.display()))?;
        Self::open_bytes(&bytes, password)
    }

    pub fn open_bytes(bytes: &[u8], password: Option<&str>) -> Result<Self, String> {
        const CFB_MAGIC: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
        if bytes.len() < 8 || bytes[..8] != CFB_MAGIC {
            return Err(
                "该文件不是标准的 OrCAD Capture 二进制 .DSN 文件（缺少 OLE 复合文档头；纯文本 SPECCTRA .dsn 不适用）。"
                    .to_string(),
            );
        }

        let cursor = Cursor::new(bytes);
        let mut comp = cfb::CompoundFile::open(cursor)
            .map_err(|err| format!("解析 .DSN 复合文档容器失败: {err}"))?;

        let mut stream_paths = Vec::<String>::new();
        for entry in comp.walk() {
            if entry.is_stream() {
                let raw_path = entry.path().to_string_lossy().replace('\\', "/");
                let normalized = raw_path.trim_start_matches('/').to_string();
                if !normalized.is_empty() {
                    stream_paths.push(normalized);
                }
            }
        }

        let mut streams = BTreeMap::<String, Vec<u8>>::new();
        let mut encrypted_paths = Vec::<(String, usize)>::new();

        for sp in stream_paths {
            let cfb_path = format!("/{sp}");
            if let Ok(mut s) = comp.open_stream(&cfb_path) {
                let mut buf = Vec::new();
                if s.read_to_end(&mut buf).is_ok() {
                    if let Some(at) = find_encryption_marker(&sp, &buf)? {
                        encrypted_paths.push((sp.clone(), at));
                    }
                    streams.insert(sp, buf);
                }
            }
        }

        if !encrypted_paths.is_empty() {
            let Some(pwd) = password.map(str::trim).filter(|p| !p.is_empty()) else {
                return Err(
                    "DSN_PASSWORD_REQUIRED:该 .DSN 文件受密码保护 (SYENCRYPT01)，请在面板中输入密码后重试。"
                        .to_string(),
                );
            };
            let key = pwd.as_bytes();
            if key.is_empty() || key.len() > 255 || !key.iter().all(|&b| (0x20..=0x7E).contains(&b)) {
                return Err(
                    "DSN_PASSWORD_INVALID:OrCAD 密码必须为 1–255 个可见 ASCII 字符。".to_string(),
                );
            }
            // Validate password against Library header before decrypting all streams
            if let Some((_, lib_at)) = encrypted_paths.iter().find(|(p, _)| p == "Library") {
                if let Some(lib_data) = streams.get("Library") {
                    let probe_len = (*lib_at + ENCRYPT_MARKER.len() + LIBRARY_HEADER_BYTES).min(lib_data.len());
                    let dec_head = decrypt_stream(&lib_data[..probe_len], *lib_at, key)?;
                    if !is_library_header(&dec_head) {
                        return Err("DSN_PASSWORD_INVALID:密码不正确，无法解密该 .DSN 文件。".to_string());
                    }
                }
            }
            for (sp, at) in encrypted_paths {
                if let Some(enc) = streams.get(&sp).cloned() {
                    let dec = decrypt_stream(&enc, at, key)?;
                    streams.insert(sp, dec);
                }
            }
        }

        Ok(Self { streams })
    }

    pub fn get_stream(&self, path: &str) -> Option<&[u8]> {
        self.streams.get(path).map(Vec::as_slice)
    }

    pub fn get_stream_ci(&self, path: &str) -> Option<&[u8]> {
        if let Some(v) = self.streams.get(path) {
            return Some(v.as_slice());
        }
        let target = path.to_ascii_lowercase();
        self.streams
            .iter()
            .find(|(k, _)| k.to_ascii_lowercase() == target)
            .map(|(_, v)| v.as_slice())
    }
}

// =============================================================================
// Checked Little-Endian Binary Cursor
// =============================================================================

#[derive(Clone)]
pub struct BinReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn tell(&self) -> usize {
        self.pos
    }

    pub fn is_eof(&self) -> bool {
        self.pos >= self.buf.len()
    }

    pub fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    pub fn seek(&mut self, offset: usize) -> Result<(), String> {
        if offset > self.buf.len() {
            return Err(format!("seek past end: {offset} > {}", self.buf.len()));
        }
        self.pos = offset;
        Ok(())
    }

    pub fn skip(&mut self, n: usize) -> Result<(), String> {
        let next = self
            .pos
            .checked_add(n)
            .ok_or_else(|| "offset overflow".to_string())?;
        if next > self.buf.len() {
            return Err(format!("skip {n} runs past stream end at 0x{:X}", self.pos));
        }
        self.pos = next;
        Ok(())
    }

    pub fn peek_u8(&self) -> Result<u8, String> {
        self.buf
            .get(self.pos)
            .copied()
            .ok_or_else(|| format!("unexpected EOF at 0x{:X}", self.pos))
    }

    pub fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| "offset overflow".to_string())?;
        if end > self.buf.len() {
            return Err(format!("read {n} runs past stream end at 0x{:X}", self.pos));
        }
        let slice = &self.buf[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    pub fn read_u8(&mut self) -> Result<u8, String> {
        Ok(self.read_bytes(1)?[0])
    }

    pub fn read_u16(&mut self) -> Result<u16, String> {
        let b = self.read_bytes(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    pub fn read_i16(&mut self) -> Result<i16, String> {
        let b = self.read_bytes(2)?;
        Ok(i16::from_le_bytes([b[0], b[1]]))
    }

    pub fn read_u32(&mut self) -> Result<u32, String> {
        let b = self.read_bytes(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    pub fn read_i32(&mut self) -> Result<i32, String> {
        let b = self.read_bytes(4)?;
        Ok(i32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    /// Reads OrCAD `u16 length` + `length` bytes + required `0x00` NUL terminator.
    pub fn read_lzt(&mut self) -> Result<String, String> {
        let len = self.read_u16()? as usize;
        if self.remaining() < len + 1 {
            return Err(format!(
                "lzt string of {len} bytes runs past stream end at 0x{:X}",
                self.pos
            ));
        }
        let raw = self.read_bytes(len)?;
        let nul = self.read_u8()?;
        if nul != 0 {
            return Err(format!(
                "lzt string of {len} bytes missing NUL terminator (got 0x{nul:02X}) at 0x{:X}",
                self.pos.saturating_sub(1)
            ));
        }
        Ok(decode_capture_str(raw))
    }

    pub fn slice(&self) -> &'a [u8] {
        self.buf
    }
}

// =============================================================================
// Generic Structure Framing (Prefix Chains, FutureData Checkpoints, Preamble)
// =============================================================================

#[derive(Debug, Clone)]
pub struct FutureItem {
    pub abs_stop: usize,
    pub parsed: bool,
}

#[derive(Debug, Clone, Default)]
pub struct FutureDataList {
    pub items: Vec<FutureItem>,
}

impl FutureDataList {
    pub fn push(&mut self, preamble_offset: usize, size: usize) {
        let abs_stop = preamble_offset
            .saturating_add(PREAMBLE_STRIDE)
            .saturating_add(size);
        self.items.push(FutureItem {
            abs_stop,
            parsed: false,
        });
    }

    pub fn checkpoint(&mut self, pos: usize) {
        for item in &mut self.items {
            if item.abs_stop == pos && !item.parsed {
                item.parsed = true;
                return;
            }
        }
    }

    pub fn max_stop(&self, fallback: usize) -> usize {
        self.items
            .iter()
            .map(|i| i.abs_stop)
            .max()
            .unwrap_or(fallback)
    }

    pub fn read_rest_of_structure(&self, reader: &mut BinReader<'_>) -> Result<(), String> {
        if self.items.is_empty() {
            return Ok(());
        }
        let max_stop = self.max_stop(reader.tell());
        let pos = reader.tell();
        if max_stop > pos {
            reader.seek(max_stop.min(reader.len()))?;
        }
        Ok(())
    }

    pub fn skip_to_next_boundary(&mut self, reader: &mut BinReader<'_>) -> Result<bool, String> {
        let pos = reader.tell();
        let mut best_idx: Option<usize> = None;
        let mut best_stop = usize::MAX;
        for (i, item) in self.items.iter().enumerate() {
            if !item.parsed && item.abs_stop >= pos && item.abs_stop < best_stop {
                best_stop = item.abs_stop;
                best_idx = Some(i);
            }
        }
        if let Some(idx) = best_idx {
            if best_stop > pos {
                reader.seek(best_stop)?;
            }
            self.items[idx].parsed = true;
            return Ok(true);
        }
        Ok(false)
    }

    pub fn sorted_stops(&self) -> Vec<usize> {
        let mut out: Vec<usize> = self.items.iter().map(|i| i.abs_stop).collect();
        out.sort_unstable();
        out.dedup();
        out
    }
}

pub struct PrefixResult {
    pub struct_type: u8,
    pub properties: Vec<(u32, u32)>,
    pub future: FutureDataList,
}

fn read_prefixes_exact(reader: &mut BinReader<'_>, count: usize) -> Result<PrefixResult, String> {
    if count == 0 {
        return Err("prefix count must be > 0".to_string());
    }
    let mut first_type: Option<u8> = None;
    let mut properties = Vec::new();
    let mut future = FutureDataList::default();

    for i in 0..count {
        let prefix_offset = reader.tell();
        if i == count - 1 {
            // Short prefix: u8 type + i16 pair_count + pair_count*(u32, u32)
            let type_id = reader.read_u8()?;
            if let Some(ft) = first_type {
                if type_id != ft {
                    return Err(format!("short prefix mismatch: {type_id} != {ft}"));
                }
            } else {
                first_type = Some(type_id);
            }
            let size = reader.read_i16()?;
            if size < -1 || size > 4096 {
                return Err(format!("implausible short prefix property count: {size}"));
            }
            if size > 0 {
                properties.reserve(size as usize);
                for _ in 0..size {
                    let k = reader.read_u32()?;
                    let v = reader.read_u32()?;
                    properties.push((k, v));
                }
            }
        } else {
            // Long prefix: u8 type + u32 byte_offset + 4 reserved bytes
            let type_id = reader.read_u8()?;
            let byte_offset = reader.read_u32()? as usize;
            let _reserved = reader.read_u32()?;
            if let Some(ft) = first_type {
                if type_id != ft {
                    return Err(format!("long prefix mismatch: {type_id} != {ft}"));
                }
            } else {
                first_type = Some(type_id);
            }
            let stop = prefix_offset
                .checked_add(PREAMBLE_STRIDE)
                .and_then(|v| v.checked_add(byte_offset))
                .ok_or_else(|| "prefix stop overflow".to_string())?;
            if stop > reader.len() {
                return Err(format!("prefix stop {stop} exceeds stream len {}", reader.len()));
            }
            future.push(prefix_offset, byte_offset);
        }
    }

    // Validate that all long prefix stops are at or past the short prefix end
    let body_start = reader.tell();
    for item in &future.items {
        if item.abs_stop < body_start {
            return Err(format!(
                "prefix stop {} precedes body start {body_start}",
                item.abs_stop
            ));
        }
    }

    Ok(PrefixResult {
        struct_type: first_type.unwrap_or(0),
        properties,
        future,
    })
}

/// Auto-detect prefix chain length (trying 10 down to 1, preferring chains followed by `PREAMBLE_MAGIC`).
pub fn auto_read_prefixes(
    reader: &mut BinReader<'_>,
    expected_type: Option<u8>,
) -> Result<PrefixResult, String> {
    let start = reader.tell();

    // Pass 1: prefer prefix chains immediately followed by the 4-byte preamble magic
    for count in (1..=10).rev() {
        let _ = reader.seek(start);
        if let Ok(res) = read_prefixes_exact(reader, count) {
            if let Some(exp) = expected_type {
                if res.struct_type != exp {
                    continue;
                }
            }
            let at = reader.tell();
            if at + 4 <= reader.len() && reader.slice()[at..at + 4] == PREAMBLE_MAGIC {
                return Ok(res);
            }
        }
    }

    // Pass 2: fallback without requiring preamble magic (for structures with omitted preamble)
    for count in (1..=10).rev() {
        let _ = reader.seek(start);
        if let Ok(res) = read_prefixes_exact(reader, count) {
            if let Some(exp) = expected_type {
                if res.struct_type != exp {
                    continue;
                }
            }
            return Ok(res);
        }
    }

    let _ = reader.seek(start);
    Err(format!(
        "无法解析结构前缀链 (offset=0x{start:X}, expected={expected_type:?})"
    ))
}

/// Read optional preamble (`FF E4 5C 39` + `u32 len` + `len` bytes).
pub fn read_preamble(reader: &mut BinReader<'_>) {
    let start = reader.tell();
    if reader.remaining() >= 8 && reader.slice()[start..start + 4] == PREAMBLE_MAGIC {
        let _ = reader.skip(4);
        if let Ok(len) = reader.read_u32() {
            if reader.skip(len as usize).is_ok() {
                return;
            }
        }
        let _ = reader.seek(start);
    }
}

pub fn skip_structure(reader: &mut BinReader<'_>) -> Result<(), String> {
    let res = auto_read_prefixes(reader, None)?;
    res.future.read_rest_of_structure(reader)
}
