//! Pure-Rust OrCAD Capture `.OLB` binary library inspector.
//!
//! Shares the CFBF container & binary framing rules with `sch_diff` so BoomFlow
//! can inspect, validate, and audit `.OLB` libraries in ~1–5 ms without spawning
//! `tclsh.exe` or loading `orDb_Dll_Tcl*.dll` (and without ASCII-path restrictions).

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{Cursor, Read},
    path::Path,
};

use super::reader::{
    auto_read_prefixes, decode_capture_str, read_preamble, skip_structure, BinReader,
};

const TYPE_PACKAGE: u8 = 31;
const TYPE_DEVICE: u8 = 32;
const LOGFONT_SIZE: usize = 60;
const PAGE_SETTINGS_SIZE: usize = 156;
const ENCRYPT_PREFIX_A: &[u8] = b"FILE_FMT_";
const ENCRYPT_PREFIX_B: &[u8] = b"FILE_FMT=";

#[derive(Debug, Clone)]
pub struct OlbDeviceInfo {
    /// Device unit designator (`DboDevice::GetDesignator`), e.g. `"A"`, `"B"`, `"-1"`,
    /// or `""` for single-section parts (or broken legacy multi-part packages).
    pub designator: String,
    #[allow(dead_code)]
    pub cell_name: String,
    #[allow(dead_code)]
    pub pin_count: usize,
}

#[derive(Debug, Clone)]
pub struct OlbPackageInfo {
    pub name: String,
    #[allow(dead_code)]
    pub ref_prefix: String,
    #[allow(dead_code)]
    pub footprint: String,
    pub devices: Vec<OlbDeviceInfo>,
}

impl OlbPackageInfo {
    /// Mirrors Capture's `DboPackage::NewDevicesIter` + `GetDesignator` check:
    /// a multi-part package is broken if it has >1 devices and any device has a blank designator.
    pub fn has_broken_multipart_designators(&self) -> bool {
        self.devices.len() > 1
            && self
                .devices
                .iter()
                .any(|dev| dev.designator.trim().is_empty())
    }
}

#[derive(Debug, Clone)]
pub struct OlbLibrarySummary {
    pub version_major: u16,
    #[allow(dead_code)]
    pub version_minor: u16,
    pub package_names: Vec<String>,
    #[allow(dead_code)]
    pub aliases: Vec<(String, String)>,
    /// Normalized CFB paths (e.g. `Packages/STM32F103C8T6`) excluding `_pDboPackage_Copy_`.
    pub package_stream_paths: Vec<String>,
}

/// OrCAD escapes `/` as U+0002 and `:` as U+0003 in CFBF stream entry names.
fn unescape_cfb_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        match ch {
            '\u{0002}' => out.push('/'),
            '\u{0003}' => out.push(':'),
            other => out.push(other),
        }
    }
    out
}

fn open_cfb(path: &Path) -> Result<cfb::CompoundFile<Cursor<Vec<u8>>>, String> {
    const CFB_MAGIC: [u8; 8] = [0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1];
    let bytes =
        fs::read(path).map_err(|e| format!("failed to read .olb '{}': {e}", path.display()))?;
    if bytes.len() < 8 || bytes[..8] != CFB_MAGIC {
        return Err(format!(
            "file '{}' is not a valid CFBF OrCAD .olb container",
            path.display()
        ));
    }
    cfb::CompoundFile::open(Cursor::new(bytes))
        .map_err(|e| format!("failed to open CFBF container '{}': {e}", path.display()))
}

fn read_cfb_stream(
    comp: &mut cfb::CompoundFile<Cursor<Vec<u8>>>,
    stream_path: &str,
) -> Result<Vec<u8>, String> {
    let cfb_path = if stream_path.starts_with('/') {
        stream_path.to_string()
    } else {
        format!("/{stream_path}")
    };
    let mut stream = comp
        .open_stream(&cfb_path)
        .map_err(|e| format!("missing stream '{stream_path}': {e}"))?;
    let mut buf = Vec::new();
    stream
        .read_to_end(&mut buf)
        .map_err(|e| format!("failed to read stream '{stream_path}': {e}"))?;
    Ok(buf)
}

fn has_encryption_marker(buf: &[u8], offset: usize) -> bool {
    if buf.len() < offset + 9 {
        return false;
    }
    let tag = &buf[offset..offset + 9];
    tag == ENCRYPT_PREFIX_A || tag == ENCRYPT_PREFIX_B
}

