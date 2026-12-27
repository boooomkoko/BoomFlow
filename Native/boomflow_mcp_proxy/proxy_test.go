package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseFlagsAndLoopbackValidation(t *testing.T) {
	// --version prints version and exits 0 without touching pipe/http.
	var outBuf, errBuf bytes.Buffer
	code := runCLI([]string{"--version"}, strings.NewReader(""), &outBuf, &errBuf, func(string) string { return "" })
	if code != 0 {
		t.Fatalf("--version exit code = %d, want 0 (stderr=%q)", code, errBuf.String())
	}
	if !strings.Contains(outBuf.String(), proxyVersion) {
		t.Fatalf("--version stdout = %q, want version %q", outBuf.String(), proxyVersion)
	}

	// Token env fallback vs CLI flag override.
	cfgEnv, err := parseFlags([]string{"--http", "http://127.0.0.1:41937/mcp", "--client", "claude-code", "--timeout-ms", "15000"}, func(k string) string {
		if k == tokenEnvVar {
			return "env-secret-token"
		}
		return ""
	})
	if err != nil {
		t.Fatalf("parseFlags with env token failed: %v", err)
	}
	if cfgEnv.token != "env-secret-token" || cfgEnv.clientName != "claude-code" || cfgEnv.timeout != 15*time.Second {
		t.Fatalf("unexpected parsed config: %+v", cfgEnv)
	}

	cfgFlag, err := parseFlags([]string{"--http", "http://[::1]:41937/mcp", "--token", "cli-override-token"}, func(string) string {
		return "env-secret-token"
	})
	if err != nil {
		t.Fatalf("parseFlags with CLI token failed: %v", err)
	}
	if cfgFlag.token != "cli-override-token" || cfgFlag.clientName != defaultClientName || cfgFlag.timeout != 30*time.Second {
		t.Fatalf("unexpected parsed config: %+v", cfgFlag)
	}

	// Invalid timeout rejected.
	if _, err := parseFlags([]string{"--http", "http://127.0.0.1:41937/mcp", "--timeout-ms", "0"}, nil); err == nil {
		t.Fatalf("expected error for --timeout-ms 0")
	}

	// Valid loopback URLs accepted.
	for _, validURL := range []string{
		"http://127.0.0.1:41937/mcp",
		"http://localhost:41937/mcp",
		"http://[::1]:41937/mcp",
		"https://127.0.0.1:8443/mcp",
		"http://127.0.0.2:41937/mcp",
	} {
		if _, err := validateLoopbackHTTPURL(validURL); err != nil {
			t.Fatalf("expected loopback URL %q to be valid, got %v", validURL, err)
		}
	}

	// Non-loopback and malformed URLs MUST be rejected.
	for _, badURL := range []string{
		"https://evil.example/mcp",
		"http://evil.example:41937/mcp",
		"http://192.168.1.10:41937/mcp",
		"http://10.0.0.1:41937/mcp",
		"http://0.0.0.0:41937/mcp",
		"http://[::]:41937/mcp",
		"http://localhost.evil.com/mcp",
		"http://127.0.0.1.evil.com/mcp",
		"ftp://127.0.0.1/mcp",
		"http://user:pass@127.0.0.1:41937/mcp",
		"not-a-url",
	} {
		if _, err := validateLoopbackHTTPURL(badURL); err == nil {
			t.Fatalf("expected non-loopback/invalid URL %q to be rejected", badURL)
		}
	}

	// Verify runCLI rejects non-loopback URL with non-zero exit and zero stdout output.
	outBuf.Reset()
	errBuf.Reset()
	badCode := runCLI([]string{"--http", "https://evil.example/mcp"}, strings.NewReader(""), &outBuf, &errBuf, nil)
	if badCode == 0 {
		t.Fatalf("expected non-zero exit for non-loopback --http")
	}
	if outBuf.Len() != 0 {
		t.Fatalf("expected zero stdout on error, got %q", outBuf.String())
	}
	if !strings.Contains(errBuf.String(), "non-loopback") {
		t.Fatalf("expected non-loopback error on stderr, got %q", errBuf.String())
	}
}

