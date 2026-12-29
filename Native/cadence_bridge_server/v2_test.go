package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sendTCPRequestWithKey(t *testing.T, port int, key string, req map[string]any) map[string]any {
	t.Helper()
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		t.Fatalf("dial %d: %v", port, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))

	reader := bufio.NewReader(conn)
	chLine, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read challenge: %v", err)
	}
	var ch struct {
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal([]byte(chLine), &ch); err != nil || ch.Challenge == "" {
		t.Fatalf("invalid challenge %q: %v", chLine, err)
	}

	req["hmac"] = computeHMACWithKey(key, ch.Challenge)
	raw, _ := json.Marshal(req)
	if _, err := conn.Write(append(raw, '\n')); err != nil {
		t.Fatalf("write request: %v", err)
	}

	respLine, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	var resp map[string]any
	if err := json.Unmarshal([]byte(respLine), &resp); err != nil {
		t.Fatalf("unmarshal response %q: %v", respLine, err)
	}
	return resp
}

func openEventSubscriberWithKey(t *testing.T, port int, key string, topics []string) (net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		t.Fatalf("dial subscriber %d: %v", port, err)
	}
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	reader := bufio.NewReader(conn)
	chLine, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read subscriber challenge: %v", err)
	}
	var ch struct {
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal([]byte(chLine), &ch); err != nil || ch.Challenge == "" {
		t.Fatalf("invalid subscriber challenge %q: %v", chLine, err)
	}
	subReq := map[string]any{
		"id":      "sub-v2",
		"command": "subscribe",
		"params":  map[string]any{"topics": topics},
		"hmac":    computeHMACWithKey(key, ch.Challenge),
	}
	raw, _ := json.Marshal(subReq)
	if _, err := conn.Write(append(raw, '\n')); err != nil {
		t.Fatalf("write subscribe: %v", err)
	}
	ackLine, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read subscribe ack: %v", err)
	}
	var ack map[string]any
	if err := json.Unmarshal([]byte(ackLine), &ack); err != nil || ack["status"] != "OK" {
		t.Fatalf("unexpected subscribe ack: %q (%v)", ackLine, err)
	}
	return conn, reader
}

func pickFreePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestDiscoveryRecordLifecycle(t *testing.T) {
	discDir := t.TempDir()
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	freePort := pickFreePort(t)
	cfg := config{
		mode:         "allegro",
		instanceID:   "inst-disc-1",
		designName:   "board_a.brd",
		portStart:    freePort,
		portEnd:      freePort + 5,
		disablePipe:  true,
		discoveryDir: discDir,
		installID:    "portable-v2",
	}
	srv := newAllegroServer(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- srv.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	discPath := discoveryFilePath(discDir, "allegro", os.Getpid())
	raw, err := os.ReadFile(discPath)
	if err != nil {
		t.Fatalf("expected discovery file %s: %v", discPath, err)
	}

	// Ensure no stray temp files remain
	entries, err := os.ReadDir(discDir)
	if err != nil {
		t.Fatalf("readdir %s: %v", discDir, err)
	}
	if len(entries) != 1 || entries[0].Name() != filepath.Base(discPath) {
		t.Fatalf("unexpected files in discoveryDir: %v", entries)
	}

	var rec discoveryRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("unmarshal discovery record: %v", err)
	}
	if rec.ProtocolVersion != 2 ||
		rec.TCPPort != port ||
		rec.Bridge != allegroBridgeSignature ||
		rec.InstanceID != "inst-disc-1" ||
		rec.PID != os.Getpid() ||
		rec.InstallID != "portable-v2" ||
		rec.DesignName != "board_a.brd" ||
		rec.CreatedAtMs <= 0 ||
		len(rec.Capabilities) == 0 {
		t.Fatalf("unexpected discovery record: %+v", rec)
	}

	// NOTIFY:designName updates the discovery record atomically
	_, _ = io.WriteString(stdinW, "NOTIFY:designName:board_b.brd\n")
	deadline := time.Now().Add(1 * time.Second)
	updated := false
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(discPath)
		if err == nil {
			var r2 discoveryRecord
			if json.Unmarshal(b, &r2) == nil && r2.DesignName == "board_b.brd" {
				updated = true
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !updated {
		t.Fatalf("discovery record designName did not update to board_b.brd")
	}

	// Shutdown removes the discovery file cleanly
	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("server error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("server did not exit")
	}

	if _, err := os.Stat(discPath); !os.IsNotExist(err) {
		t.Fatalf("expected discovery file %s to be removed on shutdown, stat err=%v", discPath, err)
	}

	// Capture mode discovery record atomic write + cleanup on shutdown
	capDiscDir := t.TempDir()
	capInR, capInW := io.Pipe()
	capOutR, capOutW := io.Pipe()
	var capErr bytes.Buffer
	capPort := pickFreePort(t)
	capRouter := newCaptureRouter(config{
		mode:         "capture",
		instanceID:   "cap-disc-1",
		port:         capPort,
		disablePipe:  true,
		discoveryDir: capDiscDir,
		installID:    "installed-v2",
	}, capInR, capOutW, &capErr)
	capDone := make(chan error, 1)
	go func() { capDone <- capRouter.run() }()
	_ = waitReadyPort(t, bufio.NewReader(capOutR))

	capDiscPath := discoveryFilePath(capDiscDir, "capture", os.Getpid())
	capRaw, err := os.ReadFile(capDiscPath)
	if err != nil {
		t.Fatalf("expected capture discovery file %s: %v", capDiscPath, err)
	}
	var capRec discoveryRecord
	if err := json.Unmarshal(capRaw, &capRec); err != nil {
		t.Fatalf("unmarshal capture discovery: %v", err)
	}
	if capRec.Bridge != captureBridgeSignature || capRec.TCPPort != capPort || capRec.InstallID != "installed-v2" {
		t.Fatalf("unexpected capture discovery record: %+v", capRec)
	}
	_ = capInW.Close()
	<-capDone
	if _, err := os.Stat(capDiscPath); !os.IsNotExist(err) {
		t.Fatalf("expected capture discovery file %s removed on shutdown", capDiscPath)
	}
}

func TestHMACKeyFileCreationLoadingAndAuth(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "nested", "bridge.hmac.key")

	// 1. Flag parsing + automatic 32-byte CSPRNG hex creation
	cfg, err := parseFlags([]string{
		"--mode", "allegro",
		"--instance-id", "inst-key-1",
		"--port-start", fmt.Sprintf("%d", pickFreePort(t)),
		"--disable-pipe",
		"--disable-discovery",
		"--hmac-key-file", keyPath,
	})
	if err != nil {
		t.Fatalf("parseFlags failed: %v", err)
	}
	cfg.portEnd = cfg.portStart + 5

	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer
	srv := newAllegroServer(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- srv.run()
	}()
	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	keyRaw, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("expected key file to be created at %s: %v", keyPath, err)
	}
	generatedKey := strings.TrimSpace(string(keyRaw))
	if len(generatedKey) != 64 {
		t.Fatalf("expected 64-char hex CSPRNG key (32 bytes), got len=%d (%q)", len(generatedKey), generatedKey)
	}

	// Legacy default key MUST fail when --hmac-key-file is active
	legacyResp := sendTCPRequestWithKey(t, port, bridgeHMACKey, map[string]any{
		"id":      "req-legacy",
		"command": "ping",
	})
	if legacyResp["error"] != "AUTH_FAILED" {
		t.Fatalf("expected AUTH_FAILED for legacy key, got %v", legacyResp)
	}

	// Keyfile HMAC succeeds and authorizes v2 plugin channel
	okResp := sendTCPRequestWithKey(t, port, generatedKey, map[string]any{
		"id":      "req-kf-ping",
		"command": "ping",
	})
	resMap := okResp["result"].(map[string]any)
	if resMap["authMode"] != authModeHMACKeyFile || resMap["protocolVersion"] != float64(2) {
		t.Fatalf("unexpected keyfile ping result: %v", resMap)
	}

	// Plugin request succeeds over keyfile-authenticated TCP
	handle := "req_00112233445566778899aabbccddeeff"
	plugRespCh := make(chan map[string]any, 1)
	go func() {
		plugRespCh <- sendTCPRequestWithKey(t, port, generatedKey, map[string]any{
			"id":            "req-kf-plug",
			"channel":       "plugin",
			"dropboxHandle": handle,
			"timeout":       3000,
		})
	}()
	frame, err := outReader.ReadString('\n')
	if err != nil || strings.TrimSpace(frame) != "PLUGIN:req-kf-plug:"+handle {
		t.Fatalf("unexpected plugin frame over keyfile TCP: %q (%v)", frame, err)
	}
	_, _ = io.WriteString(stdinW, "RESPONSE:req-kf-plug:OK:\"done\"\n")
	if pr := <-plugRespCh; pr["status"] != "OK" {
		t.Fatalf("unexpected plugin resp: %v", pr)
	}

	_ = stdinW.Close()
	<-done

	// 2. Loading an EXISTING key file preserves exact key (trimmed)
	presetPath := filepath.Join(t.TempDir(), "existing.key")
	if err := os.WriteFile(presetPath, []byte("  custom-secret-key-9999  \r\n"), 0o600); err != nil {
		t.Fatalf("write preset key: %v", err)
	}
	loaded, err := loadOrCreateHMACKey(presetPath)
	if err != nil || loaded != "custom-secret-key-9999" {
		t.Fatalf("loadOrCreateHMACKey existing = %q, %v", loaded, err)
	}

	// 3. Empty key file fails
	emptyPath := filepath.Join(t.TempDir(), "empty.key")
	if err := os.WriteFile(emptyPath, []byte("   \n"), 0o600); err != nil {
		t.Fatalf("write empty key: %v", err)
	}
	if _, err := loadOrCreateHMACKey(emptyPath); err == nil {
		t.Fatalf("expected error on empty hmac key file")
	}
}