/// Strictly validates the root `Library` stream of an `.OLB` (or `.DSN`) container
/// and extracts format version + part aliases.
fn validate_library_stream(buf: &[u8]) -> Result<(u16, u16, Vec<(String, String)>), String> {
    if has_encryption_marker(buf, 22) {
        return Err("Library stream is password-encrypted".to_string());
    }
    let mut r = BinReader::new(buf);
    if r.len() < 50 {
        return Err(format!("Library stream too short ({} bytes)", r.len()));
    }
    let intro_raw = r.read_bytes(32)?;
    let intro_end = intro_raw.iter().position(|&b| b == 0).unwrap_or(32);
    let intro = decode_capture_str(&intro_raw[..intro_end]);
    let is_library = intro.starts_with("OrCAD Windows Library");
    let is_design = intro.starts_with("OrCAD Windows Design");
    if !is_library && !is_design {
        return Err(format!("unexpected Library header: {intro:?}"));
    }

    let major = r.read_u16()?;
    let minor = r.read_u16()?;
    if major < 2 || major > 9 {
        return Err(format!("unsupported Library version v{major}.{minor}"));
    }
    let _created = r.read_u32()?;
    let _modified = r.read_u32()?;
    let reserved = r.read_u32()?;
    if reserved != 0 {
        return Err(format!("Library reserved field non-zero ({reserved})"));
    }

    let font_count = r.read_u16()? as usize;
    if font_count == 0 {
        return Err("Library font_count is 0".to_string());
    }
    for _ in 0..(font_count - 1) {
        r.skip(LOGFONT_SIZE)?;
    }

    let default_font_count = r.read_u16()? as usize;
    r.skip(default_font_count.saturating_mul(2))?;
    r.skip(8)?; // default_flags (u32[2])

    for _ in 0..8 {
        let _ = r.read_lzt()?;
    }
    r.skip(PAGE_SETTINGS_SIZE)?;

    let str_count = if major >= 3 {
        r.read_u32()? as usize
    } else {
        r.read_u16()? as usize
    };
    if str_count > r.remaining() / 3 {
        return Err(format!(
            "Library string_count ({str_count}) exceeds remaining bytes ({})",
            r.remaining()
        ));
    }
    for _ in 0..str_count {
        let _ = r.read_lzt()?;
    }

    let alias_count = r.read_u16()? as usize;
    let mut aliases = Vec::with_capacity(alias_count);
    for _ in 0..alias_count {
        let alias = r.read_lzt()?;
        let target = r.read_lzt()?;
        aliases.push((alias, target));
    }

    if is_library && !r.is_eof() {
        return Err(format!(
            "Library stream has {} unexpected trailing bytes after aliases",
            r.remaining()
        ));
    }

    Ok((major, minor, aliases))
}

/// Strictly parses `Packages Directory` stream to exact EOF.
fn parse_packages_directory(buf: &[u8]) -> Result<Vec<String>, String> {
    if has_encryption_marker(buf, 0) {
        return Err("Packages Directory stream is password-encrypted".to_string());
    }
    let mut r = BinReader::new(buf);
    if r.len() < 6 {
        return Err(format!(
            "Packages Directory stream too short ({} bytes)",
            r.len()
        ));
    }
    let _saved = r.read_u32()?;
    let count = r.read_u16()? as usize;
    let mut names = Vec::with_capacity(count);
    for idx in 0..count {
        let name = r.read_lzt()?;
        let kind = r.read_u16()?;
        if kind != TYPE_PACKAGE as u16 {
            return Err(format!(
                "Packages Directory entry #{idx} ('{name}') has unexpected kind {kind}"
            ));
        }
        r.skip(20)?; // created (u64) + modified (u64) + tail_a (u16) + tail_b (u16)
        if !name.trim().is_empty() {
            names.push(name);
        }
    }
    if !r.is_eof() {
        return Err(format!(
            "Packages Directory has {} unexpected trailing bytes",
            r.remaining()
        ));
    }
    Ok(names)
}

