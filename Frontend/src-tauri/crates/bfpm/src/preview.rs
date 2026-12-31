use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use plugin_core::{
    validate_form_spec, validate_manifest, validate_relative_path, DeclarativeFormSpec, Diagnostic,
    DiagnosticSeverity, PluginCoreError, PluginManifest, SurfaceRenderer, MANIFEST_FILENAME,
};
use serde::Serialize;
use serde_json::{json, Value};

use crate::take_opt_value;

pub const ALL_STYLES: &[&str] = &["vega", "nova", "lyra", "maia", "mira", "luma", "rhea"];
pub const ALL_MODES: &[&str] = &["light", "dark"];
pub const DEFAULT_WIDTHS: &[u32] = &[400, 1080];
pub const DEFAULT_HEIGHT: u32 = 900;
pub const CAPTURE_TIMEOUT_SECS: u64 = 15;

pub const ISOLATION_CAVEAT: &str = "Browser headless fallback validates layout/theme rendering only; Tauri WebView2 bfplugin:// CSP & IPC isolation must be verified inside BoomFlow Desktop.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewSurfaceInfo {
    id: String,
    renderer: String,
    source_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    form_spec: Option<DeclarativeFormSpec>,
    #[serde(skip_serializing_if = "Option::is_none")]
    webui_rel_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenshotRecord {
    style: String,
    mode: String,
    width: u32,
    height: u32,
    path: String,
    size_bytes: u64,
    elapsed_ms: u64,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewOutput {
    ok: bool,
    plugin_id: String,
    plugin_version: String,
    out_dir: String,
    harness_path: String,
    styles: Vec<String>,
    modes: Vec<String>,
    widths: Vec<u32>,
    surfaces: Vec<PreviewSurfaceSummary>,
    screenshot_status: String,
    screenshots_captured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    msedge_path: Option<String>,
    screenshots: Vec<ScreenshotRecord>,
    isolation_caveat: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    diagnostics: Vec<Diagnostic>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreviewSurfaceSummary {
    id: String,
    renderer: String,
    source_path: String,
}

fn parse_csv_styles(raw: &str) -> Result<Vec<String>, PluginCoreError> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for part in raw.split(',') {
        let s = part.trim().to_ascii_lowercase();
        if s.is_empty() {
            continue;
        }
        if !ALL_STYLES.contains(&s.as_str()) {
            return Err(PluginCoreError::InvalidArgument {
                message: format!(
                    "unknown style '{}'; expected a comma-separated subset of: {}",
                    s,
                    ALL_STYLES.join(", ")
                ),
            });
        }
        if seen.insert(s.clone()) {
            out.push(s);
        }
    }
    if out.is_empty() {
        return Err(PluginCoreError::InvalidArgument {
            message: "--styles must contain at least one valid style".to_string(),
        });
    }
    Ok(out)
}

fn parse_csv_modes(raw: &str) -> Result<Vec<String>, PluginCoreError> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for part in raw.split(',') {
        let m = part.trim().to_ascii_lowercase();
        if m.is_empty() {
            continue;
        }
        if !ALL_MODES.contains(&m.as_str()) {
            return Err(PluginCoreError::InvalidArgument {
                message: format!(
                    "unknown mode '{}'; expected a comma-separated subset of: {}",
                    m,
                    ALL_MODES.join(", ")
                ),
            });
        }
        if seen.insert(m.clone()) {
            out.push(m);
        }
    }
    if out.is_empty() {
        return Err(PluginCoreError::InvalidArgument {
            message: "--modes must contain at least one valid mode (light, dark)".to_string(),
        });
    }
    Ok(out)
}

fn parse_csv_widths(raw: &str) -> Result<Vec<u32>, PluginCoreError> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let w: u32 = trimmed.parse().map_err(|_| PluginCoreError::InvalidArgument {
            message: format!("invalid viewport width '{}'; expected positive integer", trimmed),
        })?;
        if !(240..=3840).contains(&w) {
            return Err(PluginCoreError::InvalidArgument {
                message: format!(
                    "viewport width {} out of supported range [240, 3840]",
                    w
                ),
            });
        }
        if seen.insert(w) {
            out.push(w);
        }
    }
    if out.is_empty() {
        return Err(PluginCoreError::InvalidArgument {
            message: "--widths must contain at least one integer width (e.g. 400,1080)".to_string(),
        });
    }
    Ok(out)
}

pub fn probe_system_msedge() -> Option<PathBuf> {
    if let Ok(override_val) = std::env::var("BFPM_MSEDGE_PATH") {
        let trimmed = override_val.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return None;
        }
        let p = PathBuf::from(trimmed);
        return if p.is_file() { Some(p) } else { None };
    }

    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
        if !pf86.trim().is_empty() {
            candidates.push(
                PathBuf::from(pf86)
                    .join("Microsoft")
                    .join("Edge")
                    .join("Application")
                    .join("msedge.exe"),
            );
        }
    }
    candidates.push(PathBuf::from(
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ));

    if let Ok(pf) = std::env::var("ProgramFiles") {
        if !pf.trim().is_empty() {
            candidates.push(
                PathBuf::from(pf)
                    .join("Microsoft")
                    .join("Edge")
                    .join("Application")
                    .join("msedge.exe"),
            );
        }
    }
    candidates.push(PathBuf::from(
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ));

    for cand in candidates {
        if cand.is_file() {
            return Some(cand);
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        #[cfg(windows)]
        let names = ["msedge.exe"];
        #[cfg(not(windows))]
        let names = ["msedge", "microsoft-edge", "microsoft-edge-stable"];

        for dir in std::env::split_paths(&path_var) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), PluginCoreError> {
    fs::create_dir_all(dst)
        .map_err(|e| PluginCoreError::io_err(format!("creating {}", dst.display()), e))?;
    let mut entries: Vec<_> = fs::read_dir(src)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", src.display()), e))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| PluginCoreError::io_err(format!("iterating {}", src.display()), e))?;
    entries.sort_by_key(|e| e.file_name());

    for ent in entries {
        let path = ent.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| PluginCoreError::io_err(format!("stat {}", path.display()), e))?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let target = dst.join(ent.file_name());
        if meta.is_dir() {
            copy_dir_recursive(&path, &target)?;
        } else if meta.is_file() {
            fs::copy(&path, &target).map_err(|e| {
                PluginCoreError::io_err(
                    format!("copying {} -> {}", path.display(), target.display()),
                    e,
                )
            })?;
        }
    }
    Ok(())
}

struct EphemeralPreviewServer {
    base_url: String,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl EphemeralPreviewServer {
    fn start(root_dir: &Path) -> Result<Self, PluginCoreError> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| {
            PluginCoreError::io_err("binding ephemeral local preview server", e)
        })?;
        let port = listener
            .local_addr()
            .map_err(|e| PluginCoreError::io_err("reading preview server local_addr", e))?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|e| PluginCoreError::io_err("setting preview server nonblocking", e))?;

        let canon_root = fs::canonicalize(root_dir).unwrap_or_else(|_| root_dir.to_path_buf());
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            while !stop_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let root_clone = canon_root.clone();
                        let _ = handle_http_connection(stream, &root_clone);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            base_url: format!("http://127.0.0.1:{}", port),
            stop,
            handle: Some(handle),
        })
    }

    fn base_url(&self) -> &str {
        &self.base_url
    }
}

impl Drop for EphemeralPreviewServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    }
}

fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let header = format!(
        "HTTP/1.1 {status}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {len}\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Referrer-Policy: no-referrer\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Cross-Origin-Resource-Policy: cross-origin\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\r\n",
        status = status,
        content_type = content_type,
        len = body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn handle_http_connection(mut stream: TcpStream, root: &Path) -> std::io::Result<()> {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));

    let mut buf = [0u8; 4096];
    let n = stream.read(&mut buf)?;
    if n == 0 {
        return Ok(());
    }
    let req_str = String::from_utf8_lossy(&buf[..n]);
    let first_line = req_str.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    if method != "GET" && method != "HEAD" {
        return write_http_response(&mut stream, "405 Method Not Allowed", "text/plain", b"405");
    }

    let raw_path = target.split('?').next().unwrap_or("/");
    let decoded = percent_decode(raw_path);
    let rel = decoded.trim_start_matches('/');
    let rel = if rel.is_empty() {
        "preview-harness.html"
    } else {
        rel
    };

    if rel.contains("..") || rel.contains('\\') || rel.contains(':') {
        return write_http_response(&mut stream, "403 Forbidden", "text/plain", b"403");
    }

    let candidate = root.join(rel);
    let Ok(canon_file) = fs::canonicalize(&candidate) else {
        return write_http_response(&mut stream, "404 Not Found", "text/plain", b"404");
    };
    if !canon_file.starts_with(root) || !canon_file.is_file() {
        return write_http_response(&mut stream, "403 Forbidden", "text/plain", b"403");
    }

    match fs::read(&canon_file) {
        Ok(bytes) => {
            let mime = mime_for_path(&canon_file);
            if method == "HEAD" {
                write_http_response(&mut stream, "200 OK", mime, &[])
            } else {
                write_http_response(&mut stream, "200 OK", mime, &bytes)
            }
        }
        Err(_) => write_http_response(&mut stream, "500 Internal Server Error", "text/plain", b"500"),
    }
}

fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

fn capture_edge_screenshot(
    msedge: &Path,
    user_data_dir: &Path,
    url: &str,
    out_png: &Path,
    width: u32,
    height: u32,
    timeout: Duration,
) -> (bool, u64, u64, Option<String>) {
    let started = Instant::now();
    let _ = fs::remove_file(out_png);

    let abs_png = strip_windows_verbatim(
        out_png
            .parent()
            .and_then(|p| fs::canonicalize(p).ok())
            .map(|p| p.join(out_png.file_name().unwrap_or_default()))
            .unwrap_or_else(|| out_png.to_path_buf()),
    );
    let clean_profile = strip_windows_verbatim(user_data_dir.to_path_buf());

    let mut cmd = Command::new(msedge);
    cmd.arg("--headless=new")
        .arg("--disable-gpu")
        .arg(format!("--window-size={},{}", width, height))
        .arg(format!("--screenshot={}", abs_png.display()))
        .arg(format!("--user-data-dir={}", clean_profile.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--hide-scrollbars")
        .arg("--disable-extensions")
        .arg("--disable-background-networking")
        .arg("--virtual-time-budget=2000")
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                false,
                0,
                started.elapsed().as_millis() as u64,
                Some(format!("failed spawning msedge.exe: {}", e)),
            );
        }
    };

    let mut timed_out = false;
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => break,
            Ok(None) => {
                if started.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                return (
                    false,
                    0,
                    started.elapsed().as_millis() as u64,
                    Some(format!("error waiting for msedge.exe: {}", e)),
                );
            }
        }
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    if timed_out {
        return (
            false,
            0,
            elapsed_ms,
            Some(format!(
                "msedge.exe timed out after {}s",
                timeout.as_secs()
            )),
        );
    }

    match fs::read(&abs_png) {
        Ok(bytes) if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" => {
            (true, bytes.len() as u64, elapsed_ms, None)
        }
        Ok(bytes) => (
            false,
            bytes.len() as u64,
            elapsed_ms,
            Some("msedge.exe exited without producing a valid PNG image".to_string()),
        ),
        Err(e) => (
            false,
            0,
            elapsed_ms,
            Some(format!("screenshot PNG was not created: {}", e)),
        ),
    }
}

