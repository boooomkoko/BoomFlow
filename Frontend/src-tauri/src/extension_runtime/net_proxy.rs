//! SSRF-safe network proxy (`bf.net.fetch`) for isolated WebUI plugins.
//!
//! Security invariants:
//! - Requires an explicit `permissions.network.domains` allowlist in the plugin manifest;
//!   broad wildcards (`*`, `*.*`, single-label `*.com`) are rejected (`NETWORK_DOMAIN_NOT_ALLOWED`).
//! - Allows ONLY `https://` URLs (rejects `http://`, `file://`, `ipc://`, `tauri://`, etc.,
//!   with an explicit `#[cfg(test)]` override for local mock server testing).
//! - Resolves DNS via `std::net::ToSocketAddrs` and rejects EVERY resolved IP that is loopback,
//!   RFC1918 private, link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), ULA (`fc00::/7`),
//!   unspecified, broadcast, multicast, CGNAT, or IPv4-mapped blocked IPv6 (`NETWORK_SSRF_BLOCKED`).
//! - Pins the validated resolved socket addresses per hop via `resolve_to_addrs` to defeat DNS rebinding.
//! - Disables automatic redirects (`Policy::none()`) and manually follows up to 3 hops,
//!   re-validating scheme + domain allowlist + DNS/IP SSRF guard on EVERY hop.
//! - Caps response body at 2 MiB and strips sensitive / hop-by-hop request headers.

use std::{
    collections::BTreeMap,
    io::Read,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs},
    str::FromStr,
    time::Duration,
};

use reqwest::{
    blocking::Client,
    header::{HeaderMap, HeaderName, HeaderValue},
    Method, Url,
};
use serde::{Deserialize, Serialize};

use crate::error::{CommandError, CommandResult};

use super::registry::InstalledPluginRecord;

pub const MAX_NET_PROXY_RESPONSE_BYTES: usize = 2 * 1024 * 1024; // 2 MiB
pub const MAX_NET_PROXY_REQUEST_BODY_BYTES: usize = 512 * 1024; // 512 KiB
pub const MAX_NET_PROXY_REDIRECTS: usize = 3;
pub const DEFAULT_NET_PROXY_TIMEOUT_MS: u64 = 10_000;
pub const MAX_NET_PROXY_TIMEOUT_MS: u64 = 30_000;

const STRIPPED_REQUEST_HEADERS: &[&str] = &[
    "host",
    "cookie",
    "authorization",
    "proxy-authorization",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "proxy-connection",
    "content-length",
    "origin",
    "referer",
    "x-forwarded-for",
    "x-real-ip",
    "forwarded",
];

fn default_get_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetProxyRequest {
    pub url: String,
    #[serde(default = "default_get_method")]
    pub method: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetProxyResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body_text: String,
    pub byte_len: usize,
    pub final_url: String,
}

#[derive(Debug, Clone, Copy, Default)]
struct ProxySecurityOverrides {
    allow_http_scheme: bool,
    allow_loopback_ip: bool,
}

/// Executes an SSRF-safe, domain-allowlisted HTTPS fetch on behalf of an installed plugin.
pub fn proxied_fetch(
    record: &InstalledPluginRecord,
    req: &NetProxyRequest,
) -> CommandResult<NetProxyResponse> {
    proxied_fetch_internal(record, req, ProxySecurityOverrides::default())
}

/// Test-only helper allowing local loopback HTTP mock servers to exercise redirect re-validation,
/// header stripping, and response size caps without touching the public internet.
#[cfg(test)]
pub fn proxied_fetch_for_test(
    record: &InstalledPluginRecord,
    req: &NetProxyRequest,
    allow_http_scheme: bool,
    allow_loopback_ip: bool,
) -> CommandResult<NetProxyResponse> {
    proxied_fetch_internal(
        record,
        req,
        ProxySecurityOverrides {
            allow_http_scheme,
            allow_loopback_ip,
        },
    )
}