fn parse_device_record(r: &mut BinReader<'_>) -> Result<OlbDeviceInfo, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_DEVICE))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let designator = r.read_lzt()?;
    let cell_name = r.read_lzt()?;
    let pin_count = r.read_u16()? as usize;
    for _ in 0..pin_count {
        let pos = r.tell();
        let raw_len = r.read_i16()?;
        if raw_len == -1 {
            continue;
        }
        r.seek(pos)?;
        let _pin_num = r.read_lzt()?;
        let _cfg = r.read_u8()?;
    }
    pr.future.read_rest_of_structure(r)?;
    Ok(OlbDeviceInfo {
        designator,
        cell_name,
        pin_count,
    })
}

fn parse_package_record(r: &mut BinReader<'_>) -> Result<OlbPackageInfo, String> {
    let mut pr = auto_read_prefixes(r, Some(TYPE_PACKAGE))?;
    read_preamble(r);
    pr.future.checkpoint(r.tell());
    let name = r.read_lzt()?;
    let _src_lib = r.read_lzt()?;
    pr.future.checkpoint(r.tell());
    let ref_prefix = r.read_lzt()?;
    let _pcb_lib = r.read_lzt()?;
    let footprint = r.read_lzt()?;
    let dev_count = r.read_u16()? as usize;
    let mut devices = Vec::with_capacity(dev_count);
    for _ in 0..dev_count {
        devices.push(parse_device_record(r)?);
    }
    pr.future.read_rest_of_structure(r)?;
    Ok(OlbPackageInfo {
        name,
        ref_prefix,
        footprint,
        devices,
    })
}

/// Parses one v3.x `Packages/<p>` stream (`u16 cell_count`, cells + views, trailing `Package`).
pub fn parse_olb_package_stream(data: &[u8]) -> Result<OlbPackageInfo, String> {
    if has_encryption_marker(data, 0) {
        return Err("Package stream is password-encrypted".to_string());
    }
    let mut r = BinReader::new(data);
    let cell_count = r.read_u16()? as usize;
    if cell_count == 0 {
        return Err("Package stream has 0 cells".to_string());
    }
    for _ in 0..cell_count {
        skip_structure(&mut r)?; // PartCell (type 6)
        let view_count = r.read_u16()? as usize;
        for _ in 0..view_count {
            skip_structure(&mut r)?; // LibraryPart (type 24)
        }
    }
    let pkg = parse_package_record(&mut r)?;
    if !r.is_eof() {
        return Err(format!(
            "Package stream '{}' has {} trailing bytes after Package record",
            pkg.name,
            r.remaining()
        ));
    }
    Ok(pkg)
}

fn inspect_open_cfb(
    comp: &mut cfb::CompoundFile<Cursor<Vec<u8>>>,
) -> Result<OlbLibrarySummary, String> {
    let mut package_stream_paths = Vec::new();
    for entry in comp.walk() {
        if !entry.is_stream() {
            continue;
        }
        let raw = entry.path().to_string_lossy().replace('\\', "/");
        let norm = raw.trim_start_matches('/').to_string();
        if let Some(leaf) = norm.strip_prefix("Packages/") {
            if !leaf.is_empty() && !leaf.contains("_pDboPackage_Copy_") {
                package_stream_paths.push(norm);
            }
        }
    }

    let lib_bytes = read_cfb_stream(comp, "Library")?;
    let (version_major, version_minor, aliases) = validate_library_stream(&lib_bytes)?;

    let pkg_dir_bytes = read_cfb_stream(comp, "Packages Directory")?;
    let package_names = parse_packages_directory(&pkg_dir_bytes)?;

    Ok(OlbLibrarySummary {
        version_major,
        version_minor,
        package_names,
        aliases,
        package_stream_paths,
    })
}

/// Fast (~1 ms) summary inspection of an `.OLB` library without spawning `tclsh`.
#[allow(dead_code)]
pub fn inspect_olb_summary(path: &Path) -> Result<OlbLibrarySummary, String> {
    let mut comp = open_cfb(path)?;
    inspect_open_cfb(&mut comp)
}

/// Returns uppercase package names (including Library part aliases) from an `.OLB` library,
/// matching Capture's `DboLib::NewPackageNamesIter` semantics.
pub fn list_olb_package_names(path: &Path) -> Result<BTreeSet<String>, String> {
    let mut comp = open_cfb(path)?;
    let summary = inspect_open_cfb(&mut comp)?;
    Ok(collect_all_package_and_alias_names(&summary))
}

