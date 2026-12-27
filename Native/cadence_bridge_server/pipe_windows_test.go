//go:build windows

package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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
	return fmt.Sprintf(`\\.\pipe\boomflow-test-%s-%d-%s`, label, os.Getpid(), hex.EncodeToString(b[:]))
}

func TestWindowsNamedPipeSIDDACLAndFirstInstance(t *testing.T) {
	sid, err := currentUserSID()
	if err != nil {
		t.Fatalf("currentUserSID failed: %v", err)
	}
	if !strings.HasPrefix(sid, "S-1-") {
		t.Fatalf("unexpected SID format: %q", sid)
	}

	defPipe := defaultPipeName("allegro")
	wantDefPipe := fmt.Sprintf(`\\.\pipe\boomflow-%s-allegro-%d`, sid, os.Getpid())
	if defPipe != wantDefPipe {
		t.Fatalf("defaultPipeName mismatch: got %q, want %q", defPipe, wantDefPipe)
	}

	// Verify parseFlags defaults and --disable-pipe override
	cfg, err := parseFlags([]string{"--mode", "allegro"})
	if err != nil {
		t.Fatalf("parseFlags failed: %v", err)
	}
	if cfg.pipeName != wantDefPipe {
		t.Fatalf("parseFlags default pipeName = %q, want %q", cfg.pipeName, wantDefPipe)
	}
	if cfg.discoveryDir == "" {
		t.Fatalf("expected non-empty default discoveryDir")
	}

	cfgNoPipe, err := parseFlags([]string{"--mode", "allegro", "--disable-pipe", "--disable-discovery"})
	if err != nil {
		t.Fatalf("parseFlags disable failed: %v", err)
	}
	if cfgNoPipe.pipeName != "" || cfgNoPipe.discoveryDir != "" {
		t.Fatalf("expected empty pipeName/discoveryDir when disabled, got %+v", cfgNoPipe)
	}

	// Create real Windows Named Pipe with Protected SID DACL + FILE_FLAG_FIRST_PIPE_INSTANCE
	pipeName := uniqueTestPipeName(t, "dacl")
	ln, err := listenNamedPipe(pipeName)
	if err != nil {
		t.Fatalf("listenNamedPipe failed: %v", err)
	}

	// 0. Verify SDDL builder produces exact Protected SID DACL string
	wantInputSDDL := fmt.Sprintf("D:P(A;;GA;;;%s)(A;;GA;;;SY)(A;;GA;;;BA)", sid)
	if got := buildUserOnlySDDL(sid); got != wantInputSDDL {
		_ = ln.Close()
		t.Fatalf("buildUserOnlySDDL = %q, want %q", got, wantInputSDDL)
	}

	// 1. Inspect ACTUAL kernel DACL assigned by Windows to the pipe handle.
	// Note: Windows maps GENERIC_ALL (GA) to FILE_ALL_ACCESS (FA) on named pipe kernel objects,
	// and ConvertSecurityDescriptorToStringSecurityDescriptorW canonicalizes well-known SIDs
	// such as built-in Administrator (RID -500, e.g. GitHub Actions runneradmin) to "LA",
	// LocalSystem (S-1-5-18) to "SY", and Built-in Administrators (S-1-5-32-544) to "BA".
	kernelSDDL, err := inspectPipeListenerSDDL(ln)
	if err != nil {
		_ = ln.Close()
		t.Fatalf("inspectPipeListenerSDDL failed: %v", err)
	}
	allowedUserTokens := []string{sid}
	if strings.HasSuffix(sid, "-500") {
		allowedUserTokens = append(allowedUserTokens, "LA")
	}
	if sid == "S-1-5-18" {
		allowedUserTokens = append(allowedUserTokens, "SY")
	}
	if sid == "S-1-5-32-544" {
		allowedUserTokens = append(allowedUserTokens, "BA")
	}
	var allowedSDDLs []string
	for _, tok := range allowedUserTokens {
		allowedSDDLs = append(
			allowedSDDLs,
			fmt.Sprintf("D:P(A;;FA;;;%s)(A;;FA;;;SY)(A;;FA;;;BA)", tok),
			fmt.Sprintf("D:P(A;;GA;;;%s)(A;;GA;;;SY)(A;;GA;;;BA)", tok),
		)
	}
	matchedSDDL := false
	for _, cand := range allowedSDDLs {
		if kernelSDDL == cand {
			matchedSDDL = true
			break
		}
	}
	if !matchedSDDL {
		_ = ln.Close()
		t.Fatalf("kernel DACL mismatch:\n got: %q\nwant one of: %q", kernelSDDL, allowedSDDLs)
	}
	for _, forbiddenSID := range []string{";;;WD)", ";;;AU)", ";;;BU)", ";;;AN)"} {
		if strings.Contains(kernelSDDL, forbiddenSID) {
			_ = ln.Close()
			t.Fatalf("kernel DACL %q unexpectedly grants access to %q", kernelSDDL, forbiddenSID)
		}
	}

	// 2. Duplicate listenNamedPipe on the SAME name MUST fail (FILE_FLAG_FIRST_PIPE_INSTANCE)
	dupLn, dupErr := listenNamedPipe(pipeName)
	if dupErr == nil {
		_ = dupLn.Close()
		_ = ln.Close()
		t.Fatalf("expected duplicate listenNamedPipe on %s to fail (squatting protection)", pipeName)
	}
	if !errors.Is(dupErr, errAccessDenied) {
		_ = ln.Close()
		t.Fatalf("expected ERROR_ACCESS_DENIED for duplicate pipe instance, got: %v", dupErr)
	}

	// 3. Multiple concurrent clients MUST succeed (subsequent instances omit FILE_FLAG_FIRST_PIPE_INSTANCE)
	accepted := make(chan net.Conn, 2)
	acceptErr := make(chan error, 1)
	go func() {
		for i := 0; i < 2; i++ {
			c, err := ln.Accept()
			if err != nil {
				acceptErr <- err
				return
			}
			accepted <- c
		}
	}()

	c1, err := dialNamedPipe(pipeName, 2*time.Second)
	if err != nil {
		_ = ln.Close()
		t.Fatalf("dial client 1 failed: %v", err)
	}
	c2, err := dialNamedPipe(pipeName, 2*time.Second)
	if err != nil {
		_ = c1.Close()
		_ = ln.Close()
		t.Fatalf("dial client 2 failed (unexpected ERROR_PIPE_BUSY): %v", err)
	}

	var s1, s2 net.Conn
	for i := 0; i < 2; i++ {
		select {
		case err := <-acceptErr:
			t.Fatalf("accept failed: %v", err)
		case sc := <-accepted:
			if s1 == nil {
				s1 = sc
			} else {
				s2 = sc
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for server accept %d", i+1)
		}
	}

	// Close everything and verify pipe name can be cleanly re-bound (no leaked handles)
	_ = c1.Close()
	_ = c2.Close()
	_ = s1.Close()
	_ = s2.Close()
	if err := ln.Close(); err != nil {
		t.Fatalf("listener close failed: %v", err)
	}

	ln2, err := listenNamedPipe(pipeName)
	if err != nil {
		t.Fatalf("re-binding pipe %s after clean close failed (possible handle leak): %v", pipeName, err)
	}
	_ = ln2.Close()
}

func TestAllegroNamedPipeFullDuplexMuxAndPluginChannel(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	freePort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	pipeName := uniqueTestPipeName(t, "allegro-mux")
	discDir := t.TempDir()

	cfg := config{
		mode:         "allegro",
		instanceID:   "inst-pipe-mux-1",
		designName:   "mux_board.brd",
		portStart:    freePort,
		portEnd:      freePort + 5,
		pipeName:     pipeName,
		discoveryDir: discDir,
		installID:    "test-install",
	}
	srv := newAllegroServer(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- srv.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	// Verify TCP challenge advertises protocolVersion: 2 and pipeName
	tcpConn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		t.Fatalf("dial tcp: %v", err)
	}
	tcpReader := bufio.NewReader(tcpConn)
	chLine, err := tcpReader.ReadString('\n')
	if err != nil {
		_ = tcpConn.Close()
		t.Fatalf("read tcp challenge: %v", err)
	}
	_ = tcpConn.Close()
	var chFrame map[string]any
	if err := json.Unmarshal([]byte(chLine), &chFrame); err != nil {
		t.Fatalf("unmarshal challenge: %v", err)
	}
	if chFrame["protocolVersion"] != float64(2) || chFrame["pipeName"] != pipeName {
		t.Fatalf("TCP challenge missing v2 metadata: %v", chFrame)
	}

	// Connect single persistent Named Pipe v2 client
	pConn, err := dialNamedPipe(pipeName, 3*time.Second)
	if err != nil {
		t.Fatalf("dialNamedPipe failed: %v", err)
	}
	defer pConn.Close()
	_ = pConn.SetDeadline(time.Now().Add(6 * time.Second))

	pReader := bufio.NewReader(pConn)

	// 1. Immediate v2 hello frame without HMAC handshake
	helloLine, err := pReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read hello: %v", err)
	}
	var hello map[string]any
	if err := json.Unmarshal([]byte(helloLine), &hello); err != nil {
		t.Fatalf("unmarshal hello %q: %v", helloLine, err)
	}
	if hello["type"] != "hello" ||
		hello["protocolVersion"] != float64(2) ||
		hello["authMode"] != authModeNamedPipeSID ||
		hello["bridge"] != allegroBridgeSignature ||
		hello["pipeName"] != pipeName ||
		hello["designName"] != "mux_board.brd" {
		t.Fatalf("unexpected hello frame: %v", hello)
	}
	capsRaw, ok := hello["capabilities"].([]any)
	if !ok || len(capsRaw) < 4 {
		t.Fatalf("unexpected hello capabilities: %v", hello["capabilities"])
	}

	// Start concurrent demultiplexing reader on the SINGLE pipe connection
	eventsCh := make(chan map[string]any, 16)
	respsCh := make(chan map[string]any, 16)
	readErrCh := make(chan error, 1)
	go func() {
		for {
			line, err := pReader.ReadString('\n')
			if err != nil {
				readErrCh <- err
				return
			}
			var msg map[string]any
			if jErr := json.Unmarshal([]byte(line), &msg); jErr != nil {
				readErrCh <- jErr
				return
			}
			if _, isEvent := msg["event"]; isEvent {
				eventsCh <- msg
			} else {
				respsCh <- msg
			}
		}
	}()

	var writeMu sync.Mutex
	sendPipe := func(v map[string]any) {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		writeMu.Lock()
		_, err = pConn.Write(append(b, '\n'))
		writeMu.Unlock()
		if err != nil {
			t.Fatalf("write pipe: %v", err)
		}
	}

	// 2. Subscribe to ALL events on the same persistent pipe connection
	sendPipe(map[string]any{
		"id":      "sub-mux",
		"command": "subscribe",
		"params":  map[string]any{"topics": []string{"*"}},
	})
	subAck := <-respsCh
	if subAck["id"] != "sub-mux" || subAck["status"] != "OK" {
		t.Fatalf("unexpected subscribe ack: %v", subAck)
	}

	// 3. Concurrently stream events from stdin while sending RPCs & PLUGIN: requests over the SAME pipe!
	validHandle := "req_0123456789abcdef0123456789abcdef"
	sendPipe(map[string]any{
		"id":            "plug-1",
		"channel":       "plugin",
		"dropboxHandle": validHandle,
		"operationId":   "op-plug-1",
		"timeout":       5000,
	})

	// Verify Allegro stdout receives dedicated PLUGIN:<reqId>:<dropboxHandle> (NEVER REQUEST:)
	plugFrame, err := outReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read PLUGIN frame: %v", err)
	}
	wantPlugFrame := fmt.Sprintf("PLUGIN:plug-1:%s", validHandle)
	if strings.TrimSpace(plugFrame) != wantPlugFrame {
		t.Fatalf("expected %q, got %q", wantPlugFrame, strings.TrimSpace(plugFrame))
	}

	// Push async events while plug-1 is STILL active AND simultaneously send ping over the SAME pipe
	_, _ = io.WriteString(stdinW, `EVENT:plugin.progress:{"step":1,"pct":50}`+"\n")
	_, _ = io.WriteString(stdinW, "NOTIFY:designName:rev2_board.brd\n")
	sendPipe(map[string]any{
		"id":      "ping-concurrent",
		"command": "ping",
	})

	// Collect ping response and both events concurrently
	pingResp := <-respsCh
	if pingResp["id"] != "ping-concurrent" || pingResp["status"] != "OK" {
		t.Fatalf("unexpected concurrent ping resp: %v", pingResp)
	}
	pingResult := pingResp["result"].(map[string]any)
	if pingResult["pipeName"] != pipeName || pingResult["authMode"] != authModeNamedPipeSID || pingResult["busy"] != true {
		t.Fatalf("unexpected concurrent ping result: %v", pingResult)
	}

	seenProgress := false
	seenDesignChanged := false
	for !(seenProgress && seenDesignChanged) {
		select {
		case ev := <-eventsCh:
			switch ev["event"] {
			case "plugin.progress":
				seenProgress = true
			case "design.changed":
				seenDesignChanged = true
			}
		case err := <-readErrCh:
			t.Fatalf("pipe reader failed: %v", err)
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for multiplexed events (progress=%v, design=%v)", seenProgress, seenDesignChanged)
		}
	}

	// Verify a SECOND concurrent Named Pipe client works while Client 1 remains open
	pConn2, err := dialNamedPipe(pipeName, 2*time.Second)
	if err != nil {
		t.Fatalf("second concurrent named pipe client failed: %v", err)
	}
	_ = pConn2.SetDeadline(time.Now().Add(2 * time.Second))
	pReader2 := bufio.NewReader(pConn2)
	if _, err := pReader2.ReadString('\n'); err != nil {
		_ = pConn2.Close()
		t.Fatalf("client 2 hello read failed: %v", err)
	}
	_, _ = pConn2.Write([]byte(`{"id":"c2-ping","command":"ping"}` + "\n"))
	c2RespLine, err := pReader2.ReadString('\n')
	_ = pConn2.Close()
	if err != nil || !strings.Contains(c2RespLine, `"c2-ping"`) {
		t.Fatalf("client 2 ping failed: %q (%v)", c2RespLine, err)
	}

	// Complete plug-1 and verify response arrives on Client 1
	_, _ = io.WriteString(stdinW, `RESPONSE:plug-1:OK:"{\"applied\":true}"`+"\n")
	plugResp := <-respsCh
	if plugResp["id"] != "plug-1" || plugResp["status"] != "OK" {
		t.Fatalf("unexpected plug-1 response: %v", plugResp)
	}

	// Shut down cleanly
	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("server exited with error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("server did not shut down cleanly")
	}
}

