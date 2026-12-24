package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

func sendTCPRequest(t *testing.T, port int, req map[string]any, badHMAC bool) map[string]any {
	t.Helper()
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		t.Fatalf("dial %d: %v", port, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))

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

	if badHMAC {
		req["hmac"] = "00000000"
	} else {
		req["hmac"] = computeHMAC(ch.Challenge)
	}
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

func waitReadyPort(t *testing.T, r *bufio.Reader) int {
	t.Helper()
	line, err := r.ReadString('\n')
	if err != nil {
		t.Fatalf("read READY: %v", err)
	}
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "READY:") {
		t.Fatalf("expected READY:<port>, got %q", line)
	}
	p, err := strconv.Atoi(strings.TrimPrefix(line, "READY:"))
	if err != nil || p <= 0 {
		t.Fatalf("invalid READY port %q", line)
	}
	return p
}

func TestAllegroServerProtocol(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	// Reserve a port to verify pool fallback
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen blocker: %v", err)
	}
	defer blocker.Close()
	blockedPort := blocker.Addr().(*net.TCPAddr).Port

	cfg := config{
		mode:       "allegro",
		instanceID: "inst-test-1",
		designName: "unnamed.brd",
		portStart:  blockedPort,
		portEnd:    blockedPort + 10,
	}
	srv := newAllegroServer(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- srv.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)
	if port == blockedPort {
		t.Fatalf("expected fallback off blocked port %d", blockedPort)
	}

	// 1. Bad HMAC rejected
	badResp := sendTCPRequest(t, port, map[string]any{
		"id":      "req-bad",
		"command": "ping",
	}, true)
	if badResp["error"] != "AUTH_FAILED" {
		t.Fatalf("expected AUTH_FAILED, got %v", badResp)
	}

	// 2. Ping returns initial designName
	pingResp := sendTCPRequest(t, port, map[string]any{
		"id":      "req-ping-1",
		"command": "ping",
	}, false)
	resMap := pingResp["result"].(map[string]any)
	if resMap["bridge"] != allegroBridgeSignature || resMap["designName"] != "unnamed.brd" {
		t.Fatalf("unexpected ping result: %v", resMap)
	}

	// 3. NOTIFY:designName updates reported designName
	_, _ = io.WriteString(stdinW, "NOTIFY:designName:board_v2.brd\n")
	time.Sleep(40 * time.Millisecond)
	pingResp2 := sendTCPRequest(t, port, map[string]any{
		"id":      "req-ping-2",
		"command": "ping",
	}, false)
	if pingResp2["result"].(map[string]any)["designName"] != "board_v2.brd" {
		t.Fatalf("designName did not update: %v", pingResp2)
	}

	// 4. Command forwarding + RESPONSE round-trip
	respCh := make(chan map[string]any, 1)
	go func() {
		respCh <- sendTCPRequest(t, port, map[string]any{
			"id":      "req-cmd-1",
			"command": "boomflow_ping()",
			"timeout": 5000,
		}, false)
	}()

	reqLine, err := outReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read REQUEST: %v", err)
	}
	if strings.TrimSpace(reqLine) != "REQUEST:req-cmd-1:boomflow_ping()" {
		t.Fatalf("unexpected REQUEST line: %q", reqLine)
	}
	_, _ = io.WriteString(stdinW, "RESPONSE:req-cmd-1:OK:\"pong:ok\"\n")

	cmdResp := <-respCh
	if cmdResp["status"] != "OK" || cmdResp["result"] != "\"pong:ok\"" {
		t.Fatalf("unexpected cmd response: %v", cmdResp)
	}

	// 5. Closing stdin shuts down cleanly
	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("server returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("server did not exit on stdin EOF")
	}
}