fn collect_all_package_and_alias_names(summary: &OlbLibrarySummary) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for n in &summary.package_names {
        let upper = n.trim().to_uppercase();
        if !upper.is_empty() {
            names.insert(upper);
        }
    }
    for (alias, _) in &summary.aliases {
        let upper = alias.trim().to_uppercase();
        if !upper.is_empty() {
            names.insert(upper);
        }
    }
    names
}

/// Indexes `Packages/<stream>` paths by unescaped uppercase leaf name for O(1) lookup,
/// falling back to scanning unvisited streams when a package name exceeds CFB's 31-char limit
/// or uses a different stream alias.
fn load_target_packages(
    comp: &mut cfb::CompoundFile<Cursor<Vec<u8>>>,
    summary: &OlbLibrarySummary,
    target_upper_names: &BTreeSet<String>,
) -> Result<HashMap<String, OlbPackageInfo>, String> {
    if target_upper_names.is_empty() {
        return Ok(HashMap::new());
    }
    if summary.version_major < 3 {
        return Err(format!(
            "pure-Rust Packages/ stream parsing requires Library v3+, got v{}",
            summary.version_major
        ));
    }

    // Build alias -> canonical package map so aliases resolve to their underlying package stream.
    let mut alias_to_target: HashMap<String, String> = HashMap::new();
    for (alias, target) in &summary.aliases {
        let a = alias.trim().to_uppercase();
        let t = target.trim().to_uppercase();
        if !a.is_empty() && !t.is_empty() {
            alias_to_target.insert(a, t);
        }
    }

    let mut canonical_targets: BTreeSet<String> = BTreeSet::new();
    for target in target_upper_names {
        let resolved = alias_to_target
            .get(target)
            .cloned()
            .unwrap_or_else(|| target.clone());
        canonical_targets.insert(resolved);
    }

    let mut leaf_to_path: HashMap<String, String> =
        HashMap::with_capacity(summary.package_stream_paths.len());
    for sp in &summary.package_stream_paths {
        if let Some(leaf) = sp.strip_prefix("Packages/") {
            leaf_to_path.insert(unescape_cfb_name(leaf).to_uppercase(), sp.clone());
        }
    }

    let mut found: HashMap<String, OlbPackageInfo> = HashMap::new();
    let mut visited_paths: BTreeSet<String> = BTreeSet::new();

    // Pass 1: direct stream lookup by escaped logical name (handles >99% of packages in O(k))
    for target in &canonical_targets {
        if let Some(sp) = leaf_to_path.get(target) {
            visited_paths.insert(sp.clone());
            let data = read_cfb_stream(comp, sp)?;
            let pkg = parse_olb_package_stream(&data)?;
            found.insert(pkg.name.trim().to_uppercase(), pkg);
        }
    }

    // Pass 2: if any target wasn't found by direct leaf match (e.g. >31-char CFB stream truncation),
    // scan remaining Packages/* streams and match by the inner Package.name field.
    if canonical_targets.iter().any(|t| !found.contains_key(t)) {
        for sp in &summary.package_stream_paths {
            if visited_paths.contains(sp) {
                continue;
            }
            let data = read_cfb_stream(comp, sp)?;
            let pkg = parse_olb_package_stream(&data)?;
            let upper = pkg.name.trim().to_uppercase();
            if canonical_targets.contains(&upper) {
                found.insert(upper, pkg);
            }
        }
    }

    // Also map requested alias keys to their resolved package info
    for target in target_upper_names {
        if !found.contains_key(target) {
            if let Some(canon) = alias_to_target.get(target) {
                if let Some(pkg) = found.get(canon).cloned() {
                    found.insert(target.clone(), pkg);
                }
            }
        }
    }

    Ok(found)
}