fn proxied_fetch_internal(
    record: &InstalledPluginRecord,
    req: &NetProxyRequest,
    overrides: ProxySecurityOverrides,
) -> CommandResult<NetProxyResponse> {

    let allowed_domains = extract_allowed_domains(record)?;
    let mut current_method = parse_allowed_method(&req.method)?;

    if let Some(ref body) = req.body {
        if body.len() > MAX_NET_PROXY_REQUEST_BODY_BYTES {
            return Err(CommandError::new(
                "NETWORK_REQUEST_TOO_LARGE",
                "Network proxy request body exceeds 512 KiB limit.",
                format!(
                    "bytes={} max={}",
                    body.len(),
                    MAX_NET_PROXY_REQUEST_BODY_BYTES
                ),
            ));
        }
    }

    let clean_headers = sanitize_request_headers(&req.headers)?;
    let timeout = Duration::from_millis(
        req.timeout_ms
            .unwrap_or(DEFAULT_NET_PROXY_TIMEOUT_MS)
            .clamp(500, MAX_NET_PROXY_TIMEOUT_MS),
    );

    let mut current_url = Url::parse(req.url.trim()).map_err(|err| {
        CommandError::new(
            "NETWORK_INVALID_URL",
            "Invalid URL passed to bf.net.fetch.",
            err.to_string(),
        )
    })?;
    let mut current_body = req.body.clone();

    for hop in 0..=MAX_NET_PROXY_REDIRECTS {
        let (host, resolved_addrs) =
            validate_hop_url(&current_url, &allowed_domains, overrides)?;

        let mut client_builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(timeout.min(Duration::from_secs(10)))
            .timeout(timeout)
            .user_agent(concat!("BoomFlow-PluginProxy/", env!("CARGO_PKG_VERSION")));

        // Pin validated resolved socket addresses for DNS hostnames to block DNS rebinding.
        if host.parse::<IpAddr>().is_err() {
            client_builder = client_builder.resolve_to_addrs(&host, &resolved_addrs);
        }

        let client = client_builder.build().map_err(|err| {
            CommandError::new(
                "NETWORK_CLIENT_FAILED",
                "Failed to build SSRF-safe HTTP client.",
                err.to_string(),
            )
        })?;

        let mut rb = client
            .request(current_method.clone(), current_url.clone())
            .headers(clean_headers.clone());
        if let Some(ref b) = current_body {
            if !matches!(current_method, Method::GET | Method::HEAD) {
                rb = rb.body(b.clone());
            }
        }

        let resp = rb.send().map_err(|err| {
            CommandError::new(
                "NETWORK_FETCH_FAILED",
                "Proxied network request failed.",
                err.to_string(),
            )
        })?;

        let status = resp.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    CommandError::new(
                        "NETWORK_REDIRECT_INVALID",
                        "Redirect response was missing a valid Location header.",
                        format!("status={}", status.as_u16()),
                    )
                })?;

            if hop >= MAX_NET_PROXY_REDIRECTS {
                return Err(CommandError::new(
                    "NETWORK_TOO_MANY_REDIRECTS",
                    "Exceeded maximum allowed redirect hops (3).",
                    current_url.to_string(),
                ));
            }

            current_url = current_url.join(loc).map_err(|err| {
                CommandError::new(
                    "NETWORK_REDIRECT_INVALID",
                    "Failed to resolve redirect Location URL.",
                    err.to_string(),
                )
            })?;

            if matches!(status.as_u16(), 301 | 302 | 303)
                && !matches!(current_method, Method::GET | Method::HEAD)
            {
                current_method = Method::GET;
                current_body = None;
            }
            continue;
        }

        let mut resp_headers = BTreeMap::new();
        for (name, val) in resp.headers() {
            let key_lower = name.as_str().to_ascii_lowercase();
            if key_lower == "set-cookie" || key_lower == "set-cookie2" {
                continue;
            }
            if let Ok(v) = val.to_str() {
                resp_headers.insert(key_lower, v.to_string());
            }
        }

        let mut buf = Vec::new();
        let mut limited = resp.take((MAX_NET_PROXY_RESPONSE_BYTES as u64).saturating_add(1));
        limited.read_to_end(&mut buf).map_err(|err| {
            CommandError::new(
                "NETWORK_READ_FAILED",
                "Failed to read proxied network response body.",
                err.to_string(),
            )
        })?;
        if buf.len() > MAX_NET_PROXY_RESPONSE_BYTES {
            return Err(CommandError::new(
                "NETWORK_RESPONSE_TOO_LARGE",
                "Proxied network response exceeds 2 MiB limit.",
                format!("limitBytes={}", MAX_NET_PROXY_RESPONSE_BYTES),
            ));
        }

        let byte_len = buf.len();
        let body_text = String::from_utf8_lossy(&buf).into_owned();
        return Ok(NetProxyResponse {
            status: status.as_u16(),
            headers: resp_headers,
            body_text,
            byte_len,
            final_url: current_url.to_string(),
        });
    }

    Err(CommandError::new(
        "NETWORK_TOO_MANY_REDIRECTS",
        "Exceeded maximum allowed redirect hops (3).",
        current_url.to_string(),
    ))
}

