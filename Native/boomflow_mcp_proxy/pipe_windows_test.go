//go:build windows

package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func uniqueTestPipeName(t *testing.T, label string) string {
	t.Helper()
	var b [6]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatalf("rand: %v", err)
	}
	return fmt.Sprintf(`\\.\pipe\boomflow-mcp-test-%s-%d-%s`, label, os.Getpid(), hex.EncodeToString(b[:]))
}

type mockGatewayServer struct {
	ln           net.Listener
	mu           sync.Mutex
	hellos       []map[string]any
	activeConns  []net.Conn
	pushOnMethod map[string]string // method -> notification JSON to push before responding
	wg           sync.WaitGroup
}

func startMockGateway(t *testing.T, pipeName string, pushOnMethod map[string]string) *mockGatewayServer {
	t.Helper()
	ln, err := listenNamedPipe(pipeName)
	if err != nil {
		t.Fatalf("listenNamedPipe(%s): %v", pipeName, err)
	}
	m := &mockGatewayServer{
		ln:           ln,
		pushOnMethod: pushOnMethod,
	}
	m.wg.Add(1)
	go m.acceptLoop()
	return m
}

func (m *mockGatewayServer) acceptLoop() {
	defer m.wg.Done()
	for {
		conn, err := m.ln.Accept()
		if err != nil {
			return
		}
		m.mu.Lock()
		m.activeConns = append(m.activeConns, conn)
		m.mu.Unlock()
		m.wg.Add(1)
		go m.serveConn(conn)
	}
}

func (m *mockGatewayServer) serveConn(conn net.Conn) {
	defer m.wg.Done()
	defer conn.Close()

	reader := bufio.NewReaderSize(conn, 64*1024)
	for {
		line, err := readBoundedLine(reader, maxFrameBytes)
		if err != nil {
			return
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}
		var msg map[string]any
		if err := json.Unmarshal(trimmed, &msg); err != nil {
			continue
		}

		method, _ := msg["method"].(string)
		if method == "boomflow/clientHello" {
			m.mu.Lock()
			m.hellos = append(m.hellos, msg)
			m.mu.Unlock()
			continue
		}

		// Ignore other notifications (no "id" field)
		rawID, hasID := msg["id"]
		if !hasID {
			continue
		}

		if m.pushOnMethod != nil {
			if notif, ok := m.pushOnMethod[method]; ok {
				_, _ = conn.Write([]byte(notif + "\n"))
			}
		}

		resp := map[string]any{
			"jsonrpc": "2.0",
			"id":      rawID,
			"result": map[string]any{
				"method": method,
				"ok":     true,
			},
		}
		encoded, _ := json.Marshal(resp)
		if _, err := conn.Write(append(encoded, '\n')); err != nil {
			return
		}
	}
}

func (m *mockGatewayServer) getHellos() []map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]map[string]any, len(m.hellos))
	copy(out, m.hellos)
	return out
}

func (m *mockGatewayServer) stop() {
	_ = m.ln.Close()
	m.mu.Lock()
	conns := append([]net.Conn(nil), m.activeConns...)
	m.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
	m.wg.Wait()
}