fn escape_json_for_script_tag(val: &Value) -> String {
    serde_json::to_string(val)
        .unwrap_or_else(|_| "{}".to_string())
        .replace("</", "<\\/")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

fn build_preview_harness_html(
    manifest: &PluginManifest,
    surfaces: &[PreviewSurfaceInfo],
    styles: &[String],
    modes: &[String],
    widths: &[u32],
) -> String {
    let mut commands_meta: BTreeMap<String, Value> = BTreeMap::new();
    for cmd in &manifest.contributes.commands {
        commands_meta.insert(
            cmd.id.clone(),
            json!({
                "id": cmd.id,
                "host": cmd.host,
                "runtime": cmd.runtime.as_str(),
                "execution": cmd.execution,
                "permissions": cmd.permissions,
            }),
        );
    }

    let payload = json!({
        "plugin": {
            "id": manifest.id,
            "version": manifest.version,
            "publisher": manifest.publisher,
            "displayName": manifest.display_name.best("en"),
            "displayNameZh": manifest.display_name.best("zh"),
            "description": manifest.description.best("en"),
            "license": manifest.license,
            "permissions": manifest.permissions.granted_names().into_iter().collect::<Vec<_>>(),
        },
        "commands": commands_meta,
        "surfaces": surfaces,
        "styles": styles,
        "modes": modes,
        "widths": widths,
        "isolationCaveat": ISOLATION_CAVEAT,
    });

    let safe_json = escape_json_for_script_tag(&payload);
    let page_title = format!(
        "BoomFlow Preview — {} v{}",
        html_escape(&manifest.id),
        html_escape(&manifest.version)
    );

    HARNESS_HTML_TEMPLATE
        .replace("__PAGE_TITLE__", &page_title)
        .replace("__PREVIEW_PAYLOAD_JSON__", &safe_json)
}

fn html_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

pub fn cmd_preview(args: &[String]) -> Result<(i32, String), PluginCoreError> {
    let mut dir = PathBuf::from(".");
    let mut dir_set = false;
    let mut out_dir: Option<PathBuf> = None;
    let mut styles: Vec<String> = ALL_STYLES.iter().map(|s| s.to_string()).collect();
    let mut modes: Vec<String> = ALL_MODES.iter().map(|s| s.to_string()).collect();
    let mut widths: Vec<u32> = DEFAULT_WIDTHS.to_vec();
    let mut no_screenshot = false;
    let mut json_out = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" => {
                return Ok((
                    0,
                    "USAGE: bfpm preview <plugin_dir> [--out <dir>] [--styles vega,nova,lyra,maia,mira,luma,rhea] [--modes light,dark] [--widths 400,1080] [--no-screenshot] [--json]\n"
                        .to_string(),
                ));
            }
            "-o" | "--out" => {
                out_dir = Some(PathBuf::from(take_opt_value(args, &mut i, "--out")?));
            }
            "--styles" => {
                let raw = take_opt_value(args, &mut i, "--styles")?;
                styles = parse_csv_styles(&raw)?;
            }
            "--modes" => {
                let raw = take_opt_value(args, &mut i, "--modes")?;
                modes = parse_csv_modes(&raw)?;
            }
            "--widths" => {
                let raw = take_opt_value(args, &mut i, "--widths")?;
                widths = parse_csv_widths(&raw)?;
            }
            "--no-screenshot" => no_screenshot = true,
            "--json" => json_out = true,
            a if a.starts_with('-') => {
                return Err(PluginCoreError::InvalidArgument {
                    message: format!("unknown option '{}' for `bfpm preview`", a),
                });
            }
            pos => {
                if dir_set {
                    return Err(PluginCoreError::InvalidArgument {
                        message: format!("unexpected extra argument '{}'", pos),
                    });
                }
                dir = PathBuf::from(pos);
                dir_set = true;
            }
        }
        i += 1;
    }

    let manifest_path = dir.join(MANIFEST_FILENAME);
    let manifest_raw = fs::read_to_string(&manifest_path)
        .map_err(|e| PluginCoreError::io_err(format!("reading {}", manifest_path.display()), e))?;
    let manifest = PluginManifest::from_json_str(&manifest_raw)?;
    let manifest_diags = validate_manifest(&manifest);
    let manifest_has_errors = manifest_diags
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);

    if manifest_has_errors {
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "MANIFEST_VALIDATION_FAILED",
                "pluginId": manifest.id,
                "diagnostics": manifest_diags,
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        let mut msg = format!("Manifest validation failed for '{}':\n", manifest.id);
        for d in manifest_diags
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Error)
        {
            msg.push_str(&format!("  [ERROR] {} {}\n", d.code, d.message));
        }
        return Ok((1, msg));
    }

    let known_commands: BTreeSet<&str> = manifest
        .contributes
        .commands
        .iter()
        .map(|c| c.id.as_str())
        .collect();

    let mut surfaces: Vec<PreviewSurfaceInfo> = Vec::new();
    let mut surface_diags: Vec<Diagnostic> = Vec::new();
    let mut has_webui = false;

    for surf in &manifest.contributes.surfaces {
        match surf.renderer {
            SurfaceRenderer::Declarative => {
                let Some(form_rel) = surf.form.as_deref() else {
                    surface_diags.push(Diagnostic::error(
                        "PREVIEW_FORM_MISSING",
                        Some(MANIFEST_FILENAME.to_string()),
                        None,
                        format!(
                            "Declarative surface '{}' is missing 'form' path",
                            surf.id
                        ),
                        Some("Set 'form' to a valid declarative form JSON file.".to_string()),
                        Some("declarative-form#root".to_string()),
                    ));
                    continue;
                };
                if let Err(reason) = validate_relative_path(form_rel) {
                    surface_diags.push(Diagnostic::error(
                        "PREVIEW_UNSAFE_PATH",
                        Some(form_rel.to_string()),
                        None,
                        format!("Invalid form path '{}': {}", form_rel, reason),
                        None,
                        None,
                    ));
                    continue;
                }
                let form_full = dir.join(form_rel);
                match fs::read_to_string(&form_full) {
                    Err(e) => {
                        surface_diags.push(Diagnostic::error(
                            "FORM_READ_ERROR",
                            Some(form_rel.to_string()),
                            None,
                            format!("Failed to read declarative form '{}': {}", form_rel, e),
                            None,
                            Some("declarative-form#root".to_string()),
                        ));
                    }
                    Ok(raw) => match serde_json::from_str::<DeclarativeFormSpec>(&raw) {
                        Err(e) => {
                            surface_diags.push(Diagnostic::error(
                                "FORM_PARSE_ERROR",
                                Some(form_rel.to_string()),
                                None,
                                format!(
                                    "Failed to parse DeclarativeFormSpec '{}': {}",
                                    form_rel, e
                                ),
                                None,
                                Some("declarative-form#root".to_string()),
                            ));
                        }
                        Ok(spec) => {
                            let mut form_diags = validate_form_spec(&spec);
                            for d in &mut form_diags {
                                if d.file.is_none() {
                                    d.file = Some(form_rel.to_string());
                                }
                            }
                            if !known_commands.contains(spec.command_id.as_str()) {
                                form_diags.push(Diagnostic::error(
                                    "FORM_UNKNOWN_COMMAND",
                                    Some(form_rel.to_string()),
                                    None,
                                    format!(
                                        "Form '{}' references commandId '{}' which is not declared in contributes.commands",
                                        form_rel, spec.command_id
                                    ),
                                    None,
                                    Some("declarative-form#root".to_string()),
                                ));
                            }
                            let form_err = form_diags
                                .iter()
                                .any(|d| d.severity == DiagnosticSeverity::Error);
                            surface_diags.extend(form_diags);
                            if !form_err {
                                surfaces.push(PreviewSurfaceInfo {
                                    id: surf.id.clone(),
                                    renderer: "declarative".to_string(),
                                    source_path: form_rel.to_string(),
                                    title: Some(spec.title.best("en").to_string()),
                                    description: spec
                                        .description
                                        .as_ref()
                                        .map(|d| d.best("en").to_string()),
                                    command_id: Some(spec.command_id.clone()),
                                    form_spec: Some(spec),
                                    webui_rel_url: None,
                                });
                            }
                        }
                    },
                }
            }
            SurfaceRenderer::Webui => {
                let entry_rel = surf.entry.as_deref().unwrap_or("ui/index.html");
                if let Err(reason) = validate_relative_path(entry_rel) {
                    surface_diags.push(Diagnostic::error(
                        "PREVIEW_UNSAFE_PATH",
                        Some(entry_rel.to_string()),
                        None,
                        format!("Invalid WebUI entry path '{}': {}", entry_rel, reason),
                        None,
                        None,
                    ));
                    continue;
                }
                if !entry_rel.starts_with("ui/") {
                    surface_diags.push(Diagnostic::error(
                        "WEBUI_ENTRY_OUTSIDE_UI",
                        Some(entry_rel.to_string()),
                        None,
                        format!(
                            "WebUI surface '{}' entry '{}' must reside under 'ui/'",
                            surf.id, entry_rel
                        ),
                        Some("Place WebUI HTML/JS/CSS assets inside ui/.".to_string()),
                        Some("webui#isolation".to_string()),
                    ));
                    continue;
                }
                let entry_full = dir.join(entry_rel);
                if !entry_full.is_file() {
                    surface_diags.push(Diagnostic::error(
                        "WEBUI_ENTRY_MISSING",
                        Some(entry_rel.to_string()),
                        None,
                        format!(
                            "WebUI entry '{}' not found at {}",
                            entry_rel,
                            entry_full.display()
                        ),
                        None,
                        Some("webui#isolation".to_string()),
                    ));
                    continue;
                }
                has_webui = true;
                surfaces.push(PreviewSurfaceInfo {
                    id: surf.id.clone(),
                    renderer: "webui".to_string(),
                    source_path: entry_rel.to_string(),
                    title: Some(manifest.display_name.best("en").to_string()),
                    description: Some(manifest.description.best("en").to_string()),
                    command_id: surf.command.clone(),
                    form_spec: None,
                    webui_rel_url: Some(format!("./{}", entry_rel)),
                });
            }
            SurfaceRenderer::None => {}
        }
    }

    let surface_has_errors = surface_diags
        .iter()
        .any(|d| d.severity == DiagnosticSeverity::Error);

    if surface_has_errors {
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "PREVIEW_SURFACE_INVALID",
                "pluginId": manifest.id,
                "diagnostics": surface_diags,
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        let mut msg = format!("Preview surface validation failed for '{}':\n", manifest.id);
        for d in surface_diags
            .iter()
            .filter(|d| d.severity == DiagnosticSeverity::Error)
        {
            msg.push_str(&format!("  [ERROR] {} {}\n", d.code, d.message));
        }
        return Ok((1, msg));
    }

    if surfaces.is_empty() {
        let diag = Diagnostic::error(
            "NO_PREVIEWABLE_SURFACE",
            Some(MANIFEST_FILENAME.to_string()),
            None,
            format!(
                "Plugin '{}' declares no 'declarative' or 'webui' UI surfaces to preview",
                manifest.id
            ),
            Some("Add a declarative form or webui surface under contributes.surfaces to use `bfpm preview`.".to_string()),
            None,
        );
        if json_out {
            let payload = json!({
                "ok": false,
                "errorCode": "NO_PREVIEWABLE_SURFACE",
                "pluginId": manifest.id,
                "diagnostics": [diag],
            });
            return Ok((1, serde_json::to_string_pretty(&payload).unwrap()));
        }
        return Ok((1, format!("{}\n", diag.message)));
    }

    let resolved_out = out_dir.unwrap_or_else(|| dir.join(".bfpm-preview"));
    fs::create_dir_all(&resolved_out).map_err(|e| {
        PluginCoreError::io_err(format!("creating preview dir {}", resolved_out.display()), e)
    })?;

    if has_webui {
        let ui_src = dir.join("ui");
        if ui_src.is_dir() {
            copy_dir_recursive(&ui_src, &resolved_out.join("ui"))?;
        }
    }

    let harness_path = resolved_out.join("preview-harness.html");
    let harness_html = build_preview_harness_html(&manifest, &surfaces, &styles, &modes, &widths);
    fs::write(&harness_path, harness_html.as_bytes()).map_err(|e| {
        PluginCoreError::io_err(format!("writing {}", harness_path.display()), e)
    })?;

    let mut screenshots: Vec<ScreenshotRecord> = Vec::new();
    let mut msedge_path: Option<String> = None;
    let screenshot_status: String;
    let screenshots_captured: bool;
    let mut exit_code = 0;

    if no_screenshot {
        screenshot_status = "skipped_by_flag".to_string();
        screenshots_captured = false;
    } else if let Some(edge_bin) = probe_system_msedge() {
        msedge_path = Some(edge_bin.to_string_lossy().to_string());
        let server = EphemeralPreviewServer::start(&resolved_out)?;
        let edge_profile = std::env::temp_dir().join(format!(
            "bfpm_edge_profile_{}_{}",
            std::process::id(),
            crate::now_epoch_ms()
        ));
        let _ = fs::create_dir_all(&edge_profile);

        let timeout = Duration::from_secs(CAPTURE_TIMEOUT_SECS);
        for style in &styles {
            for mode in &modes {
                for &width in &widths {
                    let filename = format!("{}-{}-{}px.png", style, mode, width);
                    let png_path = resolved_out.join(&filename);
                    let url = format!(
                        "{}/preview-harness.html?single=1&style={}&mode={}&width={}",
                        server.base_url(),
                        style,
                        mode,
                        width
                    );
                    let (ok, size_bytes, elapsed_ms, err) = capture_edge_screenshot(
                        &edge_bin,
                        &edge_profile,
                        &url,
                        &png_path,
                        width,
                        DEFAULT_HEIGHT,
                        timeout,
                    );
                    screenshots.push(ScreenshotRecord {
                        style: style.clone(),
                        mode: mode.clone(),
                        width,
                        height: DEFAULT_HEIGHT,
                        path: png_path.to_string_lossy().to_string(),
                        size_bytes,
                        elapsed_ms,
                        ok,
                        error: err,
                    });
                }
            }
        }

        drop(server);
        let _ = fs::remove_dir_all(&edge_profile);

        let ok_count = screenshots.iter().filter(|s| s.ok).count();
        if ok_count == screenshots.len() && !screenshots.is_empty() {
            screenshot_status = "captured".to_string();
            screenshots_captured = true;
        } else if ok_count > 0 {
            screenshot_status = "partial".to_string();
            screenshots_captured = false;
            exit_code = 1;
        } else {
            screenshot_status = "failed".to_string();
            screenshots_captured = false;
            exit_code = 1;
        }
    } else {
        screenshot_status = "skipped_missing_msedge".to_string();
        screenshots_captured = false;
    }

    let surface_summaries: Vec<PreviewSurfaceSummary> = surfaces
        .iter()
        .map(|s| PreviewSurfaceSummary {
            id: s.id.clone(),
            renderer: s.renderer.clone(),
            source_path: s.source_path.clone(),
        })
        .collect();

    let output = PreviewOutput {
        ok: exit_code == 0,
        plugin_id: manifest.id.clone(),
        plugin_version: manifest.version.clone(),
        out_dir: resolved_out.to_string_lossy().to_string(),
        harness_path: harness_path.to_string_lossy().to_string(),
        styles,
        modes,
        widths,
        surfaces: surface_summaries,
        screenshot_status: screenshot_status.clone(),
        screenshots_captured,
        msedge_path,
        screenshots,
        isolation_caveat: ISOLATION_CAVEAT.to_string(),
        diagnostics: surface_diags,
    };

    if json_out {
        Ok((exit_code, serde_json::to_string_pretty(&output).unwrap()))
    } else {
        let mut buf = format!(
            "bfpm preview '{}' v{}\n  Harness: {}\n  Matrix: {} style(s) x {} mode(s) x {} width(s)\n  Screenshots: {}\n",
            output.plugin_id,
            output.plugin_version,
            output.harness_path,
            output.styles.len(),
            output.modes.len(),
            output.widths.len(),
            output.screenshot_status,
        );
        if let Some(ref edge) = output.msedge_path {
            buf.push_str(&format!("  Edge binary: {}\n", edge));
        }
        for shot in &output.screenshots {
            buf.push_str(&format!(
                "  [{}] {} ({} bytes, {} ms){}\n",
                if shot.ok { "OK  " } else { "FAIL" },
                shot.path,
                shot.size_bytes,
                shot.elapsed_ms,
                shot.error
                    .as_deref()
                    .map(|e| format!(" — {}", e))
                    .unwrap_or_default()
            ));
        }
        buf.push_str(&format!("  Caveat: {}\n", output.isolation_caveat));
        Ok((exit_code, buf))
    }
}

