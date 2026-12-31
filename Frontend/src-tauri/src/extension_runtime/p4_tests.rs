//! Comprehensive P4 test suite covering:
//! 1. `bfplugin://` isolated WebUI mount, protocol serving, CSP, MIME types, traversal,
//!    cross-package isolation, reparse points, and live SHA-256 tamper detection.
//! 2. WebUI RPC authentication (nonce, constant-time token, mountGeneration), method allowlist,
//!    permission enforcement (`allegro.read`/`capture.read`), cross-plugin plan prevention,
//!    bounded log ring buffer, and revocation cleanup.
//! 3. Quota-metered `bf.storage` proxy (isolation, key/value/count limits, real disk quota).
//! 4. SSRF-safe `bf.net.fetch` proxy (IP ranges, scheme guard, domain allowlist, header stripping,
//!    manual redirect re-validation, redirect hop cap, and 2 MiB response cap).

use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    net::{IpAddr, TcpListener},
    path::{Path, PathBuf},
    str::FromStr,
    thread,
    time::Duration,
};

use plugin_core::{pack_plugin_dir, TrustTier};
use serde_json::{json, Value};

use super::{
    net_proxy::{
        is_blocked_ip, proxied_fetch, proxied_fetch_for_test, NetProxyRequest,
        MAX_NET_PROXY_RESPONSE_BYTES,
    },
    paths::PluginStoragePaths,
    storage_proxy::{
        storage_delete, storage_get, storage_list, storage_set, storage_set_with_quota,
        storage_usage, MAX_STORAGE_KEYS, MAX_STORAGE_VALUE_BYTES,
    },
    webui::{
        extract_bfplugin_request_path, handle_bfplugin_http_request, handle_webui_rpc,
        WebUiRpcPayload, WebUiSessionManager, MAX_LOGS_PER_PLUGIN, MAX_LOG_MESSAGE_BYTES,
        WEBUI_HTML_CSP,
    },
    ExtensionRuntimeState,
};

fn new_p4_test_state() -> (ExtensionRuntimeState, PathBuf) {
    let root = std::env::temp_dir().join(format!(
        "bf_p4_test_{}",
        uuid::Uuid::new_v4().simple()
    ));
    let paths = PluginStoragePaths::from_root(root.clone(), "test", true, Vec::new());
    paths.ensure_all_dirs().unwrap();
    let state = ExtensionRuntimeState::new();
    state.initialize_for_test(paths, Vec::new());
    (state, root)
}

