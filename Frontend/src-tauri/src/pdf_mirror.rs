//! Pure-Rust vector PDF horizontal page mirroring engine for Cadence Allegro `pdf_out` exports.
//!
//! Works deterministically across all Allegro SPB versions (16.6 .. 25.1) without mutating
//! database artwork film flags:
//! - Traverses the PDF `/Pages` tree in exact page order.
//! - Mirrors ONLY the requested 0-based page indices horizontally around each page's
//!   `/MediaBox` center (`x' = (x0 + x1) - x`, PDF CTM `-1 0 0 1 <x0+x1> 0 cm`).
//! - Preserves Allegro's `/OC /HeaderFooterOC BDC ... EMC` banner right-reading while flipping
//!   the PCB geometry and bottom-side RefDes text (making mirrored bottom text right-reading!).
//! - Appends a standards-compliant ISO 32000-1 incremental update so fonts, OCG layers,
//!   outlines/bookmarks, and untouched pages remain byte-for-byte intact.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs,
    io::{Read, Write},
    path::Path,
};

use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use regex::Regex;

/// Horizontally mirror the selected 0-based `page_indices` of a PDF file on disk.
/// Returns the number of pages mirrored.
pub fn mirror_pdf_file_pages(pdf_path: &Path, page_indices: &[usize]) -> Result<usize, String> {
    if page_indices.is_empty() {
        return Ok(0);
    }
    let data = fs::read(pdf_path).map_err(|e| format!("read PDF failed: {e}"))?;
    let (updated, count) = mirror_pdf_bytes_pages(&data, page_indices)?;
    if count > 0 {
        let tmp = pdf_path.with_extension("pdf.mirror.tmp");
        fs::write(&tmp, &updated).map_err(|e| format!("write temp mirrored PDF failed: {e}"))?;
        if let Err(err) = fs::rename(&tmp, pdf_path) {
            let _ = fs::remove_file(&tmp);
            fs::write(pdf_path, &updated)
                .map_err(|e| format!("write mirrored PDF failed ({err}): {e}"))?;
        }
    }
    Ok(count)
}