/// Post-write structural verification of an `.OLB` library:
/// 1) Validates CFBF container, `Library` stream to EOF, and `Packages Directory` to EOF.
/// 2) Binary-decodes each `required_packages` stream (`PartCell` + `LibraryPart` + `Package` + `Device`)
///    to prove the newly written packages are structurally intact and readable.
/// Returns the full uppercase package name set from `Packages Directory`.
pub fn verify_olb_integrity(
    path: &Path,
    required_packages: &[&str],
) -> Result<BTreeSet<String>, String> {
    let mut comp = open_cfb(path)?;
    let summary = inspect_open_cfb(&mut comp)?;
    let dir_names = collect_all_package_and_alias_names(&summary);

    let required_set: BTreeSet<String> = required_packages
        .iter()
        .map(|n| n.trim().to_uppercase())
        .filter(|n| !n.is_empty() && dir_names.contains(n))
        .collect();

    if !required_set.is_empty() {
        let parsed = load_target_packages(&mut comp, &summary, &required_set)?;
        for req in &required_set {
            let Some(pkg) = parsed.get(req) else {
                return Err(format!(
                    "package '{req}' listed in Packages Directory has no readable Packages/ stream"
                ));
            };
            if pkg.devices.is_empty() {
                return Err(format!("package '{req}' has 0 devices"));
            }
        }
    }

    Ok(dir_names)
}

/// Pure-Rust replacement for `find_broken_multipart_packages`: checks whether any candidate
/// multi-part package in `path` has >1 devices with an empty/whitespace device designator.
pub fn find_broken_multipart_packages(
    path: &Path,
    candidate_names: &[&str],
) -> Result<BTreeSet<String>, String> {
    if candidate_names.is_empty() {
        return Ok(BTreeSet::new());
    }
    let mut comp = open_cfb(path)?;
    let summary = inspect_open_cfb(&mut comp)?;
    let targets: BTreeSet<String> = candidate_names
        .iter()
        .map(|n| n.trim().to_uppercase())
        .filter(|n| !n.is_empty())
        .collect();

    let parsed = load_target_packages(&mut comp, &summary, &targets)?;
    let mut broken = BTreeSet::new();
    for (upper_name, pkg) in parsed {
        if pkg.has_broken_multipart_designators() {
            broken.insert(upper_name);
        }
    }
    Ok(broken)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn broken_multipart_predicate_matches_capture_semantics() {
        let single_empty = OlbPackageInfo {
            name: "R0402".to_string(),
            ref_prefix: "R".to_string(),
            footprint: "R0402".to_string(),
            devices: vec![OlbDeviceInfo {
                designator: String::new(),
                cell_name: "R0402".to_string(),
                pin_count: 2,
            }],
        };
        assert!(!single_empty.has_broken_multipart_designators());

        let healthy_multi = OlbPackageInfo {
            name: "STM32".to_string(),
            ref_prefix: "U".to_string(),
            footprint: "LQFP48".to_string(),
            devices: vec![
                OlbDeviceInfo {
                    designator: "A".to_string(),
                    cell_name: "STM32_A".to_string(),
                    pin_count: 24,
                },
                OlbDeviceInfo {
                    designator: "B".to_string(),
                    cell_name: "STM32_B".to_string(),
                    pin_count: 24,
                },
            ],
        };
        assert!(!healthy_multi.has_broken_multipart_designators());

        let broken_multi = OlbPackageInfo {
            name: "STM32_OLD".to_string(),
            ref_prefix: "U".to_string(),
            footprint: "LQFP48".to_string(),
            devices: vec![
                OlbDeviceInfo {
                    designator: String::new(),
                    cell_name: "STM32_A".to_string(),
                    pin_count: 24,
                },
                OlbDeviceInfo {
                    designator: " ".to_string(),
                    cell_name: "STM32_B".to_string(),
                    pin_count: 24,
                },
            ],
        };
        assert!(broken_multi.has_broken_multipart_designators());
    }

    #[test]
    fn rejects_non_cfbf_or_corrupt_olb_cleanly() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let corrupt = std::env::temp_dir().join(format!("boomflow-corrupt-olb-{stamp}.olb"));
        fs::write(&corrupt, b"NOT_AN_OLB_FILE").unwrap();
        assert!(list_olb_package_names(&corrupt).is_err());
        assert!(verify_olb_integrity(&corrupt, &["R1"]).is_err());
        let _ = fs::remove_file(&corrupt);
    }

    #[test]
    fn inspects_bundled_offpage_olb_without_cadence() {
        let offpage = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("Cadence")
            .join("capture")
            .join("OFF-PAGE.OLB");
        if !offpage.is_file() {
            return;
        }
        let summary = inspect_olb_summary(&offpage).expect("inspect bundled OFF-PAGE.OLB");
        assert!(summary.version_major >= 2);
        let names = list_olb_package_names(&offpage).expect("list bundled OFF-PAGE.OLB packages");
        assert_eq!(names.len(), summary.package_names.len());
    }
}