func TestWindowsDefaultMCPPipeNameAndValidation(t *testing.T) {
	sid, err := currentUserSID()
	if err != nil {
		t.Fatalf("currentUserSID failed: %v", err)
	}
	if !strings.HasPrefix(sid, "S-1-") {
		t.Fatalf("unexpected SID format: %q", sid)
	}

	defPipe, err := defaultMCPPipeName()
	if err != nil {
		t.Fatalf("defaultMCPPipeName failed: %v", err)
	}
	want := fmt.Sprintf(`\\.\pipe\boomflow-%s-mcp`, sid)
	if defPipe != want {
		t.Fatalf("defaultMCPPipeName = %q, want %q", defPipe, want)
	}

	// Default CLI flags resolve to \\.\pipe\boomflow-<SID>-mcp.
	cfg, err := parseFlags(nil, nil)
	if err != nil {
		t.Fatalf("parseFlags() default failed: %v", err)
	}
	if cfg.pipeName != want || cfg.pipeExplicit {
		t.Fatalf("unexpected default pipe config: %+v", cfg)
	}

	// Reject remote UNC named pipes and traversal.
	for _, badPipe := range []string{
		`\\evilhost\pipe\boomflow-mcp`,
		`\\192.168.1.5\pipe\boomflow-mcp`,
		`\\.\pipe\`,
		`\\.\pipe\..\other`,
		`C:\temp\pipe`,
	} {
		if err := validateLocalPipeName(badPipe); err == nil {
			t.Fatalf("expected bad pipe %q to be rejected", badPipe)
		}
	}
}

func TestWindowsNamedPipeNDJSONRoundtrip(t *testing.T) {
	pipeName := uniqueTestPipeName(t, "ndjson")
	gw := startMockGateway(t, pipeName, map[string]string{
		"tools/list": `{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}`,
	})
	defer gw.stop()

	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	cfg, err := parseFlags([]string{"--pipe", pipeName, "--client", "antigravity", "--timeout-ms", "5000"}, nil)
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	engine, err := newProxyEngine(cfg, stdoutW, &stderrBuf)
	if err != nil {
		t.Fatalf("newProxyEngine: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		err := engine.run(context.Background(), stdinR)
		_ = stdoutW.Close()
		done <- err
	}()

	outReader := bufio.NewReader(stdoutR)
	readResp := func() map[string]any {
		t.Helper()
		line, err := outReader.ReadString('\n')
		if err != nil {
			t.Fatalf("read stdout NDJSON line failed: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("stdout line is not valid JSON (%q): %v", line, err)
		}
		return m
	}

	// Send initialize + notification + tools/list
	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"antigravity"}}}`+"\n")
	resp1 := readResp()
	if resp1["id"] != float64(1) {
		t.Fatalf("unexpected initialize resp: %v", resp1)
	}
	if res := resp1["result"].(map[string]any); res["method"] != "initialize" {
		t.Fatalf("unexpected initialize result: %v", res)
	}

	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","method":"notifications/initialized"}`+"\n")
	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","id":"req-2","method":"tools/list"}`+"\n")

	// Expect server-pushed notification followed by tools/list response.
	pushed := readResp()
	if pushed["method"] != "notifications/tools/list_changed" {
		t.Fatalf("expected server notification, got %v", pushed)
	}
	resp2 := readResp()
	if resp2["id"] != "req-2" {
		t.Fatalf("unexpected tools/list resp: %v", resp2)
	}

	_ = stdinW.Close()
	if err := <-done; err != nil {
		t.Fatalf("engine exited with error: %v", err)
	}

	// Verify gateway received boomflow/clientHello metadata on connect.
	hellos := gw.getHellos()
	if len(hellos) != 1 {
		t.Fatalf("expected 1 boomflow/clientHello notification, got %d", len(hellos))
	}
	params := hellos[0]["params"].(map[string]any)
	if params["client"] != "antigravity" || params["proxyVersion"] != proxyVersion {
		t.Fatalf("unexpected clientHello params: %v", params)
	}
}