/// Core byte-level horizontal page mirror (testable without filesystem side effects).
pub fn mirror_pdf_bytes_pages(data: &[u8], page_indices: &[usize]) -> Result<(Vec<u8>, usize), String> {
    if page_indices.is_empty() {
        return Ok((data.to_vec(), 0));
    }
    if !data.starts_with(b"%PDF-") {
        return Err("Not a valid PDF file (missing %PDF- header)".to_string());
    }

    let orig_startxref = find_last_startxref(data)
        .ok_or_else(|| "Unable to locate startxref in PDF".to_string())?;
    let trailer = parse_last_trailer(data, orig_startxref)
        .ok_or_else(|| "Unable to locate PDF trailer dictionary".to_string())?;

    let mut obj_offsets = parse_xref_chain(data, orig_startxref);
    if obj_offsets.is_empty() {
        obj_offsets = scan_object_offsets_fallback(data);
    }
    if obj_offsets.is_empty() {
        return Err("Unable to index PDF objects".to_string());
    }

    let root_id = trailer
        .root_id
        .ok_or_else(|| "PDF trailer missing /Root reference".to_string())?;
    let root_slice = get_object_slice(data, &obj_offsets, root_id)
        .ok_or_else(|| format!("PDF /Root object {root_id} not found"))?;
    let pages_root_id = extract_indirect_ref(root_slice, "/Pages")
        .ok_or_else(|| "PDF /Catalog missing /Pages reference".to_string())?;

    let mut page_ids = Vec::new();
    let mut visited = BTreeSet::new();
    collect_page_ids(
        data,
        &obj_offsets,
        pages_root_id,
        &mut visited,
        &mut page_ids,
    );
    if page_ids.is_empty() {
        return Err("PDF contains no /Page objects".to_string());
    }

    let target_set: BTreeSet<usize> = page_indices
        .iter()
        .copied()
        .filter(|&idx| idx < page_ids.len())
        .collect();
    if target_set.is_empty() {
        return Ok((data.to_vec(), 0));
    }

    let mut replacements: BTreeMap<u32, Vec<u8>> = BTreeMap::new();
    let mut mirrored_pages = 0usize;

    for page_idx in target_set {
        let page_id = page_ids[page_idx];
        let media_box = resolve_media_box(data, &obj_offsets, page_id)
            .ok_or_else(|| format!("Page {} (obj {page_id}) missing /MediaBox", page_idx + 1))?;
        let tx = media_box[0] + media_box[2];

        let page_slice = get_object_slice(data, &obj_offsets, page_id)
            .ok_or_else(|| format!("Page object {page_id} not found"))?;
        let content_ids = extract_contents_refs(page_slice);
        if content_ids.is_empty() {
            continue;
        }

        // Handle single stream (99.9% of PDFs incl. Allegro pdf_out) and multi-stream arrays cleanly:
        // for a single stream, wrap content directly while keeping leading HeaderFooterOC unmirrored;
        // for multi-stream arrays, wrap the first stream's start with `q -1 0 0 1 tx 0 cm` and
        // close with `Q` at the end of the last stream.
        if content_ids.len() == 1 {
            let cid = content_ids[0];
            let raw_stream = read_stream_bytes(data, &obj_offsets, cid)?;
            let transformed = wrap_stream_horizontal_mirror(&raw_stream, tx);
            let compressed = zlib_compress(&transformed)?;
            replacements.insert(cid, compressed);
        } else {
            let first_id = content_ids[0];
            let last_id = *content_ids.last().unwrap();
            let first_raw = read_stream_bytes(data, &obj_offsets, first_id)?;
            let first_new = open_horizontal_mirror_preserving_header(&first_raw, tx);
            replacements.insert(first_id, zlib_compress(&first_new)?);

            let last_raw = read_stream_bytes(data, &obj_offsets, last_id)?;
            let mut last_new = last_raw;
            last_new.extend_from_slice(b"\nQ\n");
            replacements.insert(last_id, zlib_compress(&last_new)?);
        }

        mirrored_pages += 1;
    }

    if replacements.is_empty() {
        return Ok((data.to_vec(), 0));
    }

    let updated = append_incremental_update(data, orig_startxref, &trailer, &replacements);
    Ok((updated, mirrored_pages))
}

#[derive(Debug, Clone)]
struct TrailerInfo {
    size: u32,
    root_id: Option<u32>,
    info_ref: Option<String>,
    id_array: Option<String>,
}

fn find_last_startxref(data: &[u8]) -> Option<usize> {
    let tail_start = data.len().saturating_sub(4096);
    let tail = String::from_utf8_lossy(&data[tail_start..]);
    let idx = tail.rfind("startxref")?;
    let rest = &tail[idx + "startxref".len()..];
    for tok in rest.split_whitespace() {
        if let Ok(offset) = tok.parse::<usize>() {
            return Some(offset);
        }
    }
    None
}

fn parse_last_trailer(data: &[u8], startxref: usize) -> Option<TrailerInfo> {
    let search_start = startxref.min(data.len());
    let slice = if search_start < data.len() {
        &data[search_start..]
    } else {
        let s = data.len().saturating_sub(8192);
        &data[s..]
    };
    let text = String::from_utf8_lossy(slice);
    let trailer_pos = text.rfind("trailer")?;
    let dict_region = &text[trailer_pos..];
    let open = dict_region.find("<<")?;
    let close = find_matching_dict_end(&dict_region[open..])?;
    let dict = &dict_region[open..open + close];

    let size_re = Regex::new(r"/Size\s+(\d+)").ok()?;
    let size = size_re
        .captures(dict)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u32>().ok())
        .unwrap_or(0);

    let root_re = Regex::new(r"/Root\s+(\d+)\s+0\s+R").ok()?;
    let root_id = root_re
        .captures(dict)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u32>().ok());

    let info_re = Regex::new(r"/Info\s+(\d+\s+\d+\s+R)").ok()?;
    let info_ref = info_re
        .captures(dict)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());

    let id_re = Regex::new(r"/ID\s*(\[[^\]]*\])").ok()?;
    let id_array = id_re
        .captures(dict)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());

    Some(TrailerInfo {
        size,
        root_id,
        info_ref,
        id_array,
    })
}