func TestFramingAutoDetectionAndBounds(t *testing.T) {
	// 1. NDJSON auto-detect + skip blank lines
	ndInput := "\n  \n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\r\n"
	mode := frameModeUnknown
	r := bufio.NewReader(strings.NewReader(ndInput))
	msg, err := readStdioMessage(r, &mode, maxFrameBytes)
	if err != nil {
		t.Fatalf("readStdioMessage NDJSON failed: %v", err)
	}
	if mode != frameModeNDJSON {
		t.Fatalf("detected mode = %s, want ndjson", mode)
	}
	if string(msg) != `{"jsonrpc":"2.0","id":1,"method":"ping"}` {
		t.Fatalf("unexpected NDJSON payload: %q", string(msg))
	}

	// 2. Content-Length auto-detect with extra header
	body := `{"jsonrpc":"2.0","id":"cl-1","method":"initialize"}`
	clInput := fmt.Sprintf("Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
	mode = frameModeUnknown
	r = bufio.NewReader(strings.NewReader(clInput))
	msg, err = readStdioMessage(r, &mode, maxFrameBytes)
	if err != nil {
		t.Fatalf("readStdioMessage Content-Length failed: %v", err)
	}
	if mode != frameModeContentLength {
		t.Fatalf("detected mode = %s, want content-length", mode)
	}
	if string(msg) != body {
		t.Fatalf("unexpected Content-Length payload: %q", string(msg))
	}

	// 3. Oversized NDJSON line rejected without OOM
	mode = frameModeNDJSON
	hugeLine := strings.Repeat("a", 128) + "\n"
	r = bufio.NewReader(strings.NewReader(hugeLine))
	if _, err := readStdioMessage(r, &mode, 64); !errors.Is(err, errFrameTooLarge) {
		t.Fatalf("expected errFrameTooLarge for oversized NDJSON, got %v", err)
	}

	// 4. Oversized Content-Length rejected BEFORE allocation
	mode = frameModeContentLength
	oversizedCL := fmt.Sprintf("Content-Length: %d\r\n\r\n{}", maxFrameBytes+1)
	r = bufio.NewReader(strings.NewReader(oversizedCL))
	if _, err := readStdioMessage(r, &mode, maxFrameBytes); !errors.Is(err, errFrameTooLarge) {
		t.Fatalf("expected errFrameTooLarge for oversized Content-Length, got %v", err)
	}
}

func TestHTTPModeRoundtripWithBearerAndSSE(t *testing.T) {
	var (
		mu              sync.Mutex
		seenAuth        []string
		seenClients     []string
		seenContentType []string
		seenSessionIDs  []string
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenAuth = append(seenAuth, r.Header.Get("Authorization"))
		seenClients = append(seenClients, r.Header.Get("X-BoomFlow-Client"))
		seenContentType = append(seenContentType, r.Header.Get("Content-Type"))
		seenSessionIDs = append(seenSessionIDs, r.Header.Get("Mcp-Session-Id"))
		mu.Unlock()

		if r.Header.Get("Authorization") != "Bearer test-bearer-xyz" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		body, err := io.ReadAll(r.Body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var env rpcEnvelope
		if err := json.Unmarshal(body, &env); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		switch env.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Mcp-Session-Id", "sess-http-42")
			_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25","serverInfo":{"name":"boomflow-gateway"}}}`, env.ID.key())
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			// Respond via Streamable HTTP SSE stream
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprintf(w, "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":%s,\"result\":{\"tools\":[{\"name\":\"allegro_get_info\"}]}}\n\n", env.ID.key())
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"echo":%q}}`, env.ID.key(), env.Method)
		}
	}))
	defer srv.Close()

	// Test NDJSON framing against local httptest server.
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{not-valid-json`,
	}, "\n") + "\n"

	var stdout, stderr bytes.Buffer
	cfg, err := parseFlags([]string{
		"--http", srv.URL,
		"--token", "test-bearer-xyz",
		"--client", "cursor",
		"--timeout-ms", "5000",
	}, nil)
	if err != nil {
		t.Fatalf("parseFlags failed: %v", err)
	}
	engine, err := newProxyEngine(cfg, &stdout, &stderr)
	if err != nil {
		t.Fatalf("newProxyEngine failed: %v", err)
	}
	if err := engine.run(context.Background(), strings.NewReader(input)); err != nil {
		t.Fatalf("engine.run failed: %v", err)
	}

	// Every stdout line MUST be valid JSON-RPC (no log lines ever leak to stdout!).
	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 JSON-RPC responses (init, tools/list, parse-error), got %d:\n%s", len(lines), stdout.String())
	}

	var resp1, resp2, resp3 map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &resp1); err != nil {
		t.Fatalf("line 0 invalid JSON: %v (%q)", err, lines[0])
	}
	if resp1["id"] != float64(1) {
		t.Fatalf("unexpected resp1: %v", resp1)
	}

	if err := json.Unmarshal([]byte(lines[1]), &resp2); err != nil {
		t.Fatalf("line 1 invalid JSON: %v (%q)", err, lines[1])
	}
	if resp2["id"] != float64(2) {
		t.Fatalf("unexpected resp2: %v", resp2)
	}
	res2 := resp2["result"].(map[string]any)
	tools := res2["tools"].([]any)
	if len(tools) != 1 {
		t.Fatalf("expected 1 tool in SSE result, got %v", res2)
	}

	if err := json.Unmarshal([]byte(lines[2]), &resp3); err != nil {
		t.Fatalf("line 2 invalid JSON: %v (%q)", err, lines[2])
	}
	errObj := resp3["error"].(map[string]any)
	if errObj["code"] != float64(errCodeParseError) {
		t.Fatalf("expected -32700 parse error for malformed JSON, got %v", resp3)
	}

	// Verify headers sent to server.
	mu.Lock()
	defer mu.Unlock()
	if len(seenAuth) != 3 {
		t.Fatalf("expected 3 HTTP calls, got %d", len(seenAuth))
	}
	for i := range seenAuth {
		if seenAuth[i] != "Bearer test-bearer-xyz" {
			t.Fatalf("req %d Authorization = %q", i, seenAuth[i])
		}
		if seenClients[i] != "cursor" {
			t.Fatalf("req %d X-BoomFlow-Client = %q", i, seenClients[i])
		}
		if seenContentType[i] != "application/json" {
			t.Fatalf("req %d Content-Type = %q", i, seenContentType[i])
		}
	}
	if seenSessionIDs[0] != "" || seenSessionIDs[1] != "sess-http-42" || seenSessionIDs[2] != "sess-http-42" {
		t.Fatalf("expected Mcp-Session-Id propagation, got %v", seenSessionIDs)
	}
}