func TestWindowsNamedPipeContentLengthRoundtrip(t *testing.T) {
	pipeName := uniqueTestPipeName(t, "content-length")
	gw := startMockGateway(t, pipeName, nil)
	defer gw.stop()

	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	cfg, err := parseFlags([]string{"--pipe", pipeName, "--client", "claude-code", "--timeout-ms", "5000"}, nil)
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	engine, err := newProxyEngine(cfg, stdoutW, &stderrBuf)
	if err != nil {
		t.Fatalf("newProxyEngine: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		err := engine.run(context.Background(), stdinR)
		_ = stdoutW.Close()
		done <- err
	}()

	writeCL := func(payload string) {
		t.Helper()
		frame := fmt.Sprintf("Content-Length: %d\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n%s", len(payload), payload)
		if _, err := io.WriteString(stdinW, frame); err != nil {
			t.Fatalf("write Content-Length frame: %v", err)
		}
	}

	outReader := bufio.NewReader(stdoutR)
	readCL := func() map[string]any {
		t.Helper()
		mode := frameModeUnknown
		payload, err := readStdioMessage(outReader, &mode, maxFrameBytes)
		if err != nil {
			t.Fatalf("read Content-Length response failed: %v", err)
		}
		if mode != frameModeContentLength {
			t.Fatalf("expected Content-Length output framing, got %s", mode)
		}
		var m map[string]any
		if err := json.Unmarshal(payload, &m); err != nil {
			t.Fatalf("invalid JSON in Content-Length response: %v", err)
		}
		return m
	}

	writeCL(`{"jsonrpc":"2.0","id":10,"method":"initialize","params":{}}`)
	r1 := readCL()
	if r1["id"] != float64(10) {
		t.Fatalf("unexpected r1: %v", r1)
	}

	writeCL(`{"jsonrpc":"2.0","id":"tool-11","method":"tools/call","params":{"name":"ping"}}`)
	r2 := readCL()
	if r2["id"] != "tool-11" {
		t.Fatalf("unexpected r2: %v", r2)
	}

	_ = stdinW.Close()
	if err := <-done; err != nil {
		t.Fatalf("engine exited with error: %v", err)
	}
}

func TestWindowsNamedPipeMissingGatewayErrorAndSeamlessReconnect(t *testing.T) {
	pipeName := uniqueTestPipeName(t, "reconnect")

	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	cfg, err := parseFlags([]string{"--pipe", pipeName, "--client", "cursor", "--timeout-ms", "5000"}, nil)
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	engine, err := newProxyEngine(cfg, stdoutW, &stderrBuf)
	if err != nil {
		t.Fatalf("newProxyEngine: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		err := engine.run(context.Background(), stdinR)
		_ = stdoutW.Close()
		done <- err
	}()

	outReader := bufio.NewReader(stdoutR)
	readResp := func() map[string]any {
		t.Helper()
		line, err := outReader.ReadString('\n')
		if err != nil {
			t.Fatalf("read stdout failed: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("unmarshal stdout %q: %v", line, err)
		}
		return m
	}

	// 1. Gateway NOT running yet: initialize MUST fail fast with -32001 and clear actionable message.
	start := time.Now()
	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`+"\n")
	errResp := readResp()
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("missing gateway error took too long (%s); expected fast fail", elapsed)
	}
	if errResp["id"] != float64(1) {
		t.Fatalf("expected id=1, got %v", errResp)
	}
	errObj, ok := errResp["error"].(map[string]any)
	if !ok || errObj["code"] != float64(errCodeGatewayUnavailable) || errObj["message"] != gatewayUnavailableMessage {
		t.Fatalf("expected -32001 actionable error, got %v", errResp)
	}

	// Notification while still offline should be silently dropped (no response).
	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","method":"notifications/initialized"}`+"\n")

	// 2. Start BoomFlow mock gateway AFTER proxy is already running!
	gw1 := startMockGateway(t, pipeName, nil)

	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}`+"\n")
	okResp := readResp()
	if okResp["id"] != float64(2) || okResp["error"] != nil {
		gw1.stop()
		t.Fatalf("expected seamless reconnect on id=2, got %v", okResp)
	}

	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","id":3,"method":"tools/list"}`+"\n")
	okResp2 := readResp()
	if okResp2["id"] != float64(3) || okResp2["error"] != nil {
		gw1.stop()
		t.Fatalf("expected tools/list success on id=3, got %v", okResp2)
	}

	// 3. Simulate BoomFlow Desktop restarting: stop gw1, start gw2 on same pipe name.
	gw1.stop()
	// Give readLoop a brief moment or let write-retry handle immediate reconnect.
	gw2 := startMockGateway(t, pipeName, nil)
	defer gw2.stop()

	_, _ = io.WriteString(stdinW, `{"jsonrpc":"2.0","id":4,"method":"ping"}`+"\n")
	okResp3 := readResp()
	if okResp3["id"] != float64(4) || okResp3["error"] != nil {
		t.Fatalf("expected seamless auto-reconnect after gateway restart on id=4, got %v", okResp3)
	}

	_ = stdinW.Close()
	if err := <-done; err != nil {
		t.Fatalf("engine exited with error: %v", err)
	}

	if len(gw1.getHellos()) != 1 || len(gw2.getHellos()) != 1 {
		t.Fatalf("expected clientHello on both initial connect (%d) and reconnect (%d)", len(gw1.getHellos()), len(gw2.getHellos()))
	}
}