fn find_matching_dict_end(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut depth = 0i32;
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'<' && bytes[i + 1] == b'<' {
            depth += 1;
            i += 2;
            continue;
        }
        if bytes[i] == b'>' && bytes[i + 1] == b'>' {
            depth -= 1;
            i += 2;
            if depth == 0 {
                return Some(i);
            }
            continue;
        }
        i += 1;
    }
    None
}

fn parse_xref_chain(data: &[u8], startxref: usize) -> HashMap<u32, usize> {
    let mut offsets = HashMap::new();
    let mut visited_xrefs = BTreeSet::new();
    let mut cur_xref = Some(startxref);

    while let Some(pos) = cur_xref {
        if pos >= data.len() || !visited_xrefs.insert(pos) {
            break;
        }
        let region = String::from_utf8_lossy(&data[pos..]);
        let trimmed = region.trim_start();
        if !trimmed.starts_with("xref") {
            break;
        }
        let mut lines = trimmed.lines();
        let _ = lines.next(); // "xref"
        let mut cur_obj: u32 = 0;
        let mut remaining: u32 = 0;

        for line in lines {
            let t = line.trim();
            if t.starts_with("trailer") {
                break;
            }
            if t.is_empty() {
                continue;
            }
            if remaining == 0 {
                let mut parts = t.split_whitespace();
                if let (Some(start_s), Some(cnt_s)) = (parts.next(), parts.next()) {
                    if let (Ok(start), Ok(cnt)) = (start_s.parse::<u32>(), cnt_s.parse::<u32>()) {
                        cur_obj = start;
                        remaining = cnt;
                    }
                }
            } else {
                let mut parts = t.split_whitespace();
                if let (Some(off_s), Some(_gen_s), Some(flag)) =
                    (parts.next(), parts.next(), parts.next())
                {
                    if flag == "n" {
                        if let Ok(off) = off_s.parse::<usize>() {
                            // Latest xref wins, so only insert if not already seen from a newer xref
                            offsets.entry(cur_obj).or_insert(off);
                        }
                    }
                }
                cur_obj = cur_obj.saturating_add(1);
                remaining -= 1;
            }
        }

        // Follow /Prev chain if present in this section's trailer
        cur_xref = region
            .find("trailer")
            .and_then(|tp| {
                let tail = &region[tp..];
                let end = tail.find("startxref").unwrap_or(tail.len().min(2048));
                let prev_re = Regex::new(r"/Prev\s+(\d+)").ok()?;
                prev_re
                    .captures(&tail[..end])
                    .and_then(|c| c.get(1))
                    .and_then(|m| m.as_str().parse::<usize>().ok())
            });
    }

    offsets
}

fn scan_object_offsets_fallback(data: &[u8]) -> HashMap<u32, usize> {
    let mut offsets = HashMap::new();
    let text = String::from_utf8_lossy(data);
    let Ok(re) = Regex::new(r"(?m)^(\d+)\s+0\s+obj\b") else {
        return offsets;
    };
    for cap in re.captures_iter(&text) {
        if let (Some(full), Some(num)) = (cap.get(0), cap.get(1)) {
            if let Ok(id) = num.as_str().parse::<u32>() {
                offsets.insert(id, full.start());
            }
        }
    }
    offsets
}

fn get_object_slice<'a>(
    data: &'a [u8],
    offsets: &HashMap<u32, usize>,
    obj_id: u32,
) -> Option<&'a [u8]> {
    let start = *offsets.get(&obj_id)?;
    if start >= data.len() {
        return None;
    }
    let rest = &data[start..];
    let end = find_bytes(rest, b"endobj").map(|i| i + b"endobj".len())?;
    Some(&rest[..end])
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn extract_indirect_ref(obj_bytes: &[u8], key: &str) -> Option<u32> {
    let text = String::from_utf8_lossy(obj_bytes);
    let pat = format!(r"{}\s+(\d+)\s+0\s+R", regex::escape(key));
    let re = Regex::new(&pat).ok()?;
    re.captures(&text)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u32>().ok())
}