func TestDropboxHandleValidationAndInjectionRejection(t *testing.T) {
	validHandle := "req_0123456789abcdef0123456789abcdef"
	if err := validateDropboxHandle(validHandle); err != nil {
		t.Fatalf("valid handle rejected: %v", err)
	}

	invalidHandles := []struct {
		name   string
		handle string
	}{
		{"empty", ""},
		{"short", "req_0123456789abcdef"},
		{"long", validHandle + "0"},
		{"uppercase", "req_0123456789ABCDEF0123456789abcdef"},
		{"wrong_prefix", "abc_0123456789abcdef0123456789abcdef"},
		{"leading_space", " " + validHandle},
		{"trailing_space", validHandle + " "},
		{"newline", validHandle + "\n"},
		{"path_traversal", "../" + validHandle},
		{"slash_in_handle", "req_0123456789abcdef/123456789abcdef"},
		{"quote_injection", `req_0123456789abcdef") (load "evil.il`},
		{"raw_progn", `progn(load("evil.il"))`},
		{"non_hex", "req_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"},
	}
	for _, tc := range invalidHandles {
		if err := validateDropboxHandle(tc.handle); err == nil {
			t.Errorf("case %s: expected invalid handle %q to be rejected", tc.name, tc.handle)
		}
	}

	// End-to-end rejection tests against live server (both legacy TCP and v2 keyfile TCP)
	keyPath := filepath.Join(t.TempDir(), "plug.key")
	if err := os.WriteFile(keyPath, []byte("test-v2-key-0123456789abcdef\n"), 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}

	// A. Legacy TCP MUST reject channel == "plugin" even with a valid handle
	stdinRLeg, stdinWLeg := io.Pipe()
	stdoutRLeg, stdoutWLeg := io.Pipe()
	var stderrLeg bytes.Buffer
	legPort := pickFreePort(t)
	legSrv := newAllegroServer(config{
		mode:        "allegro",
		instanceID:  "inst-leg-deny",
		portStart:   legPort,
		portEnd:     legPort + 5,
		disablePipe: true,
	}, stdinRLeg, stdoutWLeg, &stderrLeg)
	legDone := make(chan error, 1)
	go func() { legDone <- legSrv.run() }()
	legOut := bufio.NewReader(stdoutRLeg)
	pLeg := waitReadyPort(t, legOut)

	denyResp := sendTCPRequest(t, pLeg, map[string]any{
		"id":            "leg-plug-1",
		"channel":       "plugin",
		"dropboxHandle": validHandle,
	}, false)
	if denyResp["error"] != "PLUGIN_CHANNEL_FORBIDDEN" {
		t.Fatalf("expected PLUGIN_CHANNEL_FORBIDDEN on legacy TCP, got %v", denyResp)
	}
	_ = stdinWLeg.Close()
	<-legDone

	// B. Authorized v2 TCP MUST reject progn/load commands and invalid handles without emitting anything to stdout
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer
	v2Port := pickFreePort(t)
	srv := newAllegroServer(config{
		mode:        "allegro",
		instanceID:  "inst-v2-val",
		portStart:   v2Port,
		portEnd:     v2Port + 5,
		disablePipe: true,
		hmacKeyFile: keyPath,
	}, stdinR, stdoutW, &stderrBuf)
	done := make(chan error, 1)
	go func() { done <- srv.run() }()
	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	v2Key := "test-v2-key-0123456789abcdef"
	badPluginReqs := []struct {
		name      string
		req       map[string]any
		wantError string
	}{
		{
			name: "raw_progn_command",
			req: map[string]any{
				"id":            "bad-1",
				"channel":       "plugin",
				"command":       `progn(load("evil.il"))`,
				"dropboxHandle": validHandle,
			},
			wantError: "INVALID_PLUGIN_REQUEST",
		},
		{
			name: "raw_load_command",
			req: map[string]any{
				"id":            "bad-2",
				"channel":       "plugin",
				"command":       `load("C:/evil.il")`,
				"dropboxHandle": validHandle,
			},
			wantError: "INVALID_PLUGIN_REQUEST",
		},
		{
			name: "missing_handle",
			req: map[string]any{
				"id":      "bad-3",
				"channel": "plugin",
			},
			wantError: "INVALID_DROPBOX_HANDLE",
		},
		{
			name: "traversal_handle",
			req: map[string]any{
				"id":            "bad-4",
				"channel":       "plugin",
				"dropboxHandle": "../" + validHandle,
			},
			wantError: "INVALID_DROPBOX_HANDLE",
		},
		{
			name: "colon_in_req_id",
			req: map[string]any{
				"id":            "bad:injected",
				"channel":       "plugin",
				"dropboxHandle": validHandle,
			},
			wantError: "INVALID_REQUEST",
		},
	}

	for _, tc := range badPluginReqs {
		resp := sendTCPRequestWithKey(t, port, v2Key, tc.req)
		if resp["error"] != tc.wantError {
			t.Errorf("case %s: got error=%v, want %q (full=%v)", tc.name, resp["error"], tc.wantError, resp)
		}
	}

	// Ensure NONE of the rejected requests emitted anything to stdout by verifying the next valid ping/command is the first stdout line
	goodRespCh := make(chan map[string]any, 1)
	go func() {
		goodRespCh <- sendTCPRequestWithKey(t, port, v2Key, map[string]any{
			"id":            "good-after-bad",
			"channel":       "plugin",
			"dropboxHandle": validHandle,
			"timeout":       3000,
		})
	}()
	line, err := outReader.ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "PLUGIN:good-after-bad:"+validHandle {
		t.Fatalf("expected only good-after-bad on stdout, got %q (%v)", line, err)
	}
	_, _ = io.WriteString(stdinW, "RESPONSE:good-after-bad:OK:\"ok\"\n")
	if gr := <-goodRespCh; gr["status"] != "OK" {
		t.Fatalf("unexpected good resp: %v", gr)
	}

	_ = stdinW.Close()
	<-done
}