const HARNESS_HTML_TEMPLATE: &str = r#"<!doctype html>
<html lang="en" class="style-nova">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>__PAGE_TITLE__</title>
  <style>
    /* Exact BoomFlow shadcn/ui OKLCH Base Tokens (synced from Frontend/src/index.css) */
    :root, .theme-light {
      color-scheme: light;
      --font-sans: "Inter", "Segoe UI", "Noto Sans SC", "Microsoft YaHei UI", sans-serif;
      --font-mono: "JetBrains Mono", "Consolas", "Microsoft YaHei UI", monospace;
      --radius: 0.625rem;
      --background: oklch(1 0 0);
      --foreground: oklch(0.145 0 0);
      --card: oklch(1 0 0);
      --card-foreground: oklch(0.145 0 0);
      --popover: oklch(1 0 0);
      --popover-foreground: oklch(0.145 0 0);
      --primary: oklch(0.205 0 0);
      --primary-foreground: oklch(0.985 0 0);
      --secondary: oklch(0.97 0 0);
      --secondary-foreground: oklch(0.205 0 0);
      --muted: oklch(0.97 0 0);
      --muted-foreground: oklch(0.556 0 0);
      --accent: oklch(0.97 0 0);
      --accent-foreground: oklch(0.205 0 0);
      --destructive: oklch(0.577 0.245 27.325);
      --border: oklch(0.922 0 0);
      --input: oklch(0.922 0 0);
      --ring: oklch(0.708 0 0);
    }

    .dark, .theme-dark {
      color-scheme: dark;
      --background: oklch(0.145 0 0);
      --foreground: oklch(0.985 0 0);
      --card: oklch(0.205 0 0);
      --card-foreground: oklch(0.985 0 0);
      --popover: oklch(0.205 0 0);
      --popover-foreground: oklch(0.985 0 0);
      --primary: oklch(0.922 0 0);
      --primary-foreground: oklch(0.205 0 0);
      --secondary: oklch(0.269 0 0);
      --secondary-foreground: oklch(0.985 0 0);
      --muted: oklch(0.269 0 0);
      --muted-foreground: oklch(0.708 0 0);
      --accent: oklch(0.269 0 0);
      --accent-foreground: oklch(0.985 0 0);
      --destructive: oklch(0.704 0.191 22.216);
      --border: oklch(1 0 0 / 10%);
      --input: oklch(1 0 0 / 15%);
      --ring: oklch(0.556 0 0);
    }

    /* Per-Style Design Geometry (all 7 BoomFlow shadcn styles) */
    .style-vega {
      --bf-font: "Inter", "Segoe UI", "Noto Sans SC", sans-serif;
      --bf-text-size: 14px;
      --bf-card-radius: 14px;
      --bf-card-pad: 24px;
      --bf-card-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05), 0 0 0 1px color-mix(in oklab, var(--foreground) 10%, transparent);
      --bf-control-h: 36px;
      --bf-control-h-sm: 32px;
      --bf-control-radius: 8px;
      --bf-btn-radius: 8px;
      --bf-badge-radius: 9999px;
      --bf-badge-size: 12px;
      --bf-input-bg: transparent;
      --bf-input-border: var(--input);
    }
    .style-nova {
      --bf-font: "Inter", "Segoe UI", "Noto Sans SC", sans-serif;
      --bf-text-size: 14px;
      --bf-card-radius: 14px;
      --bf-card-pad: 16px;
      --bf-card-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 10%, transparent);
      --bf-control-h: 32px;
      --bf-control-h-sm: 28px;
      --bf-control-radius: 10px;
      --bf-btn-radius: 10px;
      --bf-badge-radius: 9999px;
      --bf-badge-size: 12px;
      --bf-input-bg: transparent;
      --bf-input-border: var(--input);
    }
    .style-lyra {
      --radius: 0px;
      --bf-font: "JetBrains Mono", "Consolas", "Microsoft YaHei UI", monospace;
      --bf-text-size: 12px;
      --bf-card-radius: 0px;
      --bf-card-pad: 16px;
      --bf-card-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 10%, transparent);
      --bf-control-h: 32px;
      --bf-control-h-sm: 28px;
      --bf-control-radius: 0px;
      --bf-btn-radius: 0px;
      --bf-badge-radius: 0px;
      --bf-badge-size: 11px;
      --bf-input-bg: transparent;
      --bf-input-border: var(--input);
    }
    .style-maia {
      --bf-font: "Figtree", "Segoe UI", "Noto Sans SC", sans-serif;
      --bf-text-size: 14px;
      --bf-card-radius: 18px;
      --bf-card-pad: 24px;
      --bf-card-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 10%, transparent);
      --bf-control-h: 36px;
      --bf-control-h-sm: 32px;
      --bf-control-radius: 9999px;
      --bf-btn-radius: 9999px;
      --bf-badge-radius: 9999px;
      --bf-badge-size: 12px;
      --bf-input-bg: color-mix(in oklab, var(--input) 30%, transparent);
      --bf-input-border: var(--input);
    }
    .style-mira {
      --bf-font: "Inter", "Segoe UI", "Noto Sans SC", sans-serif;
      --bf-text-size: 12px;
      --bf-card-radius: 10px;
      --bf-card-pad: 16px;
      --bf-card-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 10%, transparent);
      --bf-control-h: 28px;
      --bf-control-h-sm: 24px;
      --bf-control-radius: 8px;
      --bf-btn-radius: 8px;
      --bf-badge-radius: 9999px;
      --bf-badge-size: 10px;
      --bf-input-bg: color-mix(in oklab, var(--input) 20%, transparent);
      --bf-input-border: var(--input);
    }
    .style-luma {
      --bf-font: "Figtree", "Segoe UI", "Noto Sans SC", sans-serif;
      --bf-text-size: 14px;
      --bf-card-radius: 26px;
      --bf-card-pad: 24px;
      --bf-card-shadow: 0 4px 12px -2px rgb(0 0 0 / 0.12), 0 0 0 1px color-mix(in oklab, var(--foreground) 7%, transparent);
      --bf-control-h: 36px;
      --bf-control-h-sm: 32px;
      --bf-control-radius: 22px;
      --bf-btn-radius: 9999px;
      --bf-badge-radius: 22px;
      --bf-badge-size: 12px;
      --bf-input-bg: color-mix(in oklab, var(--input) 50%, transparent);
      --bf-input-border: transparent;
    }
    .style-rhea {
      --bf-font: "Inter", "Segoe UI", "Noto Sans SC", sans-serif;
      --bf-text-size: 14px;
      --bf-card-radius: 24px;
      --bf-card-pad: 20px;
      --bf-card-shadow: 0 1px 3px 0 rgb(0 0 0 / 0.08), 0 0 0 1px color-mix(in oklab, var(--foreground) 7%, transparent);
      --bf-control-h: 32px;
      --bf-control-h-sm: 28px;
      --bf-control-radius: 18px;
      --bf-btn-radius: 18px;
      --bf-badge-radius: 18px;
      --bf-badge-size: 12px;
      --bf-input-bg: color-mix(in oklab, var(--input) 50%, transparent);
      --bf-input-border: transparent;
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--background);
      color: var(--foreground);
      font-family: var(--bf-font, var(--font-sans));
      font-size: var(--bf-text-size, 14px);
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    /* Matrix host shell */
    .matrix-header {
      padding: 16px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--card);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .matrix-title { font-size: 16px; font-weight: 600; margin: 0; }
    .matrix-caveat {
      margin: 12px 20px 0;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--muted);
      color: var(--muted-foreground);
      font-size: 12px;
    }
    .matrix-filters {
      padding: 12px 20px;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      border-bottom: 1px solid var(--border);
    }
    .matrix-grid {
      padding: 20px;
      display: flex;
      flex-wrap: wrap;
      gap: 20px;
      align-items: flex-start;
    }
    .matrix-cell {
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      background: var(--background);
    }
    .matrix-cell-label {
      padding: 6px 12px;
      font-family: var(--font-mono);
      font-size: 11px;
      background: var(--muted);
      color: var(--muted-foreground);
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
    }

    /* BoomFlow AppContent outer gutter = 12px (p-3) */
    .bf-viewport {
      padding: 12px;
      background: var(--background);
      color: var(--foreground);
      font-family: var(--bf-font, var(--font-sans));
      font-size: var(--bf-text-size, 14px);
    }

    .bf-layout-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 12px;
    }
    .bf-viewport[data-wide="true"] .bf-layout-grid {
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
      align-items: start;
    }

    .bf-card {
      background: var(--card);
      color: var(--card-foreground);
      border-radius: var(--bf-card-radius);
      box-shadow: var(--bf-card-shadow);
      padding: var(--bf-card-pad);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .bf-card-header { display: flex; flex-direction: column; gap: 4px; }
    .bf-card-title { font-weight: 600; font-size: 1.08em; margin: 0; }
    .bf-card-desc { color: var(--muted-foreground); font-size: 0.88em; margin: 0; }
    .bf-badge-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    .bf-badge {
      display: inline-flex;
      align-items: center;
      height: 20px;
      padding: 0 8px;
      border-radius: var(--bf-badge-radius);
      font-size: var(--bf-badge-size);
      font-weight: 500;
      border: 1px solid transparent;
      white-space: nowrap;
    }
    .bf-badge-default { background: var(--primary); color: var(--primary-foreground); }
    .bf-badge-secondary { background: var(--secondary); color: var(--secondary-foreground); }
    .bf-badge-outline { background: transparent; color: var(--foreground); border-color: var(--border); }

    .bf-field-group { display: flex; flex-direction: column; gap: 12px; }
    .bf-field { display: flex; flex-direction: column; gap: 5px; }
    .bf-label { font-weight: 500; font-size: 0.92em; display: flex; align-items: center; gap: 4px; }
    .bf-required { color: var(--destructive); }
    .bf-help { color: var(--muted-foreground); font-size: 0.82em; }
    .bf-input, .bf-select {
      width: 100%;
      height: var(--bf-control-h);
      padding: 0 10px;
      border-radius: var(--bf-control-radius);
      border: 1px solid var(--bf-input-border);
      background: var(--bf-input-bg);
      color: var(--foreground);
      font-family: inherit;
      font-size: inherit;
    }
    .bf-input-row { display: flex; gap: 6px; align-items: center; }
    .bf-input-row .bf-input { flex: 1; min-width: 0; }
    .bf-unit-select { width: 84px; flex-shrink: 0; }

    .bf-toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-radius: var(--bf-control-radius);
      border: 1px solid var(--border);
      background: color-mix(in oklab, var(--muted) 40%, transparent);
    }
    .bf-switch {
      width: 36px;
      height: 20px;
      border-radius: 9999px;
      background: var(--primary);
      position: relative;
      flex-shrink: 0;
    }
    .bf-switch[data-checked="false"] { background: var(--input); }
    .bf-switch::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 18px;
      width: 16px;
      height: 16px;
      border-radius: 9999px;
      background: var(--background);
    }
    .bf-switch[data-checked="false"]::after { left: 2px; }

    .bf-radio-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
    .bf-radio-card {
      padding: 10px 12px;
      border-radius: var(--bf-control-radius);
      border: 1px solid var(--border);
      background: var(--card);
    }
    .bf-radio-card[data-selected="true"] {
      border-color: var(--primary);
      box-shadow: 0 0 0 1px var(--primary);
      background: color-mix(in oklab, var(--primary) 6%, var(--card));
    }

    .bf-actions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
      padding-top: 8px;
      border-top: 1px solid var(--border);
    }
    .bf-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: var(--bf-control-h-sm);
      padding: 0 12px;
      border-radius: var(--bf-btn-radius);
      font-family: inherit;
      font-size: 0.9em;
      font-weight: 500;
      border: 1px solid transparent;
      cursor: pointer;
    }
    .bf-btn-primary { background: var(--primary); color: var(--primary-foreground); }
    .bf-btn-outline { background: transparent; color: var(--foreground); border-color: var(--border); }

    .bf-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.88em;
    }
    .bf-table th, .bf-table td {
      text-align: left;
      padding: 6px 8px;
      border-bottom: 1px solid var(--border);
    }
    .bf-table th { color: var(--muted-foreground); font-weight: 500; }

    .bf-kv { display: grid; grid-template-columns: auto 1fr; gap: 6px 12px; font-size: 0.88em; }
    .bf-kv dt { color: var(--muted-foreground); }
    .bf-kv dd { margin: 0; font-family: var(--font-mono); text-align: right; }

    .bf-log {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 10px;
      border-radius: var(--bf-control-radius);
      background: var(--muted);
      color: var(--muted-foreground);
      white-space: pre-wrap;
    }

    .bf-webui-shell { display: flex; flex-direction: column; gap: 10px; flex: 1; min-height: 0; }
    .bf-webui-toolbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 6px; flex-shrink: 0; }
    .bf-webui-frame-wrap {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      border: 1px solid var(--border);
      border-radius: var(--bf-card-radius);
      overflow: hidden;
      background: var(--card);
    }
    .bf-webui-iframe {
      display: block;
      width: 100%;
      flex: 1;
      min-height: 360px;
      height: clamp(640px, 72vh, 920px);
      border: 0;
      background: var(--background);
    }
    body.bf-single-mode,
    body.bf-single-mode #root {
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    body.bf-single-mode .bf-viewport {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 100vh;
      box-sizing: border-box;
    }
    body.bf-single-mode .bf-webui-iframe {
      height: 100%;
      min-height: calc(100vh - 76px);
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script id="bfpm-preview-data" type="application/json">__PREVIEW_PAYLOAD_JSON__</script>
  <script>
    (function () {
      const SYNCED_CSS_VARS = [
        "--background", "--foreground", "--card", "--card-foreground",
        "--popover", "--popover-foreground", "--primary", "--primary-foreground",
        "--secondary", "--secondary-foreground", "--muted", "--muted-foreground",
        "--accent", "--accent-foreground", "--destructive", "--border",
        "--input", "--ring", "--radius"
      ];

      const data = JSON.parse(document.getElementById("bfpm-preview-data").textContent || "{}");
      const params = new URLSearchParams(window.location.search);
      const isSingle = params.get("single") === "1";

      function pickText(v, fallback) {
        if (typeof v === "string") return v;
        if (v && typeof v === "object") {
          return v.en || v.zh || fallback || "";
        }
        return fallback || "";
      }

      function el(tag, attrs, children) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (v === null || v === undefined) continue;
            if (k === "className") node.className = v;
            else if (k === "textContent") node.textContent = v;
            else if (k.startsWith("data-")) node.setAttribute(k, String(v));
            else node.setAttribute(k, String(v));
          }
        }
        if (Array.isArray(children)) {
          for (const ch of children) {
            if (ch === null || ch === undefined) continue;
            node.appendChild(typeof ch === "string" ? document.createTextNode(ch) : ch);
          }
        }
        return node;
      }

      function snapshotThemeVars(scopeEl, style, mode) {
        const computed = window.getComputedStyle(scopeEl);
        const vars = {};
        for (const name of SYNCED_CSS_VARS) {
          const val = computed.getPropertyValue(name).trim();
          if (val) vars[name] = val;
        }
        return { mode, styleClass: "style-" + style, vars };
      }

      function attachMockHostBridge(iframe, surface, scopeEl, style, mode, statusBadge) {
        const channelToken = "mock-channel-" + style + "-" + mode;
        const mountGeneration = 1;
        const mockStorage = Object.create(null);

        function postInit() {
          if (!iframe.contentWindow) return;
          iframe.contentWindow.postMessage({
            type: "bf:init",
            channelToken,
            mountGeneration,
            pluginId: data.plugin.id,
            pluginVersion: data.plugin.version,
            surfaceId: surface.id,
            mockHost: true,
            theme: snapshotThemeVars(scopeEl, style, mode)
          }, "*");
        }

        function postTheme() {
          if (!iframe.contentWindow) return;
          iframe.contentWindow.postMessage({
            type: "bf:theme",
            channelToken,
            mountGeneration,
            theme: snapshotThemeVars(scopeEl, style, mode)
          }, "*");
        }

        iframe.addEventListener("load", function () {
          postInit();
          postTheme();
          if (statusBadge) statusBadge.textContent = "Mock Host Ready";
        });

        window.addEventListener("message", function (event) {
          if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
          const msg = event.data;
          if (!msg || typeof msg !== "object") return;

          if (msg.type === "bf:request-init") {
            postInit();
            return;
          }
          if (msg.channelToken !== channelToken || msg.mountGeneration !== mountGeneration) {
            return;
          }
          if (msg.type === "bf:ready") {
            if (statusBadge) statusBadge.textContent = "SDK Handshake OK";
            postTheme();
            return;
          }
          if (msg.type === "bf:rpc" && typeof msg.reqId === "string" && typeof msg.method === "string") {
            let ok = true;
            let result = null;
            let error = null;
            const p = msg.params || {};
            if (msg.method === "bf.host.info") {
              result = {
                pluginId: data.plugin.id,
                pluginVersion: data.plugin.version,
                surfaceId: surface.id,
                hostVersion: "preview-mock",
                capabilities: [
                  "ui.webui.iframe.v1",
                  "webui.sandbox.v1",
                  "sdk.storage.v1",
                  "sdk.net_proxy.v1",
                  "sdk.command.invoke.v1",
                  "sdk.hotkey.v1",
                  "ir.board.v1",
                  "ir.schematic.v1",
                  "sandbox.quickjs.v1",
                  "allegro.native.skill",
                  "capture.native.tcl"
                ]
              };
            } else if (msg.method === "bf.storage.get") {
              result = Object.prototype.hasOwnProperty.call(mockStorage, p.key) ? mockStorage[p.key] : null;
            } else if (msg.method === "bf.storage.set") {
              mockStorage[String(p.key || "")] = p.value;
              result = true;
            } else if (msg.method === "bf.storage.delete") {
              delete mockStorage[String(p.key || "")];
              result = true;
            } else if (msg.method === "bf.storage.list") {
              result = Object.keys(mockStorage);
            } else if (msg.method === "bf.ir.getBoard") {
              result = { irVersion: 1, units: "mil", accuracy: 2, designMeta: { boardName: "preview.brd" }, components: [], nets: [], complete: true };
            } else if (msg.method === "bf.ir.getSchematic") {
              result = { irVersion: 1, dsnPath: "preview.dsn", rootSchematic: "SCHEMATIC1", pages: [], parts: [], complete: true };
            } else if (msg.method === "bf.command.plan") {
              result = { planId: "mock_plan_1", hasWrites: false, operations: [], previewRows: [], report: { mockHost: true } };
            } else if (msg.method === "bf.command.invoke") {
              result = {
                operationId: (typeof p.operationId === "string" && p.operationId) ? p.operationId : "mock_op_1",
                requestId: "mock_req_1",
                status: "committed",
                response: { mockHost: true, commandId: p.commandId || "", args: p.args || {} },
                sessionBlocked: false
              };
            } else if (msg.method === "bf.command.requestApply") {
              result = { approved: true, status: "committed", result: { planId: p.planId || "mock_plan_1", appliedCount: 1, failedCount: 0 } };
            } else if (msg.method === "bf.command.cancel") {
              result = { cancelled: true, cancelledCount: 1, requestIds: [] };
            } else if (msg.method === "bf.view.highlight") {
              result = { operationId: "mock_hl_1", status: "committed", appliedCount: 1, failedCount: 0 };
            } else if (msg.method === "bf.eda.getSessions") {
              result = { allegroReady: true, captureReady: true, sessions: [] };
            } else if (msg.method === "bf.dialog.openFile") {
              result = { canceled: true, files: [] };
            } else if (msg.method === "bf.dialog.saveFile") {
              result = { canceled: false, path: "mock:/" + (p.defaultName || "export.txt"), bytesWritten: String(p.content || "").length };
            } else if (msg.method === "bf.fs.listDir") {
              result = { entries: [] };
            } else if (msg.method === "bf.fs.stat") {
              result = { exists: false, isFile: false, isDir: false, sizeBytes: 0, scopedPath: String(p.path || "") };
            } else if (msg.method === "bf.fs.readText") {
              ok = false;
              error = { code: "FS_FILE_NOT_FOUND", message: "No mock file in bfpm preview.", detail: String(p.path || "") };
            } else if (msg.method === "bf.fs.writeText") {
              result = { scopedPath: String(p.path || ""), resolvedPath: String(p.path || ""), bytesWritten: String(p.content || "").length };
            } else if (msg.method === "bf.clipboard.readText") {
              result = { text: "" };
            } else if (msg.method === "bf.clipboard.writeText") {
              result = { ok: true, bytesWritten: String(p.text || "").length };
            } else if (msg.method === "bf.ui.toast") {
              result = { shown: true };
            } else if (msg.method === "bf.host.openExternal") {
              result = { opened: true, url: String(p.url || "") };
            } else if (msg.method === "bf.host.revealInExplorer") {
              result = { revealed: true, path: String(p.path || "") };
            } else if (msg.method === "bf.pick.start") {
              result = { pickId: "mock_pick_1", status: "picking", sessionId: "allegro_mock_1", documentEpoch: 1, mode: String(p.mode || "symbol") };
            } else if (msg.method === "bf.pick.cancel") {
              result = { cancelled: true, pickId: String(p.pickId || "") };
            } else if (msg.method === "bf.hotkey.sync") {
              const binds = Array.isArray(p.bindings) ? p.bindings : [];
              result = { active: p.enabled === true && binds.length > 0, supported: true, paused: false, scope: String(p.scope || "cadence"), includeBoomflow: p.includeBoomflow !== false, boundCount: binds.length, bindings: binds, conflicts: [], warning: null };
            } else if (msg.method === "bf.hotkey.clear") {
              result = { active: false, supported: true, paused: false, scope: "cadence", includeBoomflow: true, boundCount: 0, bindings: [], conflicts: [], warning: null };
            } else if (msg.method === "bf.hotkey.setPaused") {
              result = { active: false, supported: true, paused: Boolean(p.paused), scope: "cadence", includeBoomflow: true, boundCount: 0, bindings: [], conflicts: [], warning: null };
            } else if (msg.method === "bf.hotkey.status") {
              result = { active: false, supported: true, paused: false, scope: "cadence", includeBoomflow: true, boundCount: 0, bindings: [], conflicts: [], warning: null };
            } else if (msg.method === "bf.log") {
              result = true;
            } else if (msg.method === "bf.net.fetch") {
              ok = false;
              error = { code: "MOCK_HOST_NETWORK_DISABLED", message: "Network proxy is disabled in offline bfpm preview.", detail: "" };
            } else {
              ok = false;
              error = { code: "MOCK_HOST_UNSUPPORTED_METHOD", message: "Unsupported mock RPC method: " + msg.method, detail: "" };
            }
            iframe.contentWindow.postMessage({
              type: "bf:rpc:resp",
              reqId: msg.reqId,
              channelToken,
              mountGeneration,
              ok,
              result,
              error
            }, "*");
          }
        });
      }

      function renderField(field) {
        const labelText = pickText(field.label, field.key);
        const descText = field.description ? pickText(field.description, "") : "";
        const phText = field.placeholder ? pickText(field.placeholder, "") : "";
        const wrap = el("div", { className: "bf-field" });

        if (field.type === "toggle") {
          const checked = Boolean(field.default);
          wrap.appendChild(el("div", { className: "bf-toggle-row" }, [
            el("div", null, [
              el("div", { className: "bf-label", textContent: labelText }),
              descText ? el("div", { className: "bf-help", textContent: descText }) : null
            ]),
            el("div", { className: "bf-switch", "data-checked": checked ? "true" : "false" })
          ]));
          return wrap;
        }

        const labelNode = el("label", { className: "bf-label" }, [
          labelText,
          field.required ? el("span", { className: "bf-required", textContent: "*" }) : null
        ]);
        wrap.appendChild(labelNode);

        if (field.type === "radio-card") {
          const grid = el("div", { className: "bf-radio-grid" });
          const defVal = field.default !== undefined ? String(field.default) : "";
          (field.options || []).forEach(function (opt, idx) {
            const selected = defVal ? opt.value === defVal : idx === 0;
            grid.appendChild(el("div", { className: "bf-radio-card", "data-selected": selected ? "true" : "false" }, [
              el("div", { style: "font-weight:500", textContent: pickText(opt.label, opt.value) }),
              opt.description ? el("div", { className: "bf-help", textContent: pickText(opt.description, "") }) : null
            ]));
          });
          wrap.appendChild(grid);
        } else if (field.type === "select" || field.type === "layer-picker" || field.type === "net-picker" || field.type === "refdes-picker" || field.type === "subclass-picker" || field.type === "capture-page-picker") {
          const sel = el("select", { className: "bf-select" });
          const opts = (field.options && field.options.length > 0)
            ? field.options
            : [{ value: "sample", label: "[" + field.type + ": TOP / sample]" }];
          opts.forEach(function (opt) {
            sel.appendChild(el("option", { value: opt.value, textContent: pickText(opt.label, opt.value) }));
          });
          wrap.appendChild(sel);
        } else if (field.type === "number-unit") {
          const defObj = (field.default && typeof field.default === "object") ? field.default : {};
          const numVal = defObj.value !== undefined ? String(defObj.value) : "10";
          const unitVal = defObj.unit || field.defaultUnit || ((field.units && field.units[0]) || "mil");
          const unitSel = el("select", { className: "bf-select bf-unit-select" });
          (field.units && field.units.length ? field.units : ["mil", "mm"]).forEach(function (u) {
            const o = el("option", { value: u, textContent: u });
            if (u === unitVal) o.selected = true;
            unitSel.appendChild(o);
          });
          wrap.appendChild(el("div", { className: "bf-input-row" }, [
            el("input", { className: "bf-input", type: "number", value: numVal }),
            unitSel
          ]));
        } else if (field.type === "pick-in-canvas" || field.type === "file") {
          wrap.appendChild(el("div", { className: "bf-input-row" }, [
            el("input", { className: "bf-input", type: "text", value: phText || (field.type === "file" ? "No file selected" : "Click to pick in EDA canvas"), readonly: "readonly" }),
            el("button", { className: "bf-btn bf-btn-outline", type: "button", textContent: field.type === "file" ? "Browse" : "Pick" })
          ]));
        } else {
          const val = field.default !== undefined && field.default !== null ? String(field.default) : "";
          wrap.appendChild(el("input", {
            className: "bf-input",
            type: field.type === "number" ? "number" : "text",
            value: val,
            placeholder: phText
          }));
        }

        if (descText) {
          wrap.appendChild(el("div", { className: "bf-help", textContent: descText }));
        }
        return wrap;
      }

      function renderResultView(rv) {
        const card = el("section", { className: "bf-card" }, [
          el("div", { className: "bf-card-header" }, [
            el("h3", { className: "bf-card-title", textContent: pickText(rv.title, rv.id) }),
            el("p", { className: "bf-card-desc", textContent: "Result View: " + rv.type + (rv.dataKey ? " (" + rv.dataKey + ")" : "") })
          ])
        ]);

        if (rv.type === "result-table") {
          const cols = (rv.columns && rv.columns.length)
            ? rv.columns
            : [{ key: "refdes", label: "Refdes" }, { key: "status", label: "Status" }];
          const thead = el("thead", null, [
            el("tr", null, cols.map(function (c) { return el("th", { textContent: pickText(c.label, c.key) }); }))
          ]);
          const tbody = el("tbody", null, [
            el("tr", null, cols.map(function (c, i) { return el("td", { textContent: i === 0 ? "R1" : "Preview sample" }); })),
            el("tr", null, cols.map(function (c, i) { return el("td", { textContent: i === 0 ? "C12" : "Preview sample" }); }))
          ]);
          card.appendChild(el("table", { className: "bf-table" }, [thead, tbody]));
        } else if (rv.type === "plan-diff-card") {
          card.appendChild(el("dl", { className: "bf-kv" }, [
            el("dt", { textContent: "Proposed Ops" }), el("dd", { textContent: "2 (preview)" }),
            el("dt", { textContent: "Pre-Write Backup" }), el("dd", { textContent: "on_first_write" }),
            el("dt", { textContent: "Plan Status" }), el("dd", { textContent: "Awaiting Host Confirm" })
          ]));
        } else if (rv.type === "key-value") {
          card.appendChild(el("dl", { className: "bf-kv" }, [
            el("dt", { textContent: "matched" }), el("dd", { textContent: "12" }),
            el("dt", { textContent: "warnings" }), el("dd", { textContent: "0" })
          ]));
        } else {
          card.appendChild(el("div", { className: "bf-log", textContent: "[info] Preview harness ready for " + data.plugin.id + "\n[info] Waiting for live BoomFlow execution." }));
        }
        return card;
      }

      function renderSurfaceViewport(style, mode, width) {
        const viewport = el("div", {
          className: "bf-viewport style-" + style + (mode === "dark" ? " dark theme-dark" : " theme-light"),
          "data-wide": width >= 768 ? "true" : "false",
          style: "width:" + width + "px;"
        });

        const cmdMap = data.commands || {};

        (data.surfaces || []).forEach(function (surface) {
          if (surface.renderer === "declarative" && surface.formSpec) {
            const spec = surface.formSpec;
            const cmd = cmdMap[spec.commandId] || {};
            const grid = el("div", { className: "bf-layout-grid" });

            const formCard = el("section", { className: "bf-card" }, [
              el("div", { className: "bf-card-header" }, [
                el("h2", { className: "bf-card-title", textContent: pickText(spec.title, data.plugin.displayName) }),
                spec.description ? el("p", { className: "bf-card-desc", textContent: pickText(spec.description, "") }) : null,
                el("div", { className: "bf-badge-row" }, [
                  el("span", { className: "bf-badge bf-badge-default", textContent: data.plugin.id }),
                  el("span", { className: "bf-badge bf-badge-secondary", textContent: "v" + data.plugin.version }),
                  el("span", { className: "bf-badge bf-badge-outline", textContent: style + " / " + mode + " / " + width + "px" }),
                  cmd.execution ? el("span", { className: "bf-badge bf-badge-outline", textContent: cmd.execution + ":" + (cmd.runtime || "quickjs") }) : null
                ])
              ])
            ]);

            const fieldsBox = el("div", { className: "bf-field-group" });
            (spec.fields || []).forEach(function (f) {
              fieldsBox.appendChild(renderField(f));
            });
            formCard.appendChild(fieldsBox);

            formCard.appendChild(el("div", { className: "bf-actions" }, [
              el("button", { className: "bf-btn bf-btn-outline", type: "button", textContent: "Export Draft" }),
              el("button", { className: "bf-btn bf-btn-primary", type: "button", textContent: pickText(spec.submitLabel, "Run") })
            ]));

            grid.appendChild(formCard);

            const resultsCol = el("div", { className: "bf-field-group" });
            const rvs = (spec.resultViews && spec.resultViews.length)
              ? spec.resultViews
              : [{ id: "summary", type: "key-value", title: "Output Preview" }];
            rvs.forEach(function (rv) {
              resultsCol.appendChild(renderResultView(rv));
            });
            grid.appendChild(resultsCol);
            viewport.appendChild(grid);
          } else if (surface.renderer === "webui") {
            const statusBadge = el("span", { className: "bf-badge bf-badge-outline", textContent: "Mounting Mock Host..." });
            const shell = el("section", { className: "bf-webui-shell" }, [
              el("div", { className: "bf-webui-toolbar" }, [
                el("div", { className: "bf-badge-row" }, [
                  el("span", { className: "bf-badge bf-badge-default", textContent: data.plugin.id }),
                  el("span", { className: "bf-badge bf-badge-secondary", textContent: "WebUI Mock Host" }),
                  statusBadge,
                  el("span", { className: "bf-badge bf-badge-outline", textContent: style + " / " + mode + " / " + width + "px" })
                ])
              ])
            ]);

            const iframe = el("iframe", {
              className: "bf-webui-iframe",
              title: data.plugin.id + " (" + surface.id + ")",
              src: surface.webuiRelUrl || "./ui/index.html",
              sandbox: "allow-scripts",
              referrerpolicy: "no-referrer"
            });

            shell.appendChild(el("div", { className: "bf-webui-frame-wrap" }, [iframe]));
            viewport.appendChild(shell);
            attachMockHostBridge(iframe, surface, viewport, style, mode, statusBadge);
          }
        });

        return viewport;
      }

      const root = document.getElementById("root");
      if (isSingle) {
        const style = params.get("style") || (data.styles && data.styles[0]) || "nova";
        const mode = params.get("mode") || (data.modes && data.modes[0]) || "light";
        const width = parseInt(params.get("width") || "400", 10) || 400;
        document.documentElement.className = "style-" + style + (mode === "dark" ? " dark" : "");
        document.body.classList.add("bf-single-mode");
        root.appendChild(renderSurfaceViewport(style, mode, width));
      } else {
        document.documentElement.className = "style-nova";
        root.appendChild(el("header", { className: "matrix-header" }, [
          el("div", null, [
            el("h1", { className: "matrix-title", textContent: "BoomFlow Plugin Preview Matrix — " + data.plugin.id + " v" + data.plugin.version }),
            el("div", { className: "bf-help", textContent: (data.styles || []).length + " styles x " + (data.modes || []).length + " modes x " + (data.widths || []).length + " widths" })
          ]),
          el("div", { className: "bf-badge-row" }, [
            el("span", { className: "bf-badge bf-badge-secondary", textContent: "bfpm preview" }),
            el("span", { className: "bf-badge bf-badge-outline", textContent: "Pure shadcn 7-Style Matrix" })
          ])
        ]));
        root.appendChild(el("div", { className: "matrix-caveat", textContent: "Isolation Caveat: " + data.isolationCaveat }));

        const grid = el("main", { className: "matrix-grid" });
        (data.styles || []).forEach(function (style) {
          (data.modes || []).forEach(function (mode) {
            (data.widths || []).forEach(function (width) {
              const cell = el("div", { className: "matrix-cell" }, [
                el("div", { className: "matrix-cell-label" }, [
                  el("span", { textContent: style + " / " + mode }),
                  el("span", { textContent: width + "px" })
                ]),
                renderSurfaceViewport(style, mode, width)
              ]);
              grid.appendChild(cell);
            });
          });
        });
        root.appendChild(grid);
      }
    })();
  </script>
</body>
</html>
"#;