func TestCaptureRouterProtocol(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	// Pick an ephemeral free port
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	freePort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	cfg := config{
		mode:       "capture",
		instanceID: "cap-test-1",
		port:       freePort,
	}
	router := newCaptureRouter(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- router.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)
	if port != freePort {
		t.Fatalf("expected port %d, got %d", freePort, port)
	}

	// 1. Send slow command, verify ping responds immediately with busy=true
	cmdRespCh := make(chan map[string]any, 1)
	go func() {
		cmdRespCh <- sendTCPRequest(t, port, map[string]any{
			"id":      "cap-1",
			"command": "getOpenDesigns",
			"params":  map[string]any{"x": 1},
			"timeout": 5000,
		}, false)
	}()

	reqLine, err := outReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read capture REQUEST: %v", err)
	}
	if !strings.HasPrefix(reqLine, "REQUEST:cap-1:") {
		t.Fatalf("unexpected capture REQUEST: %q", reqLine)
	}

	statusResp := sendTCPRequest(t, port, map[string]any{
		"id":      "cap-ping",
		"command": "status",
	}, false)
	res := statusResp["result"].(map[string]any)
	if res["bridge"] != captureBridgeSignature || res["mode"] != "router" || res["busy"] != true || res["activeCommand"] != "getOpenDesigns" {
		t.Fatalf("unexpected status while busy: %v", res)
	}

	// 2. Complete command
	_, _ = io.WriteString(stdinW, "RESPONSE:cap-1:{\"id\":\"cap-1\",\"status\":\"OK\",\"result\":{\"designs\":[]}}\n")
	cmdResp := <-cmdRespCh
	if cmdResp["status"] != "OK" {
		t.Fatalf("unexpected capture cmd response: %v", cmdResp)
	}

	// 3. Stdin EOF shuts down cleanly
	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("router returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("router did not exit on stdin EOF")
	}
}

func openEventSubscriber(t *testing.T, port int, topics []string) (net.Conn, *bufio.Reader) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 2*time.Second)
	if err != nil {
		t.Fatalf("dial subscriber %d: %v", port, err)
	}
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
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
		"id":      "sub-1",
		"command": "subscribe",
		"params":  map[string]any{"topics": topics},
		"hmac":    computeHMAC(ch.Challenge),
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

func TestAllegroServerFIFOAndEvents(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	freePort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	cfg := config{
		mode:       "allegro",
		instanceID: "inst-fifo-1",
		designName: "init.brd",
		portStart:  freePort,
		portEnd:    freePort + 5,
	}
	srv := newAllegroServer(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- srv.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	// 1. Subscribe to events
	subConn, subReader := openEventSubscriber(t, port, []string{"design.*", "skill.form.event"})
	defer subConn.Close()

	// 2. NOTIFY:designName broadcasts design.changed
	_, _ = io.WriteString(stdinW, "NOTIFY:designName:power_board.brd\n")
	evLine1, err := subReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read design.changed event: %v", err)
	}
	var ev1 map[string]any
	if err := json.Unmarshal([]byte(evLine1), &ev1); err != nil {
		t.Fatalf("unmarshal ev1: %v", err)
	}
	if ev1["event"] != "design.changed" {
		t.Fatalf("expected design.changed, got %v", ev1)
	}

	// 3. Explicit EVENT:skill.form.event broadcasts and non-matching topic is filtered
	_, _ = io.WriteString(stdinW, "EVENT:ignored.topic:{\"x\":1}\n")
	_, _ = io.WriteString(stdinW, "EVENT:skill.form.event:{\"formId\":\"f1\",\"field\":\"ok\"}\n")
	evLine2, err := subReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read skill.form.event: %v", err)
	}
	var ev2 map[string]any
	if err := json.Unmarshal([]byte(evLine2), &ev2); err != nil {
		t.Fatalf("unmarshal ev2: %v", err)
	}
	if ev2["event"] != "skill.form.event" {
		t.Fatalf("expected skill.form.event, got %v", ev2)
	}

	// 4. FIFO serialization: req-1 stays active while req-2 queues, then req-2 dispatches after req-1 completes
	resp1Ch := make(chan map[string]any, 1)
	resp2Ch := make(chan map[string]any, 1)
	go func() {
		resp1Ch <- sendTCPRequest(t, port, map[string]any{
			"id":      "fifo-1",
			"command": "boomflow_step1()",
			"timeout": 5000,
		}, false)
	}()

	reqLine1, err := outReader.ReadString('\n')
	if err != nil || strings.TrimSpace(reqLine1) != "REQUEST:fifo-1:boomflow_step1()" {
		t.Fatalf("unexpected first REQUEST: %q (%v)", reqLine1, err)
	}

	// Queue second request while first is active
	go func() {
		resp2Ch <- sendTCPRequest(t, port, map[string]any{
			"id":      "fifo-2",
			"command": "boomflow_step2()",
			"timeout": 5000,
		}, false)
	}()
	time.Sleep(50 * time.Millisecond)

	// Ping should report busy=true and protocol=2 while fifo-1 is in flight
	pingResp := sendTCPRequest(t, port, map[string]any{
		"id":      "fifo-ping",
		"command": "ping",
	}, false)
	resMap := pingResp["result"].(map[string]any)
	if resMap["protocol"] != float64(2) || resMap["busy"] != true {
		t.Fatalf("expected protocol=2 and busy=true, got %v", resMap)
	}

	// Complete fifo-1; only now should fifo-2 be forwarded
	_, _ = io.WriteString(stdinW, "RESPONSE:fifo-1:OK:\"one\"\n")
	if r1 := <-resp1Ch; r1["status"] != "OK" {
		t.Fatalf("unexpected resp1: %v", r1)
	}
	reqLine2, err := outReader.ReadString('\n')
	if err != nil || strings.TrimSpace(reqLine2) != "REQUEST:fifo-2:boomflow_step2()" {
		t.Fatalf("unexpected second REQUEST: %q (%v)", reqLine2, err)
	}
	_, _ = io.WriteString(stdinW, "RESPONSE:fifo-2:OK:\"two\"\n")
	if r2 := <-resp2Ch; r2["status"] != "OK" {
		t.Fatalf("unexpected resp2: %v", r2)
	}

	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("server returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("server did not exit")
	}
}