fn collect_page_ids(
    data: &[u8],
    offsets: &HashMap<u32, usize>,
    node_id: u32,
    visited: &mut BTreeSet<u32>,
    out: &mut Vec<u32>,
) {
    if !visited.insert(node_id) {
        return;
    }
    let Some(slice) = get_object_slice(data, offsets, node_id) else {
        return;
    };
    let text = String::from_utf8_lossy(slice);
    let is_pages = Regex::new(r"/Type\s*/Pages\b")
        .map(|re| re.is_match(&text))
        .unwrap_or(false);
    if is_pages {
        if let Ok(kids_re) = Regex::new(r"/Kids\s*\[([^\]]*)\]") {
            if let Some(cap) = kids_re.captures(&text) {
                if let Some(inner) = cap.get(1) {
                    if let Ok(ref_re) = Regex::new(r"(\d+)\s+0\s+R") {
                        for rcap in ref_re.captures_iter(inner.as_str()) {
                            if let Some(m) = rcap.get(1) {
                                if let Ok(kid_id) = m.as_str().parse::<u32>() {
                                    collect_page_ids(data, offsets, kid_id, visited, out);
                                }
                            }
                        }
                    }
                }
            }
        }
    } else if Regex::new(r"/Type\s*/Page\b")
        .map(|re| re.is_match(&text))
        .unwrap_or(false)
    {
        out.push(node_id);
    }
}

fn resolve_media_box(
    data: &[u8],
    offsets: &HashMap<u32, usize>,
    page_id: u32,
) -> Option<[f64; 4]> {
    let mut cur = Some(page_id);
    let mut guard = 0usize;
    let mb_re = Regex::new(
        r"/MediaBox\s*\[\s*([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s+([+-]?\d+(?:\.\d+)?)\s*\]",
    )
    .ok()?;
    while let Some(id) = cur {
        if guard > 16 {
            break;
        }
        guard += 1;
        let slice = get_object_slice(data, offsets, id)?;
        let text = String::from_utf8_lossy(slice);
        if let Some(cap) = mb_re.captures(&text) {
            let x0 = cap.get(1)?.as_str().parse::<f64>().ok()?;
            let y0 = cap.get(2)?.as_str().parse::<f64>().ok()?;
            let x1 = cap.get(3)?.as_str().parse::<f64>().ok()?;
            let y1 = cap.get(4)?.as_str().parse::<f64>().ok()?;
            return Some([x0, y0, x1, y1]);
        }
        cur = extract_indirect_ref(slice, "/Parent");
    }
    None
}

fn extract_contents_refs(page_slice: &[u8]) -> Vec<u32> {
    let text = String::from_utf8_lossy(page_slice);
    if let Ok(arr_re) = Regex::new(r"/Contents\s*\[([^\]]*)\]") {
        if let Some(cap) = arr_re.captures(&text) {
            if let Some(inner) = cap.get(1) {
                if let Ok(ref_re) = Regex::new(r"(\d+)\s+0\s+R") {
                    return ref_re
                        .captures_iter(inner.as_str())
                        .filter_map(|c| c.get(1)?.as_str().parse::<u32>().ok())
                        .collect();
                }
            }
        }
    }
    if let Some(single) = extract_indirect_ref(page_slice, "/Contents") {
        return vec![single];
    }
    Vec::new()
}