fn create_webui_plugin_dir(
    base_dir: &Path,
    plugin_id: &str,
    permissions: Value,
    extra_ui_files: &[(&str, &[u8])],
) -> PathBuf {
    let dir = base_dir.join(format!(
        "src_{}_{}",
        plugin_id.replace('.', "_"),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(dir.join("ui")).unwrap();
    fs::create_dir_all(dir.join("logic")).unwrap();

    let manifest = json!({
        "id": plugin_id,
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": format!("WebUI {plugin_id}") },
        "description": { "en": "Isolated P4 WebUI test plugin" },
        "license": "MIT",
        "engines": { "boomflow": ">=0.3.28", "pluginApi": 1, "allegro": ">=16.6 <=25.1" },
        "requiresCapabilities": ["ui.webui.iframe.v1", "sdk.storage.v1", "ir.board.v1", "sandbox.quickjs.v1"],
        "permissions": permissions,
        "contributes": {
            "surfaces": [{
                "type": "tool-page",
                "id": "main",
                "renderer": "webui",
                "entry": "ui/index.html"
            }],
            "commands": [{
                "id": "inspect_board",
                "host": "allegro",
                "runtime": "quickjs",
                "entry": "logic/index.js",
                "execution": "managed",
                "permissions": ["allegro.read"]
            }]
        }
    });

    fs::write(
        dir.join("boomflow-plugin.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("ui").join("index.html"),
        b"<!doctype html><html><body><div id='app'>Hello P4</div><script type='module' src='./app.js'></script></body></html>",
    )
    .unwrap();
    fs::write(
        dir.join("ui").join("app.js"),
        b"console.log('p4 webui loaded');\n",
    )
    .unwrap();
    fs::write(
        dir.join("ui").join("style.css"),
        b"body { margin: 0; }\n",
    )
    .unwrap();
    fs::write(
        dir.join("ui").join("logo.svg"),
        b"<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'></svg>",
    )
    .unwrap();
    for (rel, content) in extra_ui_files {
        let p = dir.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(p, content).unwrap();
    }
    fs::write(
        dir.join("logic").join("index.js"),
        b"function plan(ctx) { return { operations: [], report: { compCount: (ctx.ir.components || []).length, echo: ctx.args } }; }\nmodule.exports = { plan };\n",
    )
    .unwrap();
    dir
}

fn install_plugin_dir(
    state: &ExtensionRuntimeState,
    src_dir: &Path,
    source_id: &str,
    enable: bool,
) -> super::registry::InstalledPluginRecord {
    let paths = state.storage_paths().unwrap();
    let bfpkg = paths
        .root_dir
        .join(format!("pkg_{}.bfpkg", uuid::Uuid::new_v4().simple()));
    pack_plugin_dir(src_dir, &bfpkg).unwrap();
    let mut reg = state.registry.lock().unwrap();
    let rec = reg
        .install_bfpkg(
            &paths,
            &bfpkg,
            source_id,
            "acme",
            TrustTier::Official,
        )
        .unwrap();
    let _ = fs::remove_file(&bfpkg);
    if enable {
        reg.enable_plugin(&paths, &rec.plugin_id, true)
            .unwrap()
    } else {
        rec
    }
}

fn minimal_board_ir_fixture() -> Value {
    json!({
        "irVersion": 1,
        "host": "allegro",
        "complete": true,
        "designMeta": {
            "designName": "test_p4.brd",
            "units": "mm",
            "accuracy": 2,
            "layerCount": 4
        },
        "components": [
            {
                "objectKey": "comp:R1",
                "refdes": "R1",
                "footprint": "0603",
                "layer": "TOP",
                "xDb": 1000,
                "yDb": 2000,
                "rotationDeg": 0.0,
                "mirrored": false,
                "fixed": false
            }
        ],
        "nets": [],
        "vias": [],
        "tracks": [],
        "diffPairs": []
    })
}

fn find_header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

// =============================================================================
// 1. bfplugin:// Protocol Isolation, CSP, MIME, Traversal & Tamper Detection
// =============================================================================

#[test]
fn webui_protocol_mount_serve_csp_mime_traversal_cross_package_and_tamper() {
    let (state, root) = new_p4_test_state();

    let dir_a = create_webui_plugin_dir(
        &root,
        "acme.webui-a",
        json!({ "allegro.read": "Read board summary" }),
        &[],
    );
    let dir_b = create_webui_plugin_dir(
        &root,
        "acme.webui-b",
        json!({ "allegro.read": "Read board summary" }),
        &[("ui/secret.html", b"<h1>Plugin B Secret</h1>")],
    );

    let rec_a = install_plugin_dir(&state, &dir_a, "official", true);
    let _rec_b = install_plugin_dir(&state, &dir_b, "official", true);

    // Safe Mode must reject mount
    state.set_safe_mode(true, Some("test".to_string()));
    let err_sm = WebUiSessionManager::mount(&state, "acme.webui-a", None).unwrap_err();
    assert_eq!(err_sm.code, "SAFE_MODE_ACTIVE");
    state.set_safe_mode(false, None);

    // Unknown surface ID must return WEBUI_SURFACE_NOT_FOUND
    let err_surf = WebUiSessionManager::mount(&state, "acme.webui-a", Some("missing")).unwrap_err();
    assert_eq!(err_surf.code, "WEBUI_SURFACE_NOT_FOUND");

    // Mount A twice -> unique nonces/tokens and monotonic generation (1, 2)
    let m1 = WebUiSessionManager::mount(&state, "acme.webui-a", None).unwrap();
    let m2 = WebUiSessionManager::mount(&state, "acme.webui-a", Some("main")).unwrap();
    assert_eq!(m1.session_nonce.len(), 32);
    assert_eq!(m1.channel_token.len(), 64);
    assert_ne!(m1.session_nonce, m2.session_nonce);
    assert_ne!(m1.channel_token, m2.channel_token);
    assert_eq!(m1.mount_generation, 1);
    assert_eq!(m2.mount_generation, 2);
    assert_eq!(m1.csp_header, WEBUI_HTML_CSP);
    #[cfg(windows)]
    assert_eq!(
        m1.entry_url,
        format!("http://bfplugin.localhost/{}/ui/index.html", m1.session_nonce)
    );

    // Serve valid HTML, JS, CSS, SVG assets and check MIME + security headers
    {
        let mgr = state.webui.lock().unwrap();
        let html_resp = mgr.serve_protocol_request(&format!("/{}/ui/index.html", m1.session_nonce));
        assert_eq!(html_resp.status, 200);
        assert_eq!(html_resp.content_type, "text/html; charset=utf-8");
        assert_eq!(
            find_header(&html_resp.headers, "Content-Security-Policy"),
            Some(WEBUI_HTML_CSP)
        );
        assert_eq!(
            find_header(&html_resp.headers, "X-Content-Type-Options"),
            Some("nosniff")
        );
        assert_eq!(
            find_header(&html_resp.headers, "Referrer-Policy"),
            Some("no-referrer")
        );
        assert_eq!(
            find_header(&html_resp.headers, "Cross-Origin-Resource-Policy"),
            Some("cross-origin")
        );
        assert_eq!(
            find_header(&html_resp.headers, "Cache-Control"),
            Some("no-store")
        );

        let js_resp = mgr.serve_protocol_request(&format!("/{}/ui/app.js", m1.session_nonce));
        assert_eq!(js_resp.status, 200);
        assert_eq!(js_resp.content_type, "text/javascript; charset=utf-8");
        assert!(find_header(&js_resp.headers, "Content-Security-Policy").is_none());

        let css_resp = mgr.serve_protocol_request(&format!("/{}/ui/style.css", m1.session_nonce));
        assert_eq!(css_resp.status, 200);
        assert_eq!(css_resp.content_type, "text/css; charset=utf-8");

        let svg_resp = mgr.serve_protocol_request(&format!("/{}/ui/logo.svg", m1.session_nonce));
        assert_eq!(svg_resp.status, 200);
        assert_eq!(svg_resp.content_type, "image/svg+xml");

        // Reject unknown nonce
        assert_eq!(
            mgr.serve_protocol_request("/00000000000000000000000000000000/ui/index.html")
                .status,
            403
        );
        // Reject path traversal & unsafe characters
        for bad in [
            format!("/{}/../logic/index.js", m1.session_nonce),
            format!("/{}/ui/../logic/index.js", m1.session_nonce),
            format!("/{}/ui/%2e%2e/logic/index.js", m1.session_nonce),
            format!("/{}/ui\\index.html", m1.session_nonce),
            format!("/{}/C:/Windows/win.ini", m1.session_nonce),
            format!("/{}/logic/index.js", m1.session_nonce),
            format!("/{}/boomflow-plugin.json", m1.session_nonce),
            // Cross-package file belonging only to plugin B
            format!("/{}/ui/secret.html", m1.session_nonce),
        ] {
            let resp = mgr.serve_protocol_request(&bad);
            assert_eq!(resp.status, 403, "expected 403 for unsafe path '{bad}'");
        }
    }

    // Unverified file dropped onto disk inside ui/ MUST be rejected (403)
    let injected = PathBuf::from(&rec_a.install_dir).join("ui").join("injected.js");
    fs::write(&injected, b"alert(1)").unwrap();
    {
        let mgr = state.webui.lock().unwrap();
        assert_eq!(
            mgr.serve_protocol_request(&format!("/{}/ui/injected.js", m1.session_nonce))
                .status,
            403
        );
    }
    let _ = fs::remove_file(&injected);

    // Tampering with a verified file on disk MUST return 403 immediately
    let app_js_path = PathBuf::from(&rec_a.install_dir).join("ui").join("app.js");
    let orig_js = fs::read(&app_js_path).unwrap();
    fs::write(&app_js_path, b"console.log('TAMPERED');").unwrap();
    {
        let mgr = state.webui.lock().unwrap();
        assert_eq!(
            mgr.serve_protocol_request(&format!("/{}/ui/app.js", m1.session_nonce))
                .status,
            403
        );
    }
    fs::write(&app_js_path, orig_js).unwrap();

    // Unmount m1 -> 403; revoke_plugin_sessions invalidates m2 -> 403
    {
        let mut mgr = state.webui.lock().unwrap();
        assert!(mgr.unmount(&m1.session_nonce));
        assert!(!mgr.unmount(&m1.session_nonce));
        assert_eq!(
            mgr.serve_protocol_request(&format!("/{}/ui/index.html", m1.session_nonce))
                .status,
            403
        );
        assert_eq!(mgr.revoke_plugin_sessions("acme.webui-a"), 1);
        assert_eq!(mgr.active_session_count(), 0);
        assert_eq!(
            mgr.serve_protocol_request(&format!("/{}/ui/index.html", m2.session_nonce))
                .status,
            403
        );
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn webui_protocol_handles_wry_webview2_reverted_localhost_and_cross_platform_uris() {
    let (state, root) = new_p4_test_state();
    let dir = create_webui_plugin_dir(
        &root,
        "acme.webui-wry",
        json!({ "allegro.read": "Read board summary" }),
        &[],
    );
    let _rec = install_plugin_dir(&state, &dir, "official", true);

    let mount = WebUiSessionManager::mount(&state, "acme.webui-wry", None).unwrap();
    let nonce = &mount.session_nonce;

    // Exact `wry::custom_protocol_workaround::revert_uri_work_around` transformation on Windows:
    // `http://bfplugin.localhost/<nonce>/...` -> `bfplugin://localhost/<nonce>/...`
    #[cfg(windows)]
    {
        let wry_reverted_entry = mount.entry_url.replace("http://bfplugin.", "bfplugin://");
        assert_eq!(
            wry_reverted_entry,
            format!("bfplugin://localhost/{nonce}/ui/index.html")
        );
        let req = tauri::http::Request::builder()
            .method("GET")
            .uri(&wry_reverted_entry)
            .body(Vec::new())
            .unwrap();
        let resp = handle_bfplugin_http_request(&state, req);
        assert_eq!(
            resp.status().as_u16(),
            200,
            "wry-reverted WebView2 URI must serve 200 instead of 403 Invalid session nonce."
        );
        assert_eq!(
            resp.headers()
                .get("Content-Security-Policy")
                .and_then(|v| v.to_str().ok()),
            Some(WEBUI_HTML_CSP)
        );
        assert!(!resp.body().is_empty());
    }

    // All valid cross-platform URI forms must resolve to `/<nonce>/ui/...` and return 200
    for valid_uri in [
        // Windows / Android after wry `revert_uri_work_around` (http & https)
        format!("bfplugin://localhost/{nonce}/ui/index.html"),
        format!("bfplugin://localhost/{nonce}/ui/app.js?v=1"),
        format!("bfplugin://LOCALHOST./{nonce}/ui/style.css"),
        // Un-reverted Windows WebView2 http/https workaround URLs
        format!("http://bfplugin.localhost/{nonce}/ui/index.html"),
        format!("https://bfplugin.localhost/{nonce}/ui/app.js"),
        format!("http://BFPLUGIN.LOCALHOST./{nonce}/ui/logo.svg"),
        // macOS WKWebView / Linux WebKitGTK native custom scheme (`<nonce>` parsed as host)
        format!("bfplugin://{nonce}/ui/index.html"),
        format!("bfplugin://{nonce}/ui/app.js"),
    ] {
        let req = tauri::http::Request::builder()
            .method("GET")
            .uri(&valid_uri)
            .body(Vec::new())
            .unwrap();
        let resp = handle_bfplugin_http_request(&state, req);
        assert_eq!(
            resp.status().as_u16(),
            200,
            "expected 200 OK for valid protocol URI '{valid_uri}', body={:?}",
            String::from_utf8_lossy(resp.body())
        );
    }

    // HEAD must return 200 with empty body; non-GET/HEAD methods must return 405
    let head_resp = handle_bfplugin_http_request(
        &state,
        tauri::http::Request::builder()
            .method("HEAD")
            .uri(format!("bfplugin://localhost/{nonce}/ui/index.html"))
            .body(Vec::new())
            .unwrap(),
    );
    assert_eq!(head_resp.status().as_u16(), 200);
    assert!(head_resp.body().is_empty());

    let post_resp = handle_bfplugin_http_request(
        &state,
        tauri::http::Request::builder()
            .method("POST")
            .uri(format!("bfplugin://localhost/{nonce}/ui/index.html"))
            .body(Vec::new())
            .unwrap(),
    );
    assert_eq!(post_resp.status().as_u16(), 405);

    // Foreign/rogue authority (e.g. `http://bfplugin.evil.test/<nonce>/...` reverted by wry to
    // `bfplugin://evil.test/<nonce>/...`) MUST NOT strip host and MUST fail closed with 403.
    for rogue_uri in [
        format!("bfplugin://evil.test/{nonce}/ui/index.html"),
        format!("bfplugin://evil.localhost/{nonce}/ui/index.html"),
        "bfplugin://localhost/not-a-valid-32-char-hex-nonce/ui/index.html".to_string(),
    ] {
        let parsed: tauri::http::Uri = rogue_uri.parse().unwrap();
        let extracted = extract_bfplugin_request_path(&parsed);
        assert!(
            !extracted.starts_with(&format!("/{nonce}/")),
            "rogue URI '{rogue_uri}' must not resolve to valid session nonce path (got '{extracted}')"
        );
        let resp = handle_bfplugin_http_request(
            &state,
            tauri::http::Request::builder()
                .method("GET")
                .uri(&rogue_uri)
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(
            resp.status().as_u16(),
            403,
            "expected 403 for rogue URI '{rogue_uri}'"
        );
    }

    // Safe Mode must block protocol requests with 403
    state.set_safe_mode(true, Some("test".to_string()));
    let sm_resp = handle_bfplugin_http_request(
        &state,
        tauri::http::Request::builder()
            .method("GET")
            .uri(format!("bfplugin://localhost/{nonce}/ui/index.html"))
            .body(Vec::new())
            .unwrap(),
    );
    assert_eq!(sm_resp.status().as_u16(), 403);
    state.set_safe_mode(false, None);

    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 2. WebUI RPC Auth, Allowlist, Permissions, Plan, Logs & Revocation
// =============================================================================

#[test]
fn webui_rpc_auth_allowlist_ir_permissions_plan_logs_and_revocation() {
    let (state, root) = new_p4_test_state();
    let dir_a = create_webui_plugin_dir(
        &root,
        "acme.rpc-a",
        json!({ "allegro.read": "Read board IR" }),
        &[],
    );
    let dir_b = create_webui_plugin_dir(
        &root,
        "acme.rpc-b",
        json!({ "allegro.read": "Read board IR" }),
        &[],
    );
    let _rec_a = install_plugin_dir(&state, &dir_a, "official", true);
    let _rec_b = install_plugin_dir(&state, &dir_b, "official", true);

    let mount_a = WebUiSessionManager::mount(&state, "acme.rpc-a", None).unwrap();
    let mount_b = WebUiSessionManager::mount(&state, "acme.rpc-b", None).unwrap();

    let call = |mount: &super::webui::WebUiMountDto, method: &str, params: Value| {
        handle_webui_rpc(
            &state,
            &WebUiRpcPayload {
                session_nonce: mount.session_nonce.clone(),
                channel_token: mount.channel_token.clone(),
                mount_generation: mount.mount_generation,
                method: method.to_string(),
                params,
            },
        )
    };

    // Auth rejections: bad nonce, bad token, stale generation
    assert_eq!(
        handle_webui_rpc(
            &state,
            &WebUiRpcPayload {
                session_nonce: "deadbeefdeadbeefdeadbeefdeadbeef".to_string(),
                channel_token: mount_a.channel_token.clone(),
                mount_generation: mount_a.mount_generation,
                method: "bf.host.info".to_string(),
                params: json!({}),
            }
        )
        .unwrap_err()
        .code,
        "WEBUI_SESSION_INVALID"
    );
    assert_eq!(
        handle_webui_rpc(
            &state,
            &WebUiRpcPayload {
                session_nonce: mount_a.session_nonce.clone(),
                channel_token: "0".repeat(64),
                mount_generation: mount_a.mount_generation,
                method: "bf.host.info".to_string(),
                params: json!({}),
            }
        )
        .unwrap_err()
        .code,
        "WEBUI_TOKEN_INVALID"
    );
    assert_eq!(
        handle_webui_rpc(
            &state,
            &WebUiRpcPayload {
                session_nonce: mount_a.session_nonce.clone(),
                channel_token: mount_a.channel_token.clone(),
                mount_generation: mount_a.mount_generation + 99,
                method: "bf.host.info".to_string(),
                params: json!({}),
            }
        )
        .unwrap_err()
        .code,
        "WEBUI_GENERATION_MISMATCH"
    );

    // Raw Tauri commands or unknown RPC methods MUST be forbidden
    for forbidden in ["plugin_uninstall", "save_settings", "bf.shell.exec", "eval"] {
        assert_eq!(
            call(&mount_a, forbidden, json!({})).unwrap_err().code,
            "WEBUI_RPC_METHOD_FORBIDDEN"
        );
    }

    // bf.host.info returns P4 capabilities
    let info = call(&mount_a, "bf.host.info", json!({})).unwrap();
    assert_eq!(info["pluginId"], "acme.rpc-a");
    let caps: Vec<String> = serde_json::from_value(info["capabilities"].clone()).unwrap();
    for expected in [
        "ui.webui.iframe.v1",
        "sdk.storage.v1",
        "sdk.net_proxy.v1",
    ] {
        assert!(caps.iter().any(|c| c == expected), "missing capability {expected}");
    }

    // bf.storage isolation between plugin A and plugin B
    call(&mount_a, "bf.storage.set", json!({ "key": "prefs", "value": { "grid": 5 } })).unwrap();
    let got_a = call(&mount_a, "bf.storage.get", json!({ "key": "prefs" })).unwrap();
    assert_eq!(got_a["found"], true);
    assert_eq!(got_a["value"]["grid"], 5);
    let got_b = call(&mount_b, "bf.storage.get", json!({ "key": "prefs" })).unwrap();
    assert_eq!(got_b["found"], false);

    let list_a = call(&mount_a, "bf.storage.list", json!({})).unwrap();
    assert_eq!(list_a["keys"], json!(["prefs"]));
    let usage_a = call(&mount_a, "bf.storage.usage", json!({})).unwrap();
    assert_eq!(usage_a["keyCount"], 1);
    let del_a = call(&mount_a, "bf.storage.delete", json!({ "key": "prefs" })).unwrap();
    assert_eq!(del_a["deleted"], true);

    // bf.ir.getBoard allowed (allegro.read granted); bf.ir.getSchematic DENIED (capture.read absent)
    let board = call(
        &mount_a,
        "bf.ir.getBoard",
        json!({ "irOverride": minimal_board_ir_fixture() }),
    )
    .unwrap();
    assert_eq!(board["host"], "allegro");
    assert_eq!(board["ir"]["components"][0]["refdes"], "R1");

    let sch_err = call(&mount_a, "bf.ir.getSchematic", json!({})).unwrap_err();
    assert_eq!(sch_err.code, "PLUGIN_PERMISSION_DENIED");

    // bf.command.plan runs QuickJS-ng under principal "webui-iframe", rejects cross-plugin
    let plan = call(
        &mount_a,
        "bf.command.plan",
        json!({
            "commandId": "inspect_board",
            "args": { "tag": "ok" },
            "irOverride": minimal_board_ir_fixture()
        }),
    )
    .unwrap();
    assert_eq!(plan["principal"], "webui-iframe");
    assert_eq!(plan["pluginId"], "acme.rpc-a");
    assert_eq!(plan["report"]["compCount"], 1);

    let cross_err = call(
        &mount_a,
        "bf.command.plan",
        json!({
            "pluginId": "acme.rpc-b",
            "commandId": "inspect_board"
        }),
    )
    .unwrap_err();
    assert_eq!(cross_err.code, "WEBUI_CROSS_PLUGIN_FORBIDDEN");

    // bf.log strips control chars, caps length at 2 KiB, and enforces 200-entry ring buffer
    let huge_msg = format!("hello\x00\x07\r\n{}", "A".repeat(MAX_LOG_MESSAGE_BYTES + 500));
    let logged = call(
        &mount_a,
        "bf.log",
        json!({ "level": "warn", "message": huge_msg }),
    )
    .unwrap();
    let clean_msg = logged["message"].as_str().unwrap();
    assert!(clean_msg.len() <= MAX_LOG_MESSAGE_BYTES);
    assert!(!clean_msg.contains('\x00'));
    assert!(!clean_msg.contains('\x07'));
    assert!(!clean_msg.contains('\n'));

    for i in 0..(MAX_LOGS_PER_PLUGIN + 25) {
        call(
            &mount_a,
            "bf.log",
            json!({ "level": "info", "message": format!("line-{i}") }),
        )
        .unwrap();
    }
    let logs = state.logs.lock().unwrap().get_logs(Some("acme.rpc-a"));
    assert_eq!(logs.len(), MAX_LOGS_PER_PLUGIN);
    assert_eq!(logs.last().unwrap().message, format!("line-{}", MAX_LOGS_PER_PLUGIN + 24));

    // Disabling plugin immediately blocks further RPC calls and invalidates session
    let paths = state.storage_paths().unwrap();
    state
        .registry
        .lock()
        .unwrap()
        .disable_plugin(&paths, "acme.rpc-a")
        .unwrap();
    let after_disable = call(&mount_a, "bf.host.info", json!({})).unwrap_err();
    assert_eq!(after_disable.code, "PLUGIN_NOT_ENABLED");

    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 3. Quota-Metered bf.storage Proxy Tests
// =============================================================================

#[test]
fn storage_proxy_enforces_key_value_count_and_real_disk_quotas() {
    let (state, root) = new_p4_test_state();
    let paths = state.storage_paths().unwrap();

    // Invalid keys rejected
    assert_eq!(
        storage_set(&paths, "official", "acme.store", "", json!(1))
            .unwrap_err()
            .code,
        "PLUGIN_STORAGE_INVALID_KEY"
    );
    assert_eq!(
        storage_set(&paths, "official", "acme.store", &"k".repeat(129), json!(1))
            .unwrap_err()
            .code,
        "PLUGIN_STORAGE_INVALID_KEY"
    );
    assert_eq!(
        storage_set(&paths, "official", "acme.store", "bad\x00key", json!(1))
            .unwrap_err()
            .code,
        "PLUGIN_STORAGE_INVALID_KEY"
    );

    // Single value > 512 KiB rejected
    let oversized = Value::String("x".repeat(MAX_STORAGE_VALUE_BYTES + 10));
    assert_eq!(
        storage_set(&paths, "official", "acme.store", "big", oversized)
            .unwrap_err()
            .code,
        "PLUGIN_STORAGE_QUOTA_EXCEEDED"
    );

    // Cross-source isolation for the same plugin_id
    storage_set(&paths, "official", "acme.store", "k", json!("from-official")).unwrap();
    storage_set(&paths, "enterprise-0", "acme.store", "k", json!("from-ent")).unwrap();
    assert_eq!(
        storage_get(&paths, "official", "acme.store", "k").unwrap(),
        Some(json!("from-official"))
    );
    assert_eq!(
        storage_get(&paths, "enterprise-0", "acme.store", "k").unwrap(),
        Some(json!("from-ent"))
    );

    // Real directory disk quota check (including sibling file in plugin_data_dir)
    let data_dir = paths.plugin_data_dir("official", "acme.quota").unwrap();
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(data_dir.join("blob.bin"), vec![0u8; 4096]).unwrap();
    // Quota = 4500 bytes, already 4096 bytes used -> 1024-byte value MUST exceed quota
    let q_err = storage_set_with_quota(
        &paths,
        "official",
        "acme.quota",
        "payload",
        Value::String("a".repeat(1024)),
        4500,
    )
    .unwrap_err();
    assert_eq!(q_err.code, "PLUGIN_STORAGE_QUOTA_EXCEEDED");

    // Small value within remaining quota succeeds and reports real disk bytes
    let usage = storage_set_with_quota(
        &paths,
        "official",
        "acme.quota",
        "ok",
        json!(true),
        8192,
    )
    .unwrap();
    assert!(usage.used_bytes > 4096);
    assert_eq!(usage.key_count, 1);

    // Max 2,000 keys bound enforced
    let kv_path = paths
        .plugin_data_dir("official", "acme.maxkeys")
        .unwrap()
        .join("kv-storage.json");
    fs::create_dir_all(kv_path.parent().unwrap()).unwrap();
    let mut entries = BTreeMap::new();
    for i in 0..MAX_STORAGE_KEYS {
        entries.insert(format!("k{i:04}"), json!(i));
    }
    fs::write(
        &kv_path,
        serde_json::to_vec(&json!({ "schemaVersion": 1, "entries": entries })).unwrap(),
    )
    .unwrap();
    // Updating an existing key still works
    storage_set(&paths, "official", "acme.maxkeys", "k0000", json!(999)).unwrap();
    // Adding key #2001 fails with PLUGIN_STORAGE_QUOTA_EXCEEDED
    assert_eq!(
        storage_set(&paths, "official", "acme.maxkeys", "k_overflow", json!(1))
            .unwrap_err()
            .code,
        "PLUGIN_STORAGE_QUOTA_EXCEEDED"
    );
    assert_eq!(
        storage_list(&paths, "official", "acme.maxkeys", Some("k000"))
            .unwrap()
            .len(),
        10
    );
    assert!(storage_delete(&paths, "official", "acme.maxkeys", "k0000").unwrap());
    assert_eq!(
        storage_usage(&paths, "official", "acme.maxkeys")
            .unwrap()
            .key_count,
        MAX_STORAGE_KEYS - 1
    );

    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 4. SSRF-Safe bf.net.fetch Proxy Tests
// =============================================================================

#[test]
fn net_proxy_blocks_ssrf_ips_schemes_wildcards_and_revalidates_redirects() {
    // 4A. Exhaustive SSRF IP classifier verification
    for blocked in [
        "127.0.0.1",
        "127.255.255.254",
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.1.1",
        "169.254.169.254",
        "0.0.0.0",
        "224.0.0.1",
        "100.64.0.1",
        "::1",
        "::",
        "fe80::1",
        "fc00::1",
        "fd12:3456::1",
        "ff02::1",
        "::ffff:127.0.0.1",
        "::ffff:169.254.169.254",
        "::ffff:10.0.0.5",
    ] {
        let ip = IpAddr::from_str(blocked).unwrap();
        assert!(is_blocked_ip(ip), "expected SSRF block for IP {blocked}");
    }
    for public in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"] {
        let ip = IpAddr::from_str(public).unwrap();
        assert!(!is_blocked_ip(ip), "expected public IP {public} to be allowed");
    }

    let (state, root) = new_p4_test_state();

    // Plugin with wildcard "*" MUST be rejected
    let wild_dir = create_webui_plugin_dir(
        &root,
        "acme.net-wild",
        json!({
            "allegro.read": "Read board summary",
            "network": { "reason": "Wild", "domains": ["*"] }
        }),
        &[],
    );
    let wild_rec = install_plugin_dir(&state, &wild_dir, "official", true);

    let mk_req = |url: &str| NetProxyRequest {
        url: url.to_string(),
        method: "GET".to_string(),
        headers: BTreeMap::new(),
        body: None,
        timeout_ms: Some(3000),
    };

    assert_eq!(
        proxied_fetch(&wild_rec, &mk_req("https://example.com"))
            .unwrap_err()
            .code,
        "NETWORK_DOMAIN_NOT_ALLOWED"
    );

    // Plugin with scoped domain allowlist
    let scoped_dir = create_webui_plugin_dir(
        &root,
        "acme.net-scoped",
        json!({
            "allegro.read": "Read board summary",
            "network": {
                "reason": "Query allowed API",
                "domains": ["api.example.com", "127.0.0.1", "169.254.169.254", "localhost"]
            }
        }),
        &[],
    );
    let scoped_rec = install_plugin_dir(&state, &scoped_dir, "official", true);

    // Non-HTTPS schemes blocked
    for bad_url in [
        "http://api.example.com/v1",
        "file:///C:/Windows/win.ini",
        "ipc://localhost/cmd",
    ] {
        assert_eq!(
            proxied_fetch(&scoped_rec, &mk_req(bad_url))
                .unwrap_err()
                .code,
            "NETWORK_SCHEME_NOT_ALLOWED"
        );
    }

    // Disallowed domain blocked
    assert_eq!(
        proxied_fetch(&scoped_rec, &mk_req("https://evil.example.com/v1"))
            .unwrap_err()
            .code,
        "NETWORK_DOMAIN_NOT_ALLOWED"
    );

    // SSRF loopback / metadata / localhost blocked EVEN IF listed in plugin domains
    for ssrf_url in [
        "https://127.0.0.1/secret",
        "https://169.254.169.254/latest/meta-data/",
        "https://localhost/admin",
    ] {
        assert_eq!(
            proxied_fetch(&scoped_rec, &mk_req(ssrf_url))
                .unwrap_err()
                .code,
            "NETWORK_SSRF_BLOCKED",
            "expected NETWORK_SSRF_BLOCKED for {ssrf_url}"
        );
    }

    // Also verify bf.net.fetch via WebUI RPC enforces SSRF & domain guards end-to-end
    let net_mount = WebUiSessionManager::mount(&state, "acme.net-scoped", None).unwrap();
    let rpc_ssrf = handle_webui_rpc(
        &state,
        &WebUiRpcPayload {
            session_nonce: net_mount.session_nonce.clone(),
            channel_token: net_mount.channel_token.clone(),
            mount_generation: net_mount.mount_generation,
            method: "bf.net.fetch".to_string(),
            params: json!({ "url": "https://169.254.169.254/latest/meta-data/" }),
        },
    )
    .unwrap_err();
    assert_eq!(rpc_ssrf.code, "NETWORK_SSRF_BLOCKED");

    // 4B. Live local loopback mock HTTP server verifying header stripping, redirect hop re-validation,
    // max redirect cap, and 2 MiB body cap.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();

    let server_handle = thread::spawn(move || {
        // Serve 7 requests total across the sub-cases below
        for _ in 0..8 {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).into_owned();
            let path = req_text
                .lines()
                .next()
                .and_then(|l| l.split_whitespace().nth(1))
                .unwrap_or("/");

            match path {
                "/echo" => {
                    let has_cookie = req_text.to_ascii_lowercase().contains("cookie:");
                    let has_auth = req_text.to_ascii_lowercase().contains("authorization:");
                    let has_custom = req_text.to_ascii_lowercase().contains("x-plugin-test: ok");
                    let body = format!(
                        "{{\"hasCookie\":{has_cookie},\"hasAuth\":{has_auth},\"hasCustom\":{has_custom}}}"
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: sid=secret\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes());
                }
                "/redir-evil" => {
                    let resp = "HTTP/1.1 302 Found\r\nLocation: http://evil.example.com/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes());
                }
                "/redir-loop" => {
                    let resp = "HTTP/1.1 302 Found\r\nLocation: /redir-loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    let _ = stream.write_all(resp.as_bytes());
                }
                "/huge" => {
                    let big_len = MAX_NET_PROXY_RESPONSE_BYTES + 1024;
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {big_len}\r\nConnection: close\r\n\r\n"
                    );
                    let _ = stream.write_all(hdr.as_bytes());
                    let chunk = vec![b'Z'; 65536];
                    let mut remaining = big_len;
                    while remaining > 0 {
                        let send = remaining.min(chunk.len());
                        if stream.write_all(&chunk[..send]).is_err() {
                            break;
                        }
                        remaining -= send;
                    }
                }
                _ => {
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                }
            }
            let _ = stream.flush();
        }
    });

    // Sub-case 1: Sensitive headers stripped, safe header preserved, Set-Cookie stripped
    let mut hdrs = BTreeMap::new();
    hdrs.insert("Cookie".to_string(), "session=leaked".to_string());
    hdrs.insert("Authorization".to_string(), "Bearer leaked".to_string());
    hdrs.insert("X-Plugin-Test".to_string(), "ok".to_string());
    let echo_resp = proxied_fetch_for_test(
        &scoped_rec,
        &NetProxyRequest {
            url: format!("http://127.0.0.1:{port}/echo"),
            method: "GET".to_string(),
            headers: hdrs,
            body: None,
            timeout_ms: Some(3000),
        },
        true,
        true,
    )
    .unwrap();
    assert_eq!(echo_resp.status, 200);
    assert!(!echo_resp.headers.contains_key("set-cookie"));
    let echo_json: Value = serde_json::from_str(&echo_resp.body_text).unwrap();
    assert_eq!(echo_json["hasCookie"], false);
    assert_eq!(echo_json["hasAuth"], false);
    assert_eq!(echo_json["hasCustom"], true);

    // Sub-case 2: Redirect to disallowed domain MUST be blocked on hop 2
    let redir_evil = proxied_fetch_for_test(
        &scoped_rec,
        &mk_req(&format!("http://127.0.0.1:{port}/redir-evil")),
        true,
        true,
    )
    .unwrap_err();
    assert_eq!(redir_evil.code, "NETWORK_DOMAIN_NOT_ALLOWED");

    // Sub-case 3: Redirect loop > 3 hops MUST fail with NETWORK_TOO_MANY_REDIRECTS (consumes 4 server accepts)
    let redir_loop = proxied_fetch_for_test(
        &scoped_rec,
        &mk_req(&format!("http://127.0.0.1:{port}/redir-loop")),
        true,
        true,
    )
    .unwrap_err();
    assert_eq!(redir_loop.code, "NETWORK_TOO_MANY_REDIRECTS");

    // Sub-case 4: Oversized response (> 2 MiB) MUST fail with NETWORK_RESPONSE_TOO_LARGE
    let huge_err = proxied_fetch_for_test(
        &scoped_rec,
        &mk_req(&format!("http://127.0.0.1:{port}/huge")),
        true,
        true,
    )
    .unwrap_err();
    assert_eq!(huge_err.code, "NETWORK_RESPONSE_TOO_LARGE");

    // Wake server thread if any accepts remain
    let _ = std::net::TcpStream::connect(("127.0.0.1", port));
    let _ = server_handle.join();
    let _ = fs::remove_dir_all(&root);
}

// =============================================================================
// 5. WebUI bf.command.invoke (Capture Native Tcl E2E) + Batch 1 & 2 RPC Suite
// =============================================================================

fn create_hybrid_capture_webui_plugin_dir(base_dir: &Path, plugin_id: &str) -> PathBuf {
    let dir = base_dir.join(format!(
        "src_hybrid_{}_{}",
        plugin_id.replace('.', "_"),
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(dir.join("ui")).unwrap();
    fs::create_dir_all(dir.join("logic")).unwrap();
    fs::create_dir_all(dir.join("tcl")).unwrap();

    let manifest = json!({
        "id": plugin_id,
        "version": "1.0.0",
        "publisher": "acme",
        "displayName": { "en": "Capture WebUI Hybrid" },
        "description": { "en": "WebUI plugin invoking native Capture Tcl commands and Batch 1/2 SDK APIs" },
        "license": "MIT",
        "engines": {
            "boomflow": ">=0.4.5",
            "pluginApi": 1,
            "allegro": ">=16.6 <=25.1",
            "capture": ">=16.6 <=25.1"
        },
        "requiresCapabilities": [
            "ui.webui.iframe.v1",
            "sdk.command.invoke.v1",
            "capture.native.tcl",
            "sandbox.quickjs.v1"
        ],
        "permissions": {
            "allegro.read": "Read board IR and pick items",
            "capture.read": "Read schematic IR and highlight parts",
            "capture.write": "Run native Capture Tcl modifications",
            "fs.read": { "reason": "Read plugin data and temp files", "scope": ["$pluginData", "$tempDir"] },
            "fs.write": { "reason": "Write plugin data and temp files", "scope": ["$pluginData", "$tempDir"] },
            "clipboard": "Copy refdes list to clipboard"
        },
        "contributes": {
            "surfaces": [{
                "type": "tool-page",
                "id": "main",
                "renderer": "webui",
                "entry": "ui/index.html"
            }],
            "commands": [
                {
                    "id": "run_tcl_primary",
                    "host": "capture",
                    "runtime": "tcl",
                    "entry": "tcl/main.tcl",
                    "function": "run_primary",
                    "execution": "native",
                    "permissions": ["capture.read", "capture.write"]
                },
                {
                    "id": "run_tcl_sibling",
                    "host": "capture",
                    "runtime": "tcl",
                    "entry": "tcl/main.tcl",
                    "function": "BoomFlowPlugin::acme_capture_hybrid::run_sibling",
                    "execution": "native",
                    "permissions": ["capture.read"]
                },
                {
                    "id": "managed_readonly",
                    "host": "allegro",
                    "runtime": "quickjs",
                    "entry": "logic/index.js",
                    "execution": "managed",
                    "permissions": ["allegro.read"]
                },
                {
                    "id": "managed_write_prop",
                    "host": "capture",
                    "runtime": "quickjs",
                    "entry": "logic/write.js",
                    "execution": "managed",
                    "permissions": ["capture.read", "capture.write"],
                    "operations": ["setPartProp.v1"]
                }
            ]
        }
    });

    fs::write(
        dir.join("boomflow-plugin.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(
        dir.join("ui").join("index.html"),
        b"<!doctype html><html><body><button id='run'>Run Tcl</button></body></html>",
    )
    .unwrap();
    fs::write(
        dir.join("tcl").join("main.tcl"),
        b"namespace eval ::BoomFlowPlugin::acme_capture_hybrid {\n    proc run_primary {ctx} { return [::BoomFlowPlugin::ok \"{\\\"updated\\\":3}\"] }\n    proc run_sibling {ctx} { return [::BoomFlowPlugin::ok \"{\\\"sibling\\\":true}\"] }\n}\n",
    )
    .unwrap();
    fs::write(
        dir.join("logic").join("index.js"),
        b"function plan(ctx) { return { operations: [], report: { ok: true, echo: ctx.args } }; }\nmodule.exports = { plan };\n",
    )
    .unwrap();
    fs::write(
        dir.join("logic").join("write.js"),
        b"function plan(ctx) { return { operations: [{ op: 'setPartProp.v1', objectKey: 'part/U1', targetScope: 'instance', propName: 'MPN', expectExists: false, expectValue: null, newValue: 'STM32' }], report: { count: 1 } }; }\nmodule.exports = { plan };\n",
    )
    .unwrap();
    dir
}

#[test]
fn resolve_native_function_name_normalizes_capture_tcl_variants() {
    let (state, root) = new_p4_test_state();
    let dir = create_hybrid_capture_webui_plugin_dir(&root, "acme.capture-hybrid");
    let rec = install_plugin_dir(&state, &dir, "local", true);

    let mk_cmd = |id: &str, func: Option<&str>| plugin_core::CommandContribution {
        id: id.to_string(),
        host: plugin_core::PluginHost::Capture,
        runtime: plugin_core::PluginRuntime::Tcl,
        entry: Some("tcl/main.tcl".to_string()),
        execution: plugin_core::ExecutionMode::Native,
        permissions: vec![],
        function: func.map(String::from),
        apply_function: None,
        params: None,
        ir: vec![],
        operations: vec![],
        requires_capabilities: vec![],
        transaction: None,
        backup: None,
        timeout_ms: None,
        native_command: None,
        mcp: None,
    };

    assert_eq!(
        super::invoker::resolve_native_function_name(
            &rec,
            &mk_cmd("c1", Some("::BoomFlowPlugin::acme_capture_hybrid::do_work"))
        ),
        "::BoomFlowPlugin::acme_capture_hybrid::do_work"
    );
    assert_eq!(
        super::invoker::resolve_native_function_name(
            &rec,
            &mk_cmd("c2", Some("BoomFlowPlugin::acme_capture_hybrid::do_work"))
        ),
        "::BoomFlowPlugin::acme_capture_hybrid::do_work"
    );
    assert_eq!(
        super::invoker::resolve_native_function_name(&rec, &mk_cmd("c3", Some("leaf_proc"))),
        "::BoomFlowPlugin::acme_capture_hybrid::leaf_proc"
    );
    assert_eq!(
        super::invoker::resolve_native_function_name(&rec, &mk_cmd("my-cmd", None)),
        "::BoomFlowPlugin::acme_capture_hybrid::my_cmd"
    );
    // Foreign namespace preserved verbatim so Capture's NAMESPACE_VIOLATION guard catches it
    assert_eq!(
        super::invoker::resolve_native_function_name(&rec, &mk_cmd("c4", Some("::evil::steal"))),
        "::evil::steal"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn webui_rpc_batch1_batch2_full_security_and_functional_suite() {
    let (state, root) = new_p4_test_state();
    let paths = state.storage_paths().unwrap();

    let dir = create_hybrid_capture_webui_plugin_dir(&root, "acme.capture-hybrid");
    let rec = install_plugin_dir(&state, &dir, "local", true);
    let mount = WebUiSessionManager::mount(&state, &rec.plugin_id, None).unwrap();

    // Also install a second plugin with minimal permissions to verify denial & cross-plugin isolation
    let dir_min = create_webui_plugin_dir(
        &root,
        "acme.minimal-p",
        json!({ "allegro.read": "Read board only" }),
        &[],
    );
    let _rec_min = install_plugin_dir(&state, &dir_min, "local", true);
    let mount_min = WebUiSessionManager::mount(&state, "acme.minimal-p", None).unwrap();

    let call = |m: &super::webui::WebUiMountDto, method: &str, params: Value| {
        handle_webui_rpc(
            &state,
            &WebUiRpcPayload {
                session_nonce: m.session_nonce.clone(),
                channel_token: m.channel_token.clone(),
                mount_generation: m.mount_generation,
                method: method.to_string(),
                params,
            },
        )
    };

    // 1. bf.host.info advertises Batch 1 + Batch 2 capabilities
    let info = call(&mount, "bf.host.info", json!({})).unwrap();
    let caps: Vec<String> = serde_json::from_value(info["capabilities"].clone()).unwrap();
    for cap in [
        "sdk.command.invoke.v1",
        "sdk.command.apply.v1",
        "sdk.command.cancel.v1",
        "sdk.view.highlight.v1",
        "sdk.dialog.v1",
        "sdk.fs.v1",
        "sdk.eda.sessions.v1",
        "sdk.eda.events.v1",
        "sdk.clipboard.v1",
        "sdk.ui.toast.v1",
        "sdk.locale.v1",
        "sdk.host.open_external.v1",
        "sdk.pick.v1",
        "dev.local_dir.v1",
    ] {
        assert!(caps.iter().any(|c| c == cap), "missing capability {cap}");
    }

    // 2. bf.command.invoke: cross-plugin, undeclared, read-only managed, write-proposing managed
    assert_eq!(
        call(
            &mount,
            "bf.command.invoke",
            json!({ "pluginId": "acme.minimal-p", "commandId": "inspect_board" })
        )
        .unwrap_err()
        .code,
        "WEBUI_CROSS_PLUGIN_FORBIDDEN"
    );
    assert_eq!(
        call(&mount, "bf.command.invoke", json!({ "commandId": "unknown_cmd" }))
            .unwrap_err()
            .code,
        "PLUGIN_COMMAND_NOT_FOUND"
    );
    let ro_res = call(
        &mount,
        "bf.command.invoke",
        json!({ "commandId": "managed_readonly", "args": { "x": 42 } }),
    )
    .unwrap();
    assert_eq!(ro_res["status"], "committed");
    assert_eq!(ro_res["response"]["report"]["echo"]["x"], 42);

    assert_eq!(
        call(
            &mount,
            "bf.command.invoke",
            json!({ "commandId": "managed_write_prop", "args": {} })
        )
        .unwrap_err()
        .code,
        "MANAGED_PLAN_REQUIRED"
    );

    // 3. bf.command.plan -> bf.command.getPlan (same-plugin ok, cross-plugin denied) + requestApply fail-closed
    let sch_ir = json!({
        "irVersion": 1,
        "host": "capture",
        "complete": true,
        "dsnPath": "demo.dsn",
        "rootSchematic": "SCHEMATIC1",
        "pages": [],
        "parts": [{ "objectKey": "part/U1", "refdes": "U1", "hierPath": "/SCHEMATIC1/P1" }]
    });
    let plan = call(
        &mount,
        "bf.command.plan",
        json!({ "commandId": "managed_write_prop", "args": {}, "irOverride": sch_ir }),
    )
    .unwrap();
    let plan_id = plan["planId"].as_str().unwrap().to_string();
    assert_eq!(plan["hasWrites"], true);

    let fetched = call(&mount, "bf.command.getPlan", json!({ "planId": plan_id })).unwrap();
    assert_eq!(fetched["planId"], plan_id);
    assert_eq!(
        call(&mount_min, "bf.command.getPlan", json!({ "planId": plan_id }))
            .unwrap_err()
            .code,
        "WEBUI_CROSS_PLUGIN_FORBIDDEN"
    );
    assert_eq!(
        call(&mount, "bf.command.requestApply", json!({ "planId": plan_id }))
            .unwrap_err()
            .code,
        "WEBUI_HOST_CONFIRMATION_REQUIRED"
    );

    // 4. bf.view.highlight validation & permission checks
    assert_eq!(
        call(
            &mount_min,
            "bf.view.highlight",
            json!({ "host": "capture", "objectKeys": ["part/U1"] })
        )
        .unwrap_err()
        .code,
        "PLUGIN_PERMISSION_DENIED"
    );
    assert_eq!(
        call(
            &mount,
            "bf.view.highlight",
            json!({ "host": "capture", "objectKeys": ["dbid:99999"] })
        )
        .unwrap_err()
        .code,
        "HIGHLIGHT_VALIDATION_FAILED"
    );

    // 5. bf.command.cancel writes out-of-band cancel flag for inflight plugin command
    {
        let mut reg = state.registry.lock().unwrap();
        reg.set_session_state(
            "capture",
            "cap-inst-1",
            &rec.plugin_id,
            super::registry::SessionPluginState::Inflight {
                request_id: "req_cancel_test_1".to_string(),
                operation_id: "op_cancel_test_1".to_string(),
                started_at_ms: 1000,
            },
        );
    }
    let cancel_res = call(
        &mount,
        "bf.command.cancel",
        json!({ "operationId": "op_cancel_test_1" }),
    )
    .unwrap();
    assert_eq!(cancel_res["cancelled"], true);
    assert_eq!(cancel_res["cancelledCount"], 1);
    let expected_flag = super::dropbox::cancel_flag_path_for(&paths.dropbox_dir, "req_cancel_test_1");
    assert!(expected_flag.is_file());
    let _ = fs::remove_file(&expected_flag);

    // 6. bf.fs.* scoped filesystem proxy (read/write/list/stat + scope & traversal enforcement)
    let wr = call(
        &mount,
        "bf.fs.writeText",
        json!({ "path": "$pluginData/reports/bom.csv", "content": "RefDes,Qty\nR1,1\n" }),
    )
    .unwrap();
    assert_eq!(wr["bytesWritten"], 16);
    let rd = call(
        &mount,
        "bf.fs.readText",
        json!({ "path": "$pluginData/reports/bom.csv" }),
    )
    .unwrap();
    assert_eq!(rd["content"], "RefDes,Qty\nR1,1\n");
    let st = call(
        &mount,
        "bf.fs.stat",
        json!({ "path": "$pluginData/reports/bom.csv" }),
    )
    .unwrap();
    assert_eq!(st["exists"], true);
    assert_eq!(st["isFile"], true);
    let lst = call(&mount, "bf.fs.listDir", json!({ "path": "$pluginData/reports" })).unwrap();
    assert_eq!(lst["entries"].as_array().unwrap()[0]["name"], "bom.csv");

    // Ungranted scope ($designDir), traversal (..), missing scope, and unpermitted plugin
    assert_eq!(
        call(&mount, "bf.fs.readText", json!({ "path": "$designDir/secret.dsn" }))
            .unwrap_err()
            .code,
        "FS_SCOPE_NOT_ALLOWED"
    );
    assert_eq!(
        call(&mount, "bf.fs.readText", json!({ "path": "$pluginData/../escape.txt" }))
            .unwrap_err()
            .code,
        "FS_PATH_TRAVERSAL"
    );
    assert_eq!(
        call(&mount, "bf.fs.readText", json!({ "path": "C:/Windows/win.ini" }))
            .unwrap_err()
            .code,
        "FS_SCOPE_REQUIRED"
    );
    assert_eq!(
        call(&mount_min, "bf.fs.readText", json!({ "path": "$pluginData/a.txt" }))
            .unwrap_err()
            .code,
        "PLUGIN_PERMISSION_DENIED"
    );

    // 7. bf.clipboard permission enforcement
    assert_eq!(
        call(&mount_min, "bf.clipboard.readText", json!({}))
            .unwrap_err()
            .code,
        "PLUGIN_PERMISSION_DENIED"
    );
    assert_eq!(
        call(&mount_min, "bf.clipboard.writeText", json!({ "text": "x" }))
            .unwrap_err()
            .code,
        "PLUGIN_PERMISSION_DENIED"
    );

    // 8. bf.host.openExternal HTTPS-only guard & bf.host.revealInExplorer allowlist guard
    let ok_ext = call(
        &mount,
        "bf.host.openExternal",
        json!({ "url": "https://flow.boooom.cn/docs/plugin-sdk/" }),
    )
    .unwrap();
    assert_eq!(ok_ext["opened"], true);
    for bad_url in [
        "http://example.com",
        "file:///C:/Windows/win.ini",
        "javascript:alert(1)",
    ] {
        assert_eq!(
            call(&mount, "bf.host.openExternal", json!({ "url": bad_url }))
                .unwrap_err()
                .code,
            "EXTERNAL_URL_SCHEME_FORBIDDEN"
        );
    }

    // Reveal allowed inside granted $pluginData scope, denied outside
    let rev_scoped = call(
        &mount,
        "bf.host.revealInExplorer",
        json!({ "path": "$pluginData/reports/bom.csv" }),
    )
    .unwrap();
    assert_eq!(rev_scoped["revealed"], true);

    let outside_file = root.join("outside_secret.txt");
    fs::write(&outside_file, b"secret").unwrap();
    assert_eq!(
        call(
            &mount,
            "bf.host.revealInExplorer",
            json!({ "path": outside_file.to_string_lossy().to_string() })
        )
        .unwrap_err()
        .code,
        "REVEAL_PATH_NOT_ALLOWED"
    );
    // Once registered as saved via bf.dialog.saveFile, reveal succeeds for this session only
    let canon_outside = fs::canonicalize(&outside_file).unwrap();
    state
        .webui
        .lock()
        .unwrap()
        .register_saved_path(&mount.session_nonce, canon_outside);
    let rev_saved = call(
        &mount,
        "bf.host.revealInExplorer",
        json!({ "path": outside_file.to_string_lossy().to_string() }),
    )
    .unwrap();
    assert_eq!(rev_saved["revealed"], true);
    assert_eq!(
        call(
            &mount_min,
            "bf.host.revealInExplorer",
            json!({ "path": outside_file.to_string_lossy().to_string() })
        )
        .unwrap_err()
        .code,
        "REVEAL_PATH_NOT_ALLOWED"
    );

    // 9. bf.eda.getSessions returns valid structure
    let eda_sess = call(&mount, "bf.eda.getSessions", json!({})).unwrap();
    assert!(eda_sess["sessions"].is_array());

    // 10. Incoming pick event validation & lease consumption
    {
        let mut picks = state.picks.lock().unwrap();
        picks
            .acquire_lease(super::pick_session::PickLease {
                pick_id: "pick_e2e_1".to_string(),
                session_id: "allegro-e2e".to_string(),
                pipe_name: r"\\.\pipe\boomflow-test-allegro-e2e".to_string(),
                plugin_id: rec.plugin_id.clone(),
                mode: "refdes".to_string(),
                document_epoch: 2,
                started_at_ms: 1000,
            })
            .unwrap();
    }
    let normalized_pick = super::pick_session::handle_incoming_pick_event(
        &state,
        "allegro-e2e",
        "pick.result",
        &json!({ "pickId": "pick_e2e_1", "documentEpoch": 2, "data": { "refdes": "U7" } }),
    )
    .unwrap();
    assert_eq!(normalized_pick["pluginId"], rec.plugin_id);
    assert_eq!(normalized_pick["data"]["refdes"], "U7");
    assert!(state
        .picks
        .lock()
        .unwrap()
        .active_lease_for_session("allegro-e2e")
        .is_none());

    // 11. Local Dev Directory Mount & Hot-Reload (consent preserved vs permission escalation)
    let dev_src = create_webui_plugin_dir(
        &root,
        "acme.dev-hot",
        json!({ "allegro.read": "Read board IR" }),
        &[],
    );
    let dev_installed = state
        .registry
        .lock()
        .unwrap()
        .install_dev_dir(&paths, &dev_src)
        .unwrap();
    assert_eq!(dev_installed.source_id, "local-dev");
    assert!(dev_installed.dev_source_dir.is_some());
    state
        .registry
        .lock()
        .unwrap()
        .enable_plugin(&paths, "acme.dev-hot", true)
        .unwrap();

    // Modify UI only -> hot reload preserves Enabled without re-consent
    fs::write(
        dev_src.join("ui").join("index.html"),
        b"<!doctype html><html><body>Updated UI v2</body></html>",
    )
    .unwrap();
    let (reloaded, escalated) = state
        .registry
        .lock()
        .unwrap()
        .reload_dev_dir(&paths, "acme.dev-hot")
        .unwrap();
    assert!(!escalated);
    assert_eq!(reloaded.status, super::registry::PluginInstallStatus::Enabled);
    assert_ne!(reloaded.package_digest, dev_installed.package_digest);

    // Escalate permissions by adding capture.write -> hot reload forces PendingConsent
    let mut mf: Value =
        serde_json::from_slice(&fs::read(dev_src.join("boomflow-plugin.json")).unwrap()).unwrap();
    mf["permissions"]["capture.write"] = json!("Escalated write permission");
    fs::write(
        dev_src.join("boomflow-plugin.json"),
        serde_json::to_vec_pretty(&mf).unwrap(),
    )
    .unwrap();
    let (reloaded_esc, escalated2) = state
        .registry
        .lock()
        .unwrap()
        .reload_dev_dir(&paths, "acme.dev-hot")
        .unwrap();
    assert!(escalated2);
    assert_eq!(
        reloaded_esc.status,
        super::registry::PluginInstallStatus::PendingConsent
    );

    let _ = fs::remove_dir_all(&root);
}

#[cfg(windows)]
#[test]
fn webui_bf_command_invoke_calls_capture_native_tcl_over_named_pipe_v2_e2e() {
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;

    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;
    const ERROR_PIPE_CONNECTED: u32 = 535;

    #[link(name = "kernel32")]
    #[allow(clashing_extern_declarations)]
    extern "system" {
        fn CreateNamedPipeW(
            name: *const u16,
            open_mode: u32,
            pipe_mode: u32,
            max_instances: u32,
            out_buf_size: u32,
            in_buf_size: u32,
            default_timeout: u32,
            security_attrs: *const c_void,
        ) -> *mut c_void;
        fn ConnectNamedPipe(pipe: *mut c_void, overlapped: *mut c_void) -> i32;
        fn ReadFile(
            file: *mut c_void,
            buffer: *mut u8,
            bytes_to_read: u32,
            bytes_read: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn WriteFile(
            file: *mut c_void,
            buffer: *const u8,
            bytes_to_write: u32,
            bytes_written: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn FlushFileBuffers(file: *mut c_void) -> i32;
        fn DisconnectNamedPipe(pipe: *mut c_void) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    let (state, root) = new_p4_test_state();
    let paths = state.storage_paths().unwrap();
    let dir = create_hybrid_capture_webui_plugin_dir(&root, "acme.capture-hybrid");
    let rec = install_plugin_dir(&state, &dir, "local", true);
    let mount = WebUiSessionManager::mount(&state, &rec.plugin_id, None).unwrap();

    let pipe_name = format!(
        r"\\.\pipe\boomflow-test-capture-{}",
        uuid::Uuid::new_v4().simple()
    );
    let instance_id = format!("cap-e2e-{}", uuid::Uuid::new_v4().simple());

    // Write discovery JSON for this mock Capture v2 session
    let discovery_rec = json!({
        "protocolVersion": 2,
        "authMode": "named-pipe-sid",
        "pipeName": pipe_name,
        "tcpPort": 8330,
        "bridge": "boomflow-capture-bridge",
        "instanceId": instance_id,
        "pid": std::process::id(),
        "designName": "controller_rev2.dsn",
        "capabilities": ["named-pipe-v2", "dropbox-v1"]
    });
    fs::write(
        paths.discovery_dir.join("capture-e2e.json"),
        serde_json::to_vec_pretty(&discovery_rec).unwrap(),
    )
    .unwrap();

    // Seed IR cache for this Capture session so we verify post-invoke invalidation
    {
        let mut ir_cache = state.ir.lock().unwrap();
        let snap = super::ir_service::CollectedIrSnapshot {
            snapshot_id: "snap_seed".to_string(),
            session_id: instance_id.clone(),
            design_identity: "controller_rev2.dsn".to_string(),
            document_epoch: 1,
            design_revision: 1,
            revision_source: "observed".to_string(),
            host: "capture".to_string(),
            target_pipe_name: Some(pipe_name.clone()),
            raw: json!({ "irVersion": 1, "parts": [] }),
            read_set_digest: "abc".to_string(),
        };
        ir_cache.put(
            super::ir_service::IrCacheKey {
                session_id: instance_id.clone(),
                design_identity: "controller_rev2.dsn".to_string(),
                document_epoch: 1,
                projection_key: "*".to_string(),
                scope_tag: "schematic".to_string(),
            },
            snap,
        );
        assert_eq!(ir_cache.len(), 1);
    }

    // Create Named Pipe BEFORE spawning server thread so connect never races
    let wide: Vec<u16> = OsStr::new(&pipe_name).encode_wide().chain(Some(0)).collect();
    let pipe_raw = unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            65536,
            65536,
            5000,
            std::ptr::null(),
        )
    };
    assert_ne!(pipe_raw, INVALID_HANDLE_VALUE, "CreateNamedPipeW failed");
    let pipe_addr = pipe_raw as usize;

    let dropbox_dir_srv = paths.dropbox_dir.clone();
    let pipe_name_srv = pipe_name.clone();
    let inst_srv = instance_id.clone();

    let server_thread = thread::spawn(move || {
        let h = pipe_addr as *mut c_void;
        let connected = unsafe { ConnectNamedPipe(h, std::ptr::null_mut()) };
        if connected == 0 {
            let err = unsafe { GetLastError() };
            assert_eq!(err, ERROR_PIPE_CONNECTED, "ConnectNamedPipe failed: {err}");
        }

        let write_line = |val: &Value| {
            let mut bytes = serde_json::to_vec(val).unwrap();
            bytes.push(b'\n');
            let mut written: u32 = 0;
            let ok = unsafe {
                WriteFile(h, bytes.as_ptr(), bytes.len() as u32, &mut written, std::ptr::null_mut())
            };
            assert!(ok != 0 && written as usize == bytes.len());
            unsafe {
                FlushFileBuffers(h);
            }
        };

        let mut buf = Vec::<u8>::new();
        let mut read_line = || -> Value {
            let mut tmp = [0u8; 4096];
            loop {
                if let Some(pos) = buf.iter().position(|&b| b == b'\n') {
                    let line: Vec<u8> = buf.drain(..=pos).collect();
                    let s = String::from_utf8(line).unwrap();
                    return serde_json::from_str(s.trim()).unwrap();
                }
                let mut n: u32 = 0;
                let ok = unsafe {
                    ReadFile(h, tmp.as_mut_ptr(), tmp.len() as u32, &mut n, std::ptr::null_mut())
                };
                assert!(ok != 0 && n > 0, "ReadFile failed on mock Capture pipe");
                buf.extend_from_slice(&tmp[..n as usize]);
            }
        };

        // 1. Send v2 hello frame
        write_line(&json!({
            "type": "hello",
            "protocolVersion": 2,
            "authMode": "named-pipe-sid",
            "bridge": "boomflow-capture-bridge",
            "instanceId": inst_srv,
            "pid": std::process::id(),
            "pipeName": pipe_name_srv,
            "tcpPort": 8330,
            "designName": "controller_rev2.dsn",
            "capabilities": ["named-pipe-v2", "dropbox-v1"]
        }));

        // 2. Receive builtin `pluginSetDropboxDir`
        let frame1 = read_line();
        assert_eq!(frame1["channel"], "builtin");
        assert_eq!(frame1["command"], "pluginSetDropboxDir");
        write_line(&json!({
            "id": frame1["id"],
            "status": "OK",
            "result": { "ok": true, "code": "OK", "data": { "dropboxDir": frame1["params"]["dropboxDir"] }, "error": null }
        }));

        // 3. Receive builtin `pluginRegister` with ALL Capture Tcl commands of the plugin
        let frame2 = read_line();
        assert_eq!(frame2["channel"], "builtin");
        assert_eq!(frame2["command"], "pluginRegister");
        let reg_cmds: Vec<String> =
            serde_json::from_value(frame2["params"]["commands"].clone()).unwrap();
        assert!(reg_cmds.contains(&"::BoomFlowPlugin::acme_capture_hybrid::run_primary".to_string()));
        assert!(reg_cmds.contains(&"::BoomFlowPlugin::acme_capture_hybrid::run_sibling".to_string()));
        write_line(&json!({
            "id": frame2["id"],
            "status": "OK",
            "result": { "ok": true, "code": "OK", "data": { "registered": reg_cmds.len() }, "error": null }
        }));

        // 4. Receive `channel: "plugin"` with Drop-box handle and verify Drop-box JSON payload
        let frame3 = read_line();
        assert_eq!(frame3["channel"], "plugin");
        let handle = frame3["dropboxHandle"].as_str().unwrap();
        let req_path = dropbox_dir_srv.join(format!("{handle}.json"));
        let dropbox_json: Value = serde_json::from_slice(&fs::read(&req_path).unwrap()).unwrap();
        assert_eq!(
            dropbox_json["function"],
            "::BoomFlowPlugin::acme_capture_hybrid::run_primary"
        );
        assert_eq!(dropbox_json["args"]["refdes"], "U1");
        assert_eq!(dropbox_json["args"]["action"], "annotate");

        write_line(&json!({
            "id": frame3["id"],
            "status": "OK",
            "result": {
                "ok": true,
                "code": "OK",
                "data": { "updated": 3, "refdes": "U1", "engine": "capture-tcl" },
                "error": null
            }
        }));

        unsafe {
            DisconnectNamedPipe(h);
            CloseHandle(h);
        }
    });

    // Trigger bf.command.invoke from the isolated WebUI RPC endpoint
    let invoke_res = handle_webui_rpc(
        &state,
        &WebUiRpcPayload {
            session_nonce: mount.session_nonce.clone(),
            channel_token: mount.channel_token.clone(),
            mount_generation: mount.mount_generation,
            method: "bf.command.invoke".to_string(),
            params: json!({
                "commandId": "run_tcl_primary",
                "args": { "refdes": "U1", "action": "annotate" },
                "targetPipeName": pipe_name
            }),
        },
    )
    .unwrap();

    server_thread.join().unwrap();

    assert_eq!(invoke_res["status"], "committed");
    assert_eq!(invoke_res["sessionBlocked"], false);
    assert_eq!(invoke_res["response"]["updated"], 3);
    assert_eq!(invoke_res["response"]["refdes"], "U1");
    assert_eq!(invoke_res["response"]["engine"], "capture-tcl");

    // Verify IR cache for this Capture session was invalidated after native command commit
    assert_eq!(state.ir.lock().unwrap().len(), 0);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn webui_hotkey_rpc_sync_conflict_pause_and_unmount_cleanup() {
    let (state, root) = new_p4_test_state();
    let dir_a = create_webui_plugin_dir(
        &root,
        "acme.hotkey-a",
        json!({ "allegro.read": "Read", "capture.read": "Read" }),
        &[],
    );
    let dir_b = create_webui_plugin_dir(
        &root,
        "acme.hotkey-b",
        json!({ "allegro.read": "Read", "capture.read": "Read" }),
        &[],
    );
    install_plugin_dir(&state, &dir_a, "local", true);
    install_plugin_dir(&state, &dir_b, "local", true);

    let mount_a = WebUiSessionManager::mount(&state, "acme.hotkey-a", None).unwrap();
    let mount_b = WebUiSessionManager::mount(&state, "acme.hotkey-b", None).unwrap();

    let call = |m: &super::webui::WebUiMountDto, method: &str, params: Value| {
        handle_webui_rpc(
            &state,
            &WebUiRpcPayload {
                session_nonce: m.session_nonce.clone(),
                channel_token: m.channel_token.clone(),
                mount_generation: m.mount_generation,
                method: method.to_string(),
                params,
            },
        )
    };

    // 1. Host info advertises sdk.hotkey.v1
    let info = call(&mount_a, "bf.host.info", json!({})).unwrap();
    assert!(
        info["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str() == Some("sdk.hotkey.v1"))
    );

    // 2. Reserved & bare shortcuts are strictly rejected
    let err_reserved = call(
        &mount_a,
        "bf.hotkey.sync",
        json!({
            "enabled": true,
            "scope": "capture",
            "bindings": [{ "action": "copy", "shortcut": "Ctrl+C" }]
        }),
    )
    .unwrap_err();
    assert_eq!(err_reserved.code, "HOTKEY_INVALID_SHORTCUT");

    let err_scope = call(
        &mount_a,
        "bf.hotkey.sync",
        json!({
            "enabled": true,
            "scope": "global",
            "bindings": [{ "action": "mark", "shortcut": "Alt+N" }]
        }),
    )
    .unwrap_err();
    assert_eq!(err_scope.code, "HOTKEY_INVALID_SCOPE");

    // 3. Valid window-scoped bindings register cleanly
    let synced = call(
        &mount_a,
        "bf.hotkey.sync",
        json!({
            "enabled": true,
            "scope": "capture",
            "includeBoomflow": true,
            "bindings": [
                { "action": "mark", "shortcut": "alt+n", "label": "Mark NC" },
                { "action": "clear", "shortcut": "alt+p", "label": "Clear NC" },
                { "action": "toggle", "shortcut": "ctrl+shift+q" }
            ]
        }),
    )
    .unwrap();
    assert_eq!(synced["boundCount"], 3);
    assert_eq!(synced["scope"], "capture");
    assert_eq!(synced["includeBoomflow"], true);
    assert_eq!(synced["paused"], false);
    assert_eq!(synced["bindings"][0]["shortcut"], "Alt+N");
    assert_eq!(synced["bindings"][2]["shortcut"], "Ctrl+Shift+Q");

    // 4. Another mounted plugin attempting the same shortcut on overlapping scope gets HOTKEY_CONFLICT
    let err_conflict = call(
        &mount_b,
        "bf.hotkey.sync",
        json!({
            "enabled": true,
            "scope": "cadence",
            "bindings": [{ "action": "other_mark", "shortcut": "Alt+N" }]
        }),
    )
    .unwrap_err();
    assert_eq!(err_conflict.code, "HOTKEY_CONFLICT");

    // Non-overlapping scope (allegro without BoomFlow) is allowed
    let non_overlap = call(
        &mount_b,
        "bf.hotkey.sync",
        json!({
            "enabled": true,
            "scope": "allegro",
            "includeBoomflow": false,
            "bindings": [{ "action": "pcb_mark", "shortcut": "Alt+N" }]
        }),
    )
    .unwrap();
    assert_eq!(non_overlap["boundCount"], 1);

    // 5. Pause & resume work cleanly
    let paused = call(&mount_a, "bf.hotkey.setPaused", json!({ "paused": true })).unwrap();
    assert_eq!(paused["paused"], true);
    assert_eq!(paused["active"], false);
    let resumed = call(&mount_a, "bf.hotkey.setPaused", json!({ "paused": false })).unwrap();
    assert_eq!(resumed["paused"], false);

    // 6. Unmounting session A immediately releases its bindings so session B can claim Alt+N on capture
    assert!(state.webui.lock().unwrap().unmount(&mount_a.session_nonce));
    let status_after_unmount = super::hotkey::get_session_status(&mount_a.session_nonce).unwrap();
    assert_eq!(status_after_unmount.bound_count, 0);

    let rebind_b = call(
        &mount_b,
        "bf.hotkey.sync",
        json!({
            "enabled": true,
            "scope": "capture",
            "bindings": [{ "action": "mark", "shortcut": "Alt+N" }]
        }),
    )
    .unwrap();
    assert_eq!(rebind_b["boundCount"], 1);

    // 7. bf.hotkey.clear removes session B bindings
    let cleared = call(&mount_b, "bf.hotkey.clear", json!({})).unwrap();
    assert_eq!(cleared["boundCount"], 0);
    assert_eq!(cleared["active"], false);

    state.webui.lock().unwrap().revoke_all_sessions();
    let _ = fs::remove_dir_all(&root);
}