func TestAllegroTimeoutUnknownAutoReconcileOnLateResponse(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "timeout-auto.key")
	v2Key := "timeout-auto-reconcile-secret-key"
	if err := os.WriteFile(keyPath, []byte(v2Key+"\n"), 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}

	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer
	freePort := pickFreePort(t)
	srv := newAllegroServer(config{
		mode:        "allegro",
		instanceID:  "inst-timeout-auto",
		portStart:   freePort,
		portEnd:     freePort + 5,
		disablePipe: true,
		hmacKeyFile: keyPath,
	}, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() { done <- srv.run() }()
	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	// Subscribe to bridge.* lifecycle events
	subConn, subReader := openEventSubscriberWithKey(t, port, v2Key, []string{"bridge.*"})
	defer subConn.Close()

	// Continuously read stdout lines into a channel so we can assert NOTHING is dispatched while blocked
	stdoutLines := make(chan string, 16)
	go func() {
		for {
			ln, err := outReader.ReadString('\n')
			if err != nil {
				close(stdoutLines)
				return
			}
			stdoutLines <- strings.TrimSpace(ln)
		}
	}()

	// 1. Dispatch plugin write request with short timeout (220ms)
	handle := "req_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	slowRespCh := make(chan map[string]any, 1)
	go func() {
		slowRespCh <- sendTCPRequestWithKey(t, port, v2Key, map[string]any{
			"id":            "plug-slow-1",
			"channel":       "plugin",
			"dropboxHandle": handle,
			"operationId":   "op-write-100",
			"timeout":       220,
		})
	}()

	firstLine := <-stdoutLines
	if firstLine != "PLUGIN:plug-slow-1:"+handle {
		t.Fatalf("unexpected first frame: %q", firstLine)
	}

	// 2. Queue a follow-up request while plug-slow-1 is active
	nextRespCh := make(chan map[string]any, 1)
	go func() {
		nextRespCh <- sendTCPRequestWithKey(t, port, v2Key, map[string]any{
			"id":      "req-queued-after",
			"command": "boomflow_ping()",
			"timeout": 5000,
		})
	}()
	time.Sleep(40 * time.Millisecond)

	// 3. plug-slow-1 times out -> MUST return TIMEOUT_UNKNOWN + sessionBlocked=true + emit bridge.session_blocked
	slowResp := <-slowRespCh
	if slowResp["error"] != "TIMEOUT_UNKNOWN" ||
		slowResp["operationId"] != "op-write-100" ||
		slowResp["sessionBlocked"] != true {
		t.Fatalf("expected TIMEOUT_UNKNOWN with sessionBlocked=true, got %v", slowResp)
	}

	evLine1, err := subReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read session_blocked event: %v", err)
	}
	var evBlocked map[string]any
	if err := json.Unmarshal([]byte(evLine1), &evBlocked); err != nil {
		t.Fatalf("unmarshal evBlocked: %v", err)
	}
	if evBlocked["event"] != "bridge.session_blocked" {
		t.Fatalf("expected bridge.session_blocked, got %v", evBlocked)
	}

	// 4. Verify status reports sessionBlocked=true and queued request MUST NOT be dispatched!
	st := sendTCPRequestWithKey(t, port, v2Key, map[string]any{"id": "st-1", "command": "status"})
	stRes := st["result"].(map[string]any)
	if stRes["sessionBlocked"] != true ||
		stRes["unknownRequestId"] != "plug-slow-1" ||
		stRes["unknownOperationId"] != "op-write-100" ||
		stRes["busy"] != true {
		t.Fatalf("unexpected blocked status: %v", stRes)
	}

	select {
	case leaked := <-stdoutLines:
		t.Fatalf("queued request MUST NOT be dispatched while sessionBlockedUnknown=true, got %q", leaked)
	case <-time.After(300 * time.Millisecond):
		// Expected: queue remains blocked!
	}

	// 5. Late RESPONSE for plug-slow-1 finally arrives -> auto-reconciles AND dispatches req-queued-after!
	_, _ = io.WriteString(stdinW, `RESPONSE:plug-slow-1:OK:"committed"`+"\n")

	evLine2, err := subReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read session_reconciled event: %v", err)
	}
	var evReconciled map[string]any
	if err := json.Unmarshal([]byte(evLine2), &evReconciled); err != nil {
		t.Fatalf("unmarshal evReconciled: %v", err)
	}
	if evReconciled["event"] != "bridge.session_reconciled" {
		t.Fatalf("expected bridge.session_reconciled, got %v", evReconciled)
	}
	recPayload := evReconciled["payload"].(map[string]any)
	if recPayload["reason"] != "late_response" ||
		recPayload["requestId"] != "plug-slow-1" ||
		recPayload["operationId"] != "op-write-100" ||
		recPayload["lateStatus"] != "OK" {
		t.Fatalf("unexpected reconciled payload: %v", recPayload)
	}

	select {
	case nextLine := <-stdoutLines:
		if nextLine != "REQUEST:req-queued-after:boomflow_ping()" {
			t.Fatalf("unexpected dispatched next request: %q", nextLine)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("queued request did not dispatch after late response auto-reconciliation")
	}

	_, _ = io.WriteString(stdinW, `RESPONSE:req-queued-after:OK:"pong"`+"\n")
	if nr := <-nextRespCh; nr["status"] != "OK" {
		t.Fatalf("unexpected next response: %v", nr)
	}

	st2 := sendTCPRequestWithKey(t, port, v2Key, map[string]any{"id": "st-2", "command": "status"})
	if st2["result"].(map[string]any)["sessionBlocked"] != false {
		t.Fatalf("expected sessionBlocked=false after reconcile, got %v", st2)
	}

	_ = stdinW.Close()
	<-done
}