func TestHTTPModeContentLengthRedirectBlockAndUnavailable(t *testing.T) {
	// 1. Server attempting redirect to non-loopback host MUST be blocked.
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example/steal", http.StatusFound)
	}))
	defer redirectSrv.Close()

	body := `{"jsonrpc":"2.0","id":9,"method":"initialize"}`
	clFrame := fmt.Sprintf("Content-Length: %d\r\n\r\n%s", len(body), body)

	var stdout, stderr bytes.Buffer
	cfg, err := parseFlags([]string{"--http", redirectSrv.URL, "--token", "secret"}, nil)
	if err != nil {
		t.Fatalf("parseFlags failed: %v", err)
	}
	engine, err := newProxyEngine(cfg, &stdout, &stderr)
	if err != nil {
		t.Fatalf("newProxyEngine failed: %v", err)
	}
	if err := engine.run(context.Background(), strings.NewReader(clFrame)); err != nil {
		t.Fatalf("engine.run failed: %v", err)
	}

	// Response MUST match Content-Length framing and report -32001 (redirect blocked -> gateway unavailable).
	mode := frameModeUnknown
	respMsg, err := readStdioMessage(bufio.NewReader(&stdout), &mode, maxFrameBytes)
	if err != nil {
		t.Fatalf("read Content-Length response failed: %v (raw=%q)", err, stdout.String())
	}
	if mode != frameModeContentLength {
		t.Fatalf("expected Content-Length response framing, got %s", mode)
	}
	var resp map[string]any
	if err := json.Unmarshal(respMsg, &resp); err != nil {
		t.Fatalf("invalid JSON response: %v", err)
	}
	errObj := resp["error"].(map[string]any)
	if errObj["code"] != float64(errCodeGatewayUnavailable) {
		t.Fatalf("expected -32001 on blocked redirect, got %v", resp)
	}

	// 2. Closed local HTTP endpoint returns clean -32001 error with actionable message.
	redirectSrv.Close()
	stdout.Reset()
	stderr.Reset()
	engine2, _ := newProxyEngine(cfg, &stdout, &stderr)
	if err := engine2.run(context.Background(), strings.NewReader(body+"\n")); err != nil {
		t.Fatalf("engine2.run failed: %v", err)
	}
	var unavail map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &unavail); err != nil {
		t.Fatalf("decode unavailable resp: %v (%q)", err, stdout.String())
	}
	unavailErr := unavail["error"].(map[string]any)
	if unavailErr["code"] != float64(errCodeGatewayUnavailable) || unavailErr["message"] != gatewayUnavailableMessage {
		t.Fatalf("unexpected unavailable error: %v", unavail)
	}
}