fn extract_allowed_domains(record: &InstalledPluginRecord) -> CommandResult<Vec<String>> {
    let grant = record.manifest.permissions.network.as_ref().ok_or_else(|| {
        CommandError::new(
            "NETWORK_DOMAIN_NOT_ALLOWED",
            "Plugin does not declare network permission.",
            record.plugin_id.clone(),
        )
    })?;
    if !grant.is_granted() {
        return Err(CommandError::new(
            "NETWORK_DOMAIN_NOT_ALLOWED",
            "Plugin network permission is explicitly disabled.",
            record.plugin_id.clone(),
        ));
    }
    let domains = grant.domains().ok_or_else(|| {
        CommandError::new(
            "NETWORK_DOMAIN_NOT_ALLOWED",
            "Plugin network permission must declare an explicit domains allowlist.",
            record.plugin_id.clone(),
        )
    })?;
    let mut validated = Vec::new();
    for raw in domains {
        let cleaned = raw.trim().trim_end_matches('.').to_ascii_lowercase();
        if cleaned.is_empty()
            || cleaned == "*"
            || cleaned == "*.*"
            || cleaned.contains('/')
            || cleaned.contains(':')
            || cleaned.contains('@')
            || cleaned.contains(' ')
        {
            return Err(CommandError::new(
                "NETWORK_DOMAIN_NOT_ALLOWED",
                "Broad wildcard or malformed domain pattern is forbidden in permissions.network.domains.",
                raw.clone(),
            ));
        }
        if let Some(suffix) = cleaned.strip_prefix("*.") {
            // Require at least two labels after `*.` (e.g. `*.example.com`, never `*.com` or `*.`).
            if suffix.is_empty() || !suffix.contains('.') || suffix.contains('*') {
                return Err(CommandError::new(
                    "NETWORK_DOMAIN_NOT_ALLOWED",
                    "Wildcard domain pattern must scope at least a registrable domain (e.g. '*.example.com').",
                    raw.clone(),
                ));
            }
        } else if cleaned.contains('*') {
            return Err(CommandError::new(
                "NETWORK_DOMAIN_NOT_ALLOWED",
                "Unsupported wildcard syntax in permissions.network.domains.",
                raw.clone(),
            ));
        }
        validated.push(cleaned);
    }
    if validated.is_empty() {
        return Err(CommandError::new(
            "NETWORK_DOMAIN_NOT_ALLOWED",
            "Plugin permissions.network.domains allowlist is empty.",
            record.plugin_id.clone(),
        ));
    }
    Ok(validated)
}

pub fn host_matches_allowlist(host: &str, allowed_domains: &[String]) -> bool {
    let normalized = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    for pattern in allowed_domains {
        if let Some(suffix) = pattern.strip_prefix("*.") {
            let dot_suffix = format!(".{suffix}");
            if normalized.ends_with(&dot_suffix) && normalized.len() > dot_suffix.len() {
                return true;
            }
        } else if normalized == *pattern {
            return true;
        }
    }
    false
}

