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