func TestCaptureRouterEventsAndTimeoutUnblock(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	freePort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	cfg := config{
		mode:       "capture",
		instanceID: "cap-ev-1",
		port:       freePort,
	}
	router := newCaptureRouter(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- router.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	subConn, subReader := openEventSubscriber(t, port, []string{"*"})
	defer subConn.Close()

	// 1. Capture EVENT broadcast
	_, _ = io.WriteString(stdinW, "EVENT:capture.design.changed:{\"name\":\"top.dsn\",\"path\":\"C:/proj/top.dsn\"}\n")
	evLine, err := subReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read capture event: %v", err)
	}
	var ev map[string]any
	if err := json.Unmarshal([]byte(evLine), &ev); err != nil {
		t.Fatalf("unmarshal capture event: %v", err)
	}
	if ev["event"] != "capture.design.changed" || ev["bridge"] != captureBridgeSignature {
		t.Fatalf("unexpected capture event: %v", ev)
	}

	// 2. Active request times out -> next queued request still dispatches instead of stalling
	resp1Ch := make(chan map[string]any, 1)
	resp2Ch := make(chan map[string]any, 1)
	go func() {
		resp1Ch <- sendTCPRequest(t, port, map[string]any{
			"id":      "cap-slow",
			"command": "slowCmd",
			"timeout": 250,
		}, false)
	}()
	reqLine1, err := outReader.ReadString('\n')
	if err != nil || !strings.HasPrefix(reqLine1, "REQUEST:cap-slow:") {
		t.Fatalf("unexpected cap-slow REQUEST: %q (%v)", reqLine1, err)
	}

	go func() {
		resp2Ch <- sendTCPRequest(t, port, map[string]any{
			"id":      "cap-next",
			"command": "nextCmd",
			"timeout": 5000,
		}, false)
	}()

	// Let cap-slow time out (timeoutLoop ticks every 500ms)
	r1 := <-resp1Ch
	if r1["error"] != "CAPTURE_BRIDGE_TIMEOUT" {
		t.Fatalf("expected CAPTURE_BRIDGE_TIMEOUT, got %v", r1)
	}

	reqLine2, err := outReader.ReadString('\n')
	if err != nil || !strings.HasPrefix(reqLine2, "REQUEST:cap-next:") {
		t.Fatalf("expected cap-next to dispatch after active timeout, got %q (%v)", reqLine2, err)
	}
	_, _ = io.WriteString(stdinW, "RESPONSE:cap-next:{\"id\":\"cap-next\",\"status\":\"OK\",\"result\":{}}\n")
	if r2 := <-resp2Ch; r2["status"] != "OK" {
		t.Fatalf("unexpected cap-next response: %v", r2)
	}

	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("router returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("router did not exit")
	}
}