fn read_stream_bytes(
    data: &[u8],
    offsets: &HashMap<u32, usize>,
    obj_id: u32,
) -> Result<Vec<u8>, String> {
    let start = *offsets
        .get(&obj_id)
        .ok_or_else(|| format!("Content stream object {obj_id} not found"))?;
    let rest = &data[start..];
    let stream_kw = find_bytes(rest, b"stream")
        .ok_or_else(|| format!("Object {obj_id} missing stream keyword"))?;
    let dict_bytes = &rest[..stream_kw];
    let dict_text = String::from_utf8_lossy(dict_bytes);

    let mut content_start = stream_kw + b"stream".len();
    if rest.get(content_start) == Some(&b'\r') && rest.get(content_start + 1) == Some(&b'\n') {
        content_start += 2;
    } else if rest.get(content_start) == Some(&b'\n') {
        content_start += 1;
    }

    let length_opt = Regex::new(r"/Length\s+(\d+)(?:\s|$|/|>)")
        .ok()
        .and_then(|re| {
            re.captures(&dict_text)
                .and_then(|c| c.get(1))
                .and_then(|m| m.as_str().parse::<usize>().ok())
        });

    let raw_slice = if let Some(len) = length_opt {
        if content_start + len <= rest.len() {
            &rest[content_start..content_start + len]
        } else {
            return Err(format!("Object {obj_id} /Length exceeds PDF bounds"));
        }
    } else {
        let end_rel = find_bytes(&rest[content_start..], b"endstream")
            .ok_or_else(|| format!("Object {obj_id} missing endstream"))?;
        let mut slice = &rest[content_start..content_start + end_rel];
        while slice.ends_with(b"\n") || slice.ends_with(b"\r") {
            slice = &slice[..slice.len() - 1];
        }
        slice
    };

    if dict_text.contains("/FlateDecode") {
        let mut decoder = ZlibDecoder::new(raw_slice);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|e| format!("FlateDecode inflate failed for obj {obj_id}: {e}"))?;
        Ok(out)
    } else {
        Ok(raw_slice.to_vec())
    }
}

fn zlib_compress(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(raw)
        .map_err(|e| format!("FlateDecode write failed: {e}"))?;
    encoder
        .finish()
        .map_err(|e| format!("FlateDecode finish failed: {e}"))
}

/// Find the end offset of a leading `/OC /HeaderFooterOC BDC ... EMC` block if present.
fn find_header_footer_block_end(stream: &[u8]) -> Option<usize> {
    let text = String::from_utf8_lossy(stream);
    let trimmed_start = text.len() - text.trim_start().len();
    let head = &text[trimmed_start..];
    if !head.starts_with("/OC /HeaderFooterOC BDC") && !head.starts_with("/OC/HeaderFooterOC BDC") {
        return None;
    }
    let after_open = trimmed_start + head.find("BDC")? + 3;
    let mut depth = 1i32;
    let mut pos = after_open;
    let bytes = text.as_bytes();
    while pos < bytes.len() {
        // Scan token-by-token on whitespace boundaries to track nested BMC/BDC..EMC cleanly
        while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        let tok_start = pos;
        while pos < bytes.len() && !bytes[pos].is_ascii_whitespace() {
            pos += 1;
        }
        let tok = &text[tok_start..pos];
        if tok == "BDC" || tok == "BMC" {
            depth += 1;
        } else if tok == "EMC" {
            depth -= 1;
            if depth == 0 {
                return Some(pos);
            }
        }
    }
    None
}

fn open_horizontal_mirror_preserving_header(stream: &[u8], tx: f64) -> Vec<u8> {
    let cm_cmd = format!("q\n-1 0 0 1 {tx:.6} 0 cm\n");
    let mut out = Vec::with_capacity(stream.len() + cm_cmd.len() + 16);
    if let Some(hdr_end) = find_header_footer_block_end(stream) {
        out.extend_from_slice(&stream[..hdr_end]);
        out.push(b'\n');
        out.extend_from_slice(cm_cmd.as_bytes());
        out.extend_from_slice(&stream[hdr_end..]);
    } else {
        out.extend_from_slice(cm_cmd.as_bytes());
        out.extend_from_slice(stream);
    }
    out
}

fn wrap_stream_horizontal_mirror(stream: &[u8], tx: f64) -> Vec<u8> {
    let mut out = open_horizontal_mirror_preserving_header(stream, tx);
    out.extend_from_slice(b"\nQ\n");
    out
}