fn validate_hop_url(
    url: &Url,
    allowed_domains: &[String],
    overrides: ProxySecurityOverrides,
) -> CommandResult<(String, Vec<SocketAddr>)> {
    let scheme = url.scheme();
    let scheme_ok = scheme == "https" || (overrides.allow_http_scheme && scheme == "http");
    if !scheme_ok {
        return Err(CommandError::new(
            "NETWORK_SCHEME_NOT_ALLOWED",
            "Only https:// URLs are allowed by bf.net.fetch.",
            format!("scheme={scheme}"),
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(CommandError::new(
            "NETWORK_INVALID_URL",
            "Credentials embedded in URL are not allowed.",
            "",
        ));
    }
    let raw_host = url.host_str().ok_or_else(|| {
        CommandError::new(
            "NETWORK_INVALID_URL",
            "URL is missing a host.",
            url.to_string(),
        )
    })?;
    let clean_host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean_host.is_empty() {
        return Err(CommandError::new(
            "NETWORK_INVALID_URL",
            "URL host is empty.",
            url.to_string(),
        ));
    }

    if !host_matches_allowlist(&clean_host, allowed_domains) {
        return Err(CommandError::new(
            "NETWORK_DOMAIN_NOT_ALLOWED",
            "Target host is not in the plugin's permissions.network.domains allowlist.",
            clean_host,
        ));
    }

    let port = url.port_or_known_default().unwrap_or(443);

    // Check raw IP literal immediately before DNS resolution.
    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        if is_blocked_ip(ip) && !(overrides.allow_loopback_ip && ip.is_loopback()) {
            return Err(CommandError::new(
                "NETWORK_SSRF_BLOCKED",
                "Target IP address is blocked by SSRF guard (private, loopback, or metadata range).",
                ip.to_string(),
            ));
        }
        return Ok((clean_host, vec![SocketAddr::new(ip, port)]));
    }

    let addrs: Vec<SocketAddr> = (clean_host.as_str(), port)
        .to_socket_addrs()
        .map_err(|err| {
            CommandError::new(
                "NETWORK_DNS_FAILED",
                "Failed to resolve target host DNS.",
                format!("{clean_host}: {err}"),
            )
        })?
        .collect();

    if addrs.is_empty() {
        return Err(CommandError::new(
            "NETWORK_DNS_FAILED",
            "Target host resolved to zero IP addresses.",
            clean_host,
        ));
    }

    for addr in &addrs {
        let ip = addr.ip();
        if is_blocked_ip(ip) && !(overrides.allow_loopback_ip && ip.is_loopback()) {
            return Err(CommandError::new(
                "NETWORK_SSRF_BLOCKED",
                "Target host resolved to a blocked private, loopback, link-local, or metadata IP address.",
                format!("host={clean_host} ip={ip}"),
            ));
        }
    }

    Ok((clean_host, addrs))
}

/// Returns `true` if `ip` belongs to ANY non-public / SSRF-dangerous address range:
/// loopback, private RFC1918, link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`),
/// IPv6 ULA (`fc00::/7`), unspecified (`0.0.0.0`, `::`), broadcast, multicast, CGNAT,
/// reserved, or IPv4-mapped/compatible IPv6 targeting any blocked IPv4 range.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

fn is_blocked_ipv4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || o[0] == 0 // 0.0.0.0/8 ("this network")
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64) // 100.64.0.0/10 CGNAT
        || (o[0] == 198 && (o[1] & 0b1111_1110) == 18) // 198.18.0.0/15 benchmarking
        || o[0] >= 240 // 240.0.0.0/4 reserved
}

fn is_blocked_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(v4) = v6.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    let segs = v6.segments();
    // Legacy IPv4-compatible IPv6 (`::a.b.c.d`)
    if segs[0..6] == [0, 0, 0, 0, 0, 0] && (segs[6] != 0 || segs[7] > 1) {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_blocked_ipv4(v4);
    }
    let is_ula = (segs[0] & 0xfe00) == 0xfc00; // fc00::/7
    let is_link_local = (segs[0] & 0xffc0) == 0xfe80; // fe80::/10
    let is_site_local = (segs[0] & 0xffc0) == 0xfec0; // fec0::/10 (deprecated)
    let is_doc = segs[0] == 0x2001 && segs[1] == 0x0db8; // 2001:db8::/32

    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        || is_ula
        || is_link_local
        || is_site_local
        || is_doc
}

fn parse_allowed_method(raw: &str) -> CommandResult<Method> {
    let upper = raw.trim().to_ascii_uppercase();
    match upper.as_str() {
        "" | "GET" => Ok(Method::GET),
        "POST" => Ok(Method::POST),
        "PUT" => Ok(Method::PUT),
        "PATCH" => Ok(Method::PATCH),
        "DELETE" => Ok(Method::DELETE),
        "HEAD" => Ok(Method::HEAD),
        other => Err(CommandError::new(
            "NETWORK_METHOD_NOT_ALLOWED",
            "HTTP method is not allowed by bf.net.fetch.",
            other.to_string(),
        )),
    }
}

pub fn sanitize_request_headers(raw: &BTreeMap<String, String>) -> CommandResult<HeaderMap> {
    let mut map = HeaderMap::new();
    for (k, v) in raw {
        let lower = k.trim().to_ascii_lowercase();
        if lower.is_empty() || STRIPPED_REQUEST_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        if k.contains('\r') || k.contains('\n') || v.contains('\r') || v.contains('\n') {
            return Err(CommandError::new(
                "NETWORK_INVALID_HEADER",
                "Request header contains illegal CR/LF characters.",
                lower,
            ));
        }
        let name = HeaderName::from_str(&lower).map_err(|err| {
            CommandError::new(
                "NETWORK_INVALID_HEADER",
                "Invalid HTTP header name.",
                format!("{lower}: {err}"),
            )
        })?;
        let val = HeaderValue::from_str(v.trim()).map_err(|err| {
            CommandError::new(
                "NETWORK_INVALID_HEADER",
                "Invalid HTTP header value.",
                format!("{lower}: {err}"),
            )
        })?;
        map.insert(name, val);
    }
    Ok(map)
}