func TestAllegroServerChunkedLargeResponse(t *testing.T) {
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	var stderrBuf bytes.Buffer

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen probe: %v", err)
	}
	freePort := probe.Addr().(*net.TCPAddr).Port
	_ = probe.Close()

	cfg := config{
		mode:       "allegro",
		instanceID: "inst-chunk-166",
		designName: "test_166.brd",
		portStart:  freePort,
		portEnd:    freePort + 5,
	}
	srv := newAllegroServer(cfg, stdinR, stdoutW, &stderrBuf)

	done := make(chan error, 1)
	go func() {
		done <- srv.run()
	}()

	outReader := bufio.NewReader(stdoutR)
	port := waitReadyPort(t, outReader)

	respCh := make(chan map[string]any, 1)
	go func() {
		respCh <- sendTCPRequest(t, port, map[string]any{
			"id":      "req-chunk-1",
			"command": "boomflow_QTE_GetContext()",
			"timeout": 5000,
		}, false)
	}()

	reqLine, err := outReader.ReadString('\n')
	if err != nil {
		t.Fatalf("read REQUEST: %v", err)
	}
	if strings.TrimSpace(reqLine) != "REQUEST:req-chunk-1:boomflow_QTE_GetContext()" {
		t.Fatalf("unexpected REQUEST: %q", reqLine)
	}

	// Simulate Allegro 16.6 boomflow_bridge_write_ipc splitting a >32KB UTF-8 response
	// into 2048-byte chunks (deliberately splitting multi-byte Chinese characters across boundaries).
	payload := `"` + strings.Repeat(`{\"designDir\":\"D:/项目板卡/测试_166\",\"film\":\"01_TOP\"},`, 600) + `"`
	fullLine := []byte("RESPONSE:req-chunk-1:OK:" + payload + "\n")
	if len(fullLine) <= 32*1024 {
		t.Fatalf("expected >32KB payload, got %d bytes", len(fullLine))
	}

	const chunkSize = 2048
	for off := 0; off < len(fullLine); off += chunkSize {
		end := off + chunkSize
		if end > len(fullLine) {
			end = len(fullLine)
		}
		if _, err := stdinW.Write(fullLine[off:end]); err != nil {
			t.Fatalf("write chunk at %d: %v", off, err)
		}
	}

	cmdResp := <-respCh
	if cmdResp["status"] != "OK" {
		t.Fatalf("unexpected status: %v", cmdResp["status"])
	}
	if cmdResp["result"] != payload {
		gotStr, _ := cmdResp["result"].(string)
		t.Fatalf("chunked payload mismatch: got len %d, want len %d", len(gotStr), len(payload))
	}

	_ = stdinW.Close()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("server returned error: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("server did not exit on stdin EOF")
	}
}

func TestPreserveNonUTF8SkillResultPreservesGBKBytesWithoutReplacement(t *testing.T) {
	// Valid UTF-8 passes through unchanged
	utf8Payload := `"{\"designDir\":\"D:/项目/测试\"}"`
	if got := preserveNonUTF8SkillResult(utf8Payload); got != utf8Payload {
		t.Fatalf("expected valid UTF-8 untouched, got %q", got)
	}

	// Simulate older boomflow_bridge.il sprintf("%L") on Chinese Windows GBK:
	// "项目板" (GBK: CF EE C4 BF B0 E5) containing raw non-UTF-8 GBK bytes (0xB0, 0xE5)
	// alongside SKILL %L octal escapes (\317\356).
	rawMixed := string([]byte{
		'"', '{', '\\', '"', 'p', '\\', '"', ':', '\\', '"',
		'\\', '3', '1', '7', '\\', '3', '5', '6',
		0xC4, 0xBF,
		0xB0, 0xE5,
		'\\', '"', '}', '"',
	})
	escaped := preserveNonUTF8SkillResult(rawMixed)
	want := `"{\"p\":\"\317\356\304\277\260\345\"}"`
	if escaped != want {
		t.Fatalf("escaped mismatch:\n got: %q\nwant: %q", escaped, want)
	}

	// Must marshal cleanly through JSON without inserting U+FFFD
	marshaled, err := json.Marshal(map[string]any{"result": escaped})
	if err != nil {
		t.Fatalf("json marshal failed: %v", err)
	}
	if strings.Contains(string(marshaled), "\uFFFD") {
		t.Fatalf("unexpected U+FFFD replacement in JSON: %s", string(marshaled))
	}
}