fn append_incremental_update(
    orig: &[u8],
    orig_startxref: usize,
    trailer: &TrailerInfo,
    replacements: &BTreeMap<u32, Vec<u8>>,
) -> Vec<u8> {
    let mut out = orig.to_vec();
    if !out.ends_with(b"\n") {
        out.push(b'\n');
    }

    let mut new_offsets: Vec<(u32, usize)> = Vec::with_capacity(replacements.len());
    let mut max_obj_id = trailer.size.saturating_sub(1);

    for (&obj_id, compressed) in replacements {
        if obj_id > max_obj_id {
            max_obj_id = obj_id;
        }
        let off = out.len();
        new_offsets.push((obj_id, off));
        let header = format!(
            "{obj_id} 0 obj\n<</Filter/FlateDecode/Length {}>>\nstream\n",
            compressed.len()
        );
        out.extend_from_slice(header.as_bytes());
        out.extend_from_slice(compressed);
        out.extend_from_slice(b"\nendstream\nendobj\n");
    }

    let new_xref_offset = out.len();
    out.extend_from_slice(b"xref\n");
    for (obj_id, off) in &new_offsets {
        let sub = format!("{obj_id} 1\n{off:010} 00000 n \n");
        out.extend_from_slice(sub.as_bytes());
    }

    let final_size = trailer.size.max(max_obj_id + 1);
    let root_id = trailer.root_id.unwrap_or(1);
    let mut trailer_dict = format!("<</Size {final_size}/Root {root_id} 0 R");
    if let Some(info) = &trailer.info_ref {
        trailer_dict.push_str(&format!("/Info {info}"));
    }
    if let Some(id_arr) = &trailer.id_array {
        trailer_dict.push_str(&format!("/ID{id_arr}"));
    }
    trailer_dict.push_str(&format!("/Prev {orig_startxref}>>"));

    let footer = format!("trailer\n{trailer_dict}\nstartxref\n{new_xref_offset}\n%%EOF\n");
    out.extend_from_slice(footer.as_bytes());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_synthetic_2page_pdf() -> Vec<u8> {
        let s1 = zlib_compress(b"/OC /HeaderFooterOC BDC\nq\n(TOP) Tj\nQ\nEMC\n10 20 m 30 40 l S\n")
            .unwrap();
        let s2 = zlib_compress(b"/OC /HeaderFooterOC BDC\nq\n(BOT) Tj\nQ\nEMC\n50 60 m 70 80 l S\n")
            .unwrap();

        let mut buf = Vec::new();
        buf.extend_from_slice(b"%PDF-1.4\n");
        let mut offs = Vec::new();

        let mut push_obj = |b: &mut Vec<u8>, body: &[u8]| {
            offs.push(b.len());
            b.extend_from_slice(body);
        };

        push_obj(&mut buf, b"1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n");
        push_obj(&mut buf, b"2 0 obj\n<</Type/Pages/Count 2/Kids[ 3 0 R 5 0 R]>>\nendobj\n");
        push_obj(
            &mut buf,
            b"3 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[ 0 0 200 100]/Contents 4 0 R>>\nendobj\n",
        );

        let mut obj4 = format!("4 0 obj\n<</Filter/FlateDecode/Length {}>>\nstream\n", s1.len())
            .into_bytes();
        obj4.extend_from_slice(&s1);
        obj4.extend_from_slice(b"\nendstream\nendobj\n");
        push_obj(&mut buf, &obj4);

        push_obj(
            &mut buf,
            b"5 0 obj\n<</Type/Page/Parent 2 0 R/MediaBox[ -20 -10 180 90]/Contents 6 0 R>>\nendobj\n",
        );

        let mut obj6 = format!("6 0 obj\n<</Filter/FlateDecode/Length {}>>\nstream\n", s2.len())
            .into_bytes();
        obj6.extend_from_slice(&s2);
        obj6.extend_from_slice(b"\nendstream\nendobj\n");
        push_obj(&mut buf, &obj6);

        let xref_pos = buf.len();
        buf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", offs.len() + 1).as_bytes());
        for off in offs {
            buf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        buf.extend_from_slice(
            format!(
                "trailer\n<</Size {}/Root 1 0 R>>\nstartxref\n{xref_pos}\n%%EOF\n",
                7
            )
            .as_bytes(),
        );
        buf
    }

    #[test]
    fn test_mirror_only_bottom_page_preserves_header_and_top_page() {
        let orig = build_synthetic_2page_pdf();
        // Mirror only page index 1 (second page, MediaBox [-20, -10, 180, 90] => tx = 160.0)
        let (mirrored, count) = mirror_pdf_bytes_pages(&orig, &[1]).expect("mirror failed");
        assert_eq!(count, 1);

        // Parse updated xref chain and verify page 0 (obj 4) untouched while page 1 (obj 6) mirrored
        let sx = find_last_startxref(&mirrored).unwrap();
        let offsets = parse_xref_chain(&mirrored, sx);
        assert_eq!(offsets.len(), 6);

        let p0_stream = String::from_utf8(read_stream_bytes(&mirrored, &offsets, 4).unwrap()).unwrap();
        assert!(!p0_stream.contains("-1 0 0 1"));
        assert!(p0_stream.contains("10 20 m 30 40 l S"));

        let p1_stream = String::from_utf8(read_stream_bytes(&mirrored, &offsets, 6).unwrap()).unwrap();
        // HeaderFooterOC stays BEFORE the mirror transform so banner remains right-reading
        let hdr_pos = p1_stream.find("(BOT) Tj").unwrap();
        let cm_pos = p1_stream.find("-1 0 0 1 160.000000 0 cm").unwrap();
        let draw_pos = p1_stream.find("50 60 m 70 80 l S").unwrap();
        assert!(hdr_pos < cm_pos, "HeaderFooterOC must stay before mirror transform");
        assert!(cm_pos < draw_pos, "Board graphics must come after mirror transform");
        assert!(p1_stream.trim_end().ends_with('Q'));
    }

    #[test]
    fn test_optional_real_allegro_pdf_out_mirror() {
        let Ok(path_str) = std::env::var("BOOMFLOW_TEST_REAL_PDF") else {
            return;
        };
        let src = Path::new(&path_str);
        assert!(src.is_file(), "Missing real Allegro PDF at {path_str}");
        let orig = fs::read(src).unwrap();
        let (mirrored, cnt) = mirror_pdf_bytes_pages(&orig, &[1]).expect("mirror real Allegro PDF");
        assert_eq!(cnt, 1);

        let sx = find_last_startxref(&mirrored).unwrap();
        let offsets = parse_xref_chain(&mirrored, sx);
        let trailer = parse_last_trailer(&mirrored, sx).unwrap();
        let root = trailer.root_id.unwrap();
        let pages_id = extract_indirect_ref(get_object_slice(&mirrored, &offsets, root).unwrap(), "/Pages").unwrap();
        let mut page_ids = Vec::new();
        let mut visited = BTreeSet::new();
        collect_page_ids(&mirrored, &offsets, pages_id, &mut visited, &mut page_ids);
        assert_eq!(page_ids.len(), 2);

        let p0_cid = extract_contents_refs(get_object_slice(&mirrored, &offsets, page_ids[0]).unwrap())[0];
        let p1_cid = extract_contents_refs(get_object_slice(&mirrored, &offsets, page_ids[1]).unwrap())[0];
        let p0_txt = String::from_utf8_lossy(&read_stream_bytes(&mirrored, &offsets, p0_cid).unwrap()).into_owned();
        let p1_txt = String::from_utf8_lossy(&read_stream_bytes(&mirrored, &offsets, p1_cid).unwrap()).into_owned();

        assert!(!p0_txt.contains("-1 0 0 1 "), "Page 0 (SS_TOP) must remain unmirrored");
        assert!(p1_txt.contains("-1 0 0 1 254.670236 0 cm"), "Page 1 (SS_BOT) must contain exact MediaBox mirror matrix");
        let hdr_pos = p1_txt.find("/HeaderFooterOC BDC").unwrap();
        let emc_pos = p1_txt[hdr_pos..].find("EMC").unwrap() + hdr_pos;
        let cm_pos = p1_txt.find("-1 0 0 1 254.670236 0 cm").unwrap();
        assert!(emc_pos < cm_pos, "Allegro HeaderFooterOC must remain unmirrored before CTM");
        assert!(p1_txt.trim_end().ends_with('Q'));

        if let Ok(out_str) = std::env::var("BOOMFLOW_TEST_REAL_PDF_OUT") {
            fs::write(out_str, &mirrored).unwrap();
        }
    }
}