func TestAllegroTimeoutUnknownExplicitReconcile(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer
	freePort := pickFreePort(t)
	srv := newAllegroServer(config{
		mode:        "allegro",
		instanceID:  "inst-timeout-explicit",
		portStart:   freePort,
		portEnd:     freePort + 5,
		disablePipe: true,
	}, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() { done <- srv.run() }()
	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	subConn, subReader := openEventSubscriber(t, port, []string{"bridge.*"})
	defer subConn.Close()

	stdoutLines := make(chan string, 16)
	go func() {
		for {
			ln, err := outReader.ReadString('\n')
			if err != nil {
				close(stdoutLines)
				return
			}
			stdoutLines <- strings.TrimSpace(ln)
		}
	}()

	// Builtin request WITH operationId triggers Unknown-state protection on timeout
	slowRespCh := make(chan map[string]any, 1)
	go func() {
		slowRespCh <- sendTCPRequest(t, port, map[string]any{
			"id":          "op-req-1",
			"command":     "boomflow_slow_write()",
			"operationId": "op-explicit-200",
			"timeout":     220,
		}, false)
	}()
	if line := <-stdoutLines; line != "REQUEST:op-req-1:boomflow_slow_write()" {
		t.Fatalf("unexpected first line: %q", line)
	}

	nextRespCh := make(chan map[string]any, 1)
	go func() {
		nextRespCh <- sendTCPRequest(t, port, map[string]any{
			"id":      "req-after-rec",
			"command": "boomflow_ping()",
			"timeout": 5000,
		}, false)
	}()
	time.Sleep(40 * time.Millisecond)

	slowResp := <-slowRespCh
	if slowResp["error"] != "TIMEOUT_UNKNOWN" || slowResp["sessionBlocked"] != true {
		t.Fatalf("expected TIMEOUT_UNKNOWN, got %v", slowResp)
	}
	// Consume bridge.session_blocked event
	ev1, err := subReader.ReadString('\n')
	if err != nil || !strings.Contains(ev1, `"bridge.session_blocked"`) {
		t.Fatalf("expected bridge.session_blocked, got %q (%v)", ev1, err)
	}

	// Ensure queued request is held back
	select {
	case leaked := <-stdoutLines:
		t.Fatalf("queued request leaked before __reconcile__: %q", leaked)
	case <-time.After(250 * time.Millisecond):
	}

	// Mismatched operationId is rejected and keeps session blocked
	mismatchResp := sendTCPRequest(t, port, map[string]any{
		"id":      "rec-bad",
		"command": "__reconcile__",
		"params":  map[string]any{"operationId": "wrong-op"},
	}, false)
	if mismatchResp["error"] != "RECONCILE_MISMATCH" {
		t.Fatalf("expected RECONCILE_MISMATCH, got %v", mismatchResp)
	}

	// Explicit __reconcile__ unblocks session and dispatches queued request
	recResp := sendTCPRequest(t, port, map[string]any{
		"id":      "rec-ok",
		"command": "__reconcile__",
		"params": map[string]any{
			"operationId": "op-explicit-200",
			"reason":      "verified_via_recovery_journal",
		},
	}, false)
	recRes := recResp["result"].(map[string]any)
	if recResp["status"] != "OK" ||
		recRes["reconciled"] != true ||
		recRes["wasBlocked"] != true ||
		recRes["sessionBlocked"] != false ||
		recRes["previousRequestId"] != "op-req-1" ||
		recRes["previousOperationId"] != "op-explicit-200" {
		t.Fatalf("unexpected __reconcile__ response: %v", recResp)
	}

	ev2, err := subReader.ReadString('\n')
	if err != nil || !strings.Contains(ev2, `"bridge.session_reconciled"`) || !strings.Contains(ev2, `"explicit_reconcile"`) {
		t.Fatalf("expected explicit_reconcile event, got %q (%v)", ev2, err)
	}

	select {
	case nextLine := <-stdoutLines:
		if nextLine != "REQUEST:req-after-rec:boomflow_ping()" {
			t.Fatalf("unexpected dispatched request after __reconcile__: %q", nextLine)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("queued request did not dispatch after __reconcile__")
	}

	// Very late response for already-reconciled op-req-1 MUST NOT disrupt req-after-rec
	_, _ = io.WriteString(stdinW, `RESPONSE:op-req-1:OK:"very_late"`+"\n")
	time.Sleep(40 * time.Millisecond)
	_, _ = io.WriteString(stdinW, `RESPONSE:req-after-rec:OK:"clean_pong"`+"\n")
	if nr := <-nextRespCh; nr["status"] != "OK" || nr["result"] != `"clean_pong"` {
		t.Fatalf("unexpected req-after-rec response: %v", nr)
	}

	// Idempotent __reconcile__ when not blocked
	idemResp := sendTCPRequest(t, port, map[string]any{
		"id":      "rec-idem",
		"command": "__reconcile__",
	}, false)
	if idemResp["status"] != "OK" || idemResp["result"].(map[string]any)["reconciled"] != false {
		t.Fatalf("unexpected idempotent __reconcile__ resp: %v", idemResp)
	}

	_ = stdinW.Close()
	<-done
}

func TestCaptureTimeoutUnknownAndReconcile(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer
	freePort := pickFreePort(t)
	router := newCaptureRouter(config{
		mode:        "capture",
		instanceID:  "cap-timeout-unk",
		port:        freePort,
		disablePipe: true,
	}, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() { done <- router.run() }()
	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	subConn, subReader := openEventSubscriber(t, port, []string{"bridge.*"})
	defer subConn.Close()

	stdoutLines := make(chan string, 16)
	go func() {
		for {
			ln, err := outReader.ReadString('\n')
			if err != nil {
				close(stdoutLines)
				return
			}
			stdoutLines <- strings.TrimSpace(ln)
		}
	}()

	slowRespCh := make(chan map[string]any, 1)
	go func() {
		slowRespCh <- sendTCPRequest(t, port, map[string]any{
			"id":          "cap-op-1",
			"command":     "batchApplyPropertyEdits",
			"operationId": "op-cap-300",
			"timeout":     220,
		}, false)
	}()
	if line := <-stdoutLines; !strings.HasPrefix(line, "REQUEST:cap-op-1:") {
		t.Fatalf("unexpected capture first line: %q", line)
	}

	nextRespCh := make(chan map[string]any, 1)
	go func() {
		nextRespCh <- sendTCPRequest(t, port, map[string]any{
			"id":      "cap-after-1",
			"command": "getOpenDesigns",
			"timeout": 5000,
		}, false)
	}()
	time.Sleep(40 * time.Millisecond)

	slowResp := <-slowRespCh
	if slowResp["error"] != "TIMEOUT_UNKNOWN" || slowResp["sessionBlocked"] != true || slowResp["operationId"] != "op-cap-300" {
		t.Fatalf("expected capture TIMEOUT_UNKNOWN, got %v", slowResp)
	}

	ev1, err := subReader.ReadString('\n')
	if err != nil || !strings.Contains(ev1, `"bridge.session_blocked"`) {
		t.Fatalf("expected capture bridge.session_blocked, got %q (%v)", ev1, err)
	}

	select {
	case leaked := <-stdoutLines:
		t.Fatalf("capture queued request leaked while blocked: %q", leaked)
	case <-time.After(250 * time.Millisecond):
	}

	// Late response reconciles Capture session and unblocks cap-after-1
	_, _ = io.WriteString(stdinW, `RESPONSE:cap-op-1:{"id":"cap-op-1","status":"OK","result":{"applied":5}}`+"\n")
	ev2, err := subReader.ReadString('\n')
	if err != nil || !strings.Contains(ev2, `"bridge.session_reconciled"`) {
		t.Fatalf("expected capture bridge.session_reconciled, got %q (%v)", ev2, err)
	}

	select {
	case nextLine := <-stdoutLines:
		if !strings.HasPrefix(nextLine, "REQUEST:cap-after-1:") {
			t.Fatalf("unexpected capture unblocked line: %q", nextLine)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("capture queued request did not dispatch after late response")
	}

	_, _ = io.WriteString(stdinW, `RESPONSE:cap-after-1:{"id":"cap-after-1","status":"OK","result":{"designs":[]}}`+"\n")
	if nr := <-nextRespCh; nr["status"] != "OK" {
		t.Fatalf("unexpected cap-after-1 response: %v", nr)
	}

	// Second timeout -> verify explicit __reconcile__ also unblocks Capture router
	slowResp2Ch := make(chan map[string]any, 1)
	go func() {
		slowResp2Ch <- sendTCPRequest(t, port, map[string]any{
			"id":          "cap-op-2",
			"command":     "updatePartProperties",
			"operationId": "op-cap-301",
			"timeout":     220,
		}, false)
	}()
	if line := <-stdoutLines; !strings.HasPrefix(line, "REQUEST:cap-op-2:") {
		t.Fatalf("unexpected capture second line: %q", line)
	}
	if sr2 := <-slowResp2Ch; sr2["error"] != "TIMEOUT_UNKNOWN" || sr2["sessionBlocked"] != true {
		t.Fatalf("expected second capture TIMEOUT_UNKNOWN, got %v", sr2)
	}
	if ev3, err := subReader.ReadString('\n'); err != nil || !strings.Contains(ev3, `"bridge.session_blocked"`) {
		t.Fatalf("expected second capture bridge.session_blocked, got %q (%v)", ev3, err)
	}

	recResp := sendTCPRequest(t, port, map[string]any{
		"id":      "cap-rec-1",
		"command": "__reconcile__",
		"params":  map[string]any{"operationId": "op-cap-301", "reason": "manual_check"},
	}, false)
	if recResp["status"] != "OK" || recResp["result"].(map[string]any)["reconciled"] != true {
		t.Fatalf("unexpected capture __reconcile__ response: %v", recResp)
	}
	if ev4, err := subReader.ReadString('\n'); err != nil || !strings.Contains(ev4, `"explicit_reconcile"`) {
		t.Fatalf("expected capture explicit_reconcile event, got %q (%v)", ev4, err)
	}

	_ = stdinW.Close()
	<-done
}

func TestRuntimeIDInferenceAndPropagation(t *testing.T) {
	cases := []struct {
		exePath string
		want    string
	}{
		{`C:\BoomFlow\Cadence\runtime\0.4.3-a1b2c3d4\Cadence\boomflow_bridge_server.exe`, "0.4.3-a1b2c3d4"},
		{`D:/Program Files/BoomFlow/cadence/RUNTIME/0.5.0-deadbeef/cadence/boomflow_bridge_server.exe`, "0.5.0-deadbeef"},
		{`D:\BoomFlow\Cadence\boomflow_bridge_server.exe`, ""},
		{``, ""},
	}
	for _, tc := range cases {
		if got := inferRuntimeIDFromExePath(tc.exePath); got != tc.want {
			t.Fatalf("inferRuntimeIDFromExePath(%q) = %q, want %q", tc.exePath, got, tc.want)
		}
	}

	cfg, err := parseFlags([]string{"--mode", "allegro", "--runtime-id", "0.4.3-11223344"})
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	if cfg.runtimeID != "0.4.3-11223344" {
		t.Fatalf("expected runtimeID=0.4.3-11223344, got %q", cfg.runtimeID)
	}

	// Verify discovery JSON and TCP ping expose runtimeId in Allegro mode
	discDir := t.TempDir()
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer
	freePort := pickFreePort(t)
	srv := newAllegroServer(config{
		mode:         "allegro",
		instanceID:   "inst-rt-1",
		portStart:    freePort,
		portEnd:      freePort + 5,
		disablePipe:  true,
		discoveryDir: discDir,
		runtimeID:    "0.4.3-11223344",
		exePath:      `C:\BoomFlow\Cadence\runtime\0.4.3-11223344\Cadence\boomflow_bridge_server.exe`,
	}, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() { done <- srv.run() }()
	port := waitReadyPort(t, bufio.NewReader(stdoutR))

	pingResp := sendTCPRequest(t, port, map[string]any{"id": "rt-ping", "command": "ping"}, false)
	resMap, ok := pingResp["result"].(map[string]any)
	if !ok || resMap["runtimeId"] != "0.4.3-11223344" {
		t.Fatalf("expected runtimeId in allegro ping response, got %v", pingResp)
	}

	discBytes, err := os.ReadFile(discoveryFilePath(discDir, "allegro", os.Getpid()))
	if err != nil {
		t.Fatalf("read discovery record: %v", err)
	}
	var rec discoveryRecord
	if err := json.Unmarshal(discBytes, &rec); err != nil {
		t.Fatalf("unmarshal discovery record: %v", err)
	}
	if rec.RuntimeID != "0.4.3-11223344" {
		t.Fatalf("expected discovery runtimeId=0.4.3-11223344, got %q", rec.RuntimeID)
	}
	if rec.ExePath == "" {
		t.Fatalf("expected non-empty exePath in discovery record")
	}

	_ = stdinW.Close()
	<-done
}