func TestCaptureNamedPipeFullDuplexAndPluginChannel(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	freePort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	pipeName := uniqueTestPipeName(t, "capture-mux")
	discDir := t.TempDir()

	cfg := config{
		mode:         "capture",
		instanceID:   "cap-pipe-1",
		port:         freePort,
		pipeName:     pipeName,
		discoveryDir: discDir,
	}
	router := newCaptureRouter(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- router.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	_ = waitReadyPort(t, outReader)

	pConn, err := dialNamedPipe(pipeName, 3*time.Second)
	if err != nil {
		t.Fatalf("dialNamedPipe capture failed: %v", err)
	}
	defer pConn.Close()
	_ = pConn.SetDeadline(time.Now().Add(5 * time.Second))
	pReader := bufio.NewReader(pConn)

	// Hello frame
	helloLine, err := pReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read capture hello: %v", err)
	}
	var hello map[string]any
	if err := json.Unmarshal([]byte(helloLine), &hello); err != nil {
		t.Fatalf("unmarshal capture hello: %v", err)
	}
	if hello["type"] != "hello" || hello["bridge"] != captureBridgeSignature || hello["authMode"] != authModeNamedPipeSID {
		t.Fatalf("unexpected capture hello: %v", hello)
	}

	// Send plugin drop-box request
	handle := "req_abcdef0123456789abcdef0123456789"
	reqBytes, _ := json.Marshal(map[string]any{
		"id":            "cap-plug-1",
		"channel":       "plugin",
		"dropboxHandle": handle,
		"operationId":   "op-cap-1",
		"timeout":       5000,
	})
	if _, err := pConn.Write(append(reqBytes, '\n')); err != nil {
		t.Fatalf("write capture plugin req: %v", err)
	}

	// Verify dedicated PLUGIN: structured JSON frame (NEVER REQUEST:)
	frameLine, err := outReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read capture PLUGIN frame: %v", err)
	}
	trimmed := strings.TrimSpace(frameLine)
	if !strings.HasPrefix(trimmed, "PLUGIN:cap-plug-1:") {
		t.Fatalf("expected PLUGIN:cap-plug-1: prefix, got %q", trimmed)
	}
	payloadPart := strings.TrimPrefix(trimmed, "PLUGIN:cap-plug-1:")
	var capPayload struct {
		ID      string `json:"id"`
		Channel string `json:"channel"`
		Command string `json:"command"`
		Params  struct {
			Handle string `json:"handle"`
		} `json:"params"`
	}
	if err := json.Unmarshal([]byte(payloadPart), &capPayload); err != nil {
		t.Fatalf("invalid capture plugin JSON %q: %v", payloadPart, err)
	}
	if capPayload.ID != "cap-plug-1" ||
		capPayload.Channel != "plugin" ||
		capPayload.Command != "pluginDispatch" ||
		capPayload.Params.Handle != handle {
		t.Fatalf("unexpected capture plugin payload: %+v", capPayload)
	}

	// Respond from Capture Tcl
	_, _ = io.WriteString(stdinW, `RESPONSE:cap-plug-1:{"id":"cap-plug-1","status":"OK","result":{"updated":3}}`+"\n")
	respLine, err := pReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read capture plugin resp: %v", err)
	}
	var resp map[string]any
	if err := json.Unmarshal([]byte(respLine), &resp); err != nil || resp["status"] != "OK" {
		t.Fatalf("unexpected capture plugin resp: %q (%v)", respLine, err)
	}

	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("capture router error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("capture router did not exit")
	}
}