func TestWindowsNamedPipeFallbackToLoopbackHTTP(t *testing.T) {
	pipeName := uniqueTestPipeName(t, "fallback-missing")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fb-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"jsonrpc":"2.0","id":7,"result":{"transport":"http-fallback"}}`)
	}))
	defer srv.Close()

	cfg, err := parseFlags([]string{
		"--pipe", pipeName,
		"--http", srv.URL,
		"--token", "fb-token",
		"--client", "antigravity",
	}, nil)
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}

	var stdout, stderr bytes.Buffer
	engine, err := newProxyEngine(cfg, &stdout, &stderr)
	if err != nil {
		t.Fatalf("newProxyEngine: %v", err)
	}
	if err := engine.run(context.Background(), strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"ping"}`+"\n")); err != nil {
		t.Fatalf("engine.run: %v", err)
	}

	var resp map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &resp); err != nil {
		t.Fatalf("invalid stdout JSON: %v (%q)", err, stdout.String())
	}
	res := resp["result"].(map[string]any)
	if res["transport"] != "http-fallback" {
		t.Fatalf("expected http-fallback result, got %v", resp)
	}
}

func TestWindowsNamedPipeTimeoutAndInflightDisconnect(t *testing.T) {
	// 1. Gateway accepts connection and reads request, but NEVER responds -> -32002 timeout.
	pipeTimeout := uniqueTestPipeName(t, "timeout")
	ln, err := listenNamedPipe(pipeTimeout)
	if err != nil {
		t.Fatalf("listenNamedPipe: %v", err)
	}
	defer ln.Close()

	holdDone := make(chan struct{})
	go func() {
		defer close(holdDone)
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		r := bufio.NewReader(c)
		// Drain clientHello + request, then hold open without replying until test closes.
		_, _ = r.ReadString('\n')
		_, _ = r.ReadString('\n')
		time.Sleep(500 * time.Millisecond)
	}()

	cfg, err := parseFlags([]string{"--pipe", pipeTimeout, "--timeout-ms", "150"}, nil)
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	var stdout, stderr bytes.Buffer
	engine, err := newProxyEngine(cfg, &stdout, &stderr)
	if err != nil {
		t.Fatalf("newProxyEngine: %v", err)
	}
	if err := engine.run(context.Background(), strings.NewReader(`{"jsonrpc":"2.0","id":42,"method":"tools/call"}`+"\n")); err != nil {
		t.Fatalf("engine.run: %v", err)
	}
	var timeoutResp map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &timeoutResp); err != nil {
		t.Fatalf("decode timeout resp: %v (%q)", err, stdout.String())
	}
	errObj := timeoutResp["error"].(map[string]any)
	if timeoutResp["id"] != float64(42) || errObj["code"] != float64(errCodeGatewayTimeout) {
		t.Fatalf("expected -32002 timeout error for id=42, got %v", timeoutResp)
	}
	<-holdDone

	// 2. Gateway abruptly closes connection mid-request -> orphaned pending request fails with -32001.
	pipeDrop := uniqueTestPipeName(t, "drop")
	ln2, err := listenNamedPipe(pipeDrop)
	if err != nil {
		t.Fatalf("listenNamedPipe drop: %v", err)
	}
	defer ln2.Close()

	go func() {
		c, err := ln2.Accept()
		if err != nil {
			return
		}
		r := bufio.NewReader(c)
		_, _ = r.ReadString('\n') // clientHello
		_, _ = r.ReadString('\n') // request
		_ = c.Close()             // drop without answering
	}()

	cfg2, _ := parseFlags([]string{"--pipe", pipeDrop, "--timeout-ms", "3000"}, nil)
	stdout.Reset()
	stderr.Reset()
	engine2, _ := newProxyEngine(cfg2, &stdout, &stderr)
	if err := engine2.run(context.Background(), strings.NewReader(`{"jsonrpc":"2.0","id":99,"method":"tools/call"}`+"\n")); err != nil {
		t.Fatalf("engine2.run: %v", err)
	}
	var dropResp map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &dropResp); err != nil {
		t.Fatalf("decode drop resp: %v (%q)", err, stdout.String())
	}
	dropErr := dropResp["error"].(map[string]any)
	if dropResp["id"] != float64(99) || dropErr["code"] != float64(errCodeGatewayUnavailable) {
		t.Fatalf("expected -32001 on mid-request disconnect for id=99, got %v", dropResp)
	}
}
