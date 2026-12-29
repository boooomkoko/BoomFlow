// BoomFlow native Cadence bridge server (TCP + Windows Named Pipe v2).
//
// Zero-dependency replacement for:
//   - Cadence/allegro/tcp_bridge_server.js     (--mode allegro)
//   - Cadence/capture/capture_router_server.js (--mode capture)
//
// Communicates with Allegro SKILL (ipcBeginProcess) or OrCAD Capture Tcl
// (bidirectional pipe) over stdin/stdout, while exposing:
//   - Windows Named Pipe v2 with Protected SID DACL and full-duplex multiplexing
//   - Backward-compatible localhost TCP JSON-lines endpoint with HMAC auth
//   - Dedicated PLUGIN: drop-box channel and timeout Unknown-state reconciliation
package main

import (
	"bufio"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	bridgeHMACKey          = "boomflow-bridge-hmac-v1-9f3a7c2e8d1b"
	allegroBridgeSignature = "boomflow-allegro-bridge"
	captureBridgeSignature = "boomflow-capture-bridge"

	defaultAllegroPortStart = 8331
	defaultAllegroPortEnd   = 8345
	defaultCapturePort      = 8330
	defaultTimeoutMs        = 45000
	minTimeoutMs            = 200
	timeoutTickInterval     = 100 * time.Millisecond
)

type config struct {
	mode                     string
	instanceID               string
	designName               string
	port                     int
	portStart                int
	portEnd                  int
	verbose                  bool
	pipeName                 string
	disablePipe              bool
	discoveryDir             string
	disableDiscovery         bool
	installID                string
	runtimeID                string
	exePath                  string
	hmacKeyFile              string
	allowLegacyPluginChannel bool
}

type incomingRequest struct {
	ID            string          `json:"id"`
	Command       string          `json:"command"`
	Channel       string          `json:"channel,omitempty"`
	DropboxHandle string          `json:"dropboxHandle,omitempty"`
	OperationID   string          `json:"operationId,omitempty"`
	Params        json.RawMessage `json:"params"`
	Timeout       *float64        `json:"timeout"`
	HMAC          string          `json:"hmac"`
}

type reconcileParams struct {
	OperationID string `json:"operationId"`
	RequestID   string `json:"requestId"`
	Reason      string `json:"reason"`
	DropQueued  bool   `json:"dropQueued"`
}

func parseReconcileParams(raw json.RawMessage) reconcileParams {
	var p reconcileParams
	if len(raw) == 0 {
		return p
	}
	_ = json.Unmarshal(raw, &p)
	p.OperationID = strings.TrimSpace(p.OperationID)
	p.RequestID = strings.TrimSpace(p.RequestID)
	p.Reason = strings.TrimSpace(p.Reason)
	return p
}

type clientConn struct {
	conn         net.Conn
	wmu          sync.Mutex
	authMode     string
	v2Authorized bool
	isNamedPipe  bool
}

func (c *clientConn) writeJSON(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	return c.writeRawLine(b)
}

func (c *clientConn) writeRawLine(line []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if len(line) == 0 || line[len(line)-1] != '\n' {
		buf := make([]byte, len(line)+1)
		copy(buf, line)
		buf[len(line)] = '\n'
		line = buf
	}
	_, err := c.conn.Write(line)
	return err
}

func (c *clientConn) close() {
	_ = c.conn.Close()
}

func generateChallenge() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}

func computeHMACWithKey(key, challenge string) string {
	mac := hmac.New(sha256.New, []byte(key))
	_, _ = mac.Write([]byte(challenge))
	return hex.EncodeToString(mac.Sum(nil))
}

func verifyHMACWithKey(key, challenge, candidate string) bool {
	if candidate == "" {
		return false
	}
	expected := computeHMACWithKey(key, challenge)
	return hmac.Equal([]byte(strings.ToLower(candidate)), []byte(expected))
}

func computeHMAC(challenge string) string {
	return computeHMACWithKey(bridgeHMACKey, challenge)
}

func verifyHMAC(challenge, candidate string) bool {
	return verifyHMACWithKey(bridgeHMACKey, challenge, candidate)
}

func resolveTimeout(raw *float64) time.Duration {
	if raw == nil {
		return defaultTimeoutMs * time.Millisecond
	}
	ms := int64(*raw)
	if ms < minTimeoutMs {
		ms = minTimeoutMs
	}
	return time.Duration(ms) * time.Millisecond
}

func envInt(name string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return fallback
	}
	return n
}

func parseFlags(args []string) (config, error) {
	fs := flag.NewFlagSet("boomflow_bridge_server", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	var cfg config
	fs.StringVar(&cfg.mode, "mode", "allegro", "bridge mode: allegro or capture")
	fs.StringVar(&cfg.instanceID, "instance-id", "", "bridge instance identifier")
	fs.StringVar(&cfg.designName, "design-name", "", "initial Allegro design name")
	fs.IntVar(&cfg.port, "port", 0, "TCP port (capture mode)")
	fs.IntVar(&cfg.portStart, "port-start", 0, "TCP port pool start (allegro mode)")
	fs.IntVar(&cfg.portEnd, "port-end", 0, "TCP port pool end (allegro mode)")
	fs.BoolVar(&cfg.verbose, "verbose", false, "enable verbose stderr logs")
	fs.StringVar(&cfg.pipeName, "pipe-name", "", "override Windows Named Pipe name")
	fs.BoolVar(&cfg.disablePipe, "disable-pipe", false, "disable Windows Named Pipe v2 server")
	fs.StringVar(&cfg.discoveryDir, "discovery-dir", "", "directory for atomic session discovery JSON")
	fs.BoolVar(&cfg.disableDiscovery, "disable-discovery", false, "disable session discovery JSON output")
	fs.StringVar(&cfg.installID, "install-id", "", "installation identifier for session discovery")
	fs.StringVar(&cfg.runtimeID, "runtime-id", "", "versioned Cadence runtime identifier")
	fs.StringVar(&cfg.hmacKeyFile, "hmac-key-file", "", "path to HMAC key file (auto-created if missing)")

	if err := fs.Parse(args); err != nil {
		return cfg, err
	}

	cfg.mode = strings.ToLower(strings.TrimSpace(cfg.mode))
	if cfg.mode == "" {
		cfg.mode = "allegro"
	}
	if cfg.mode != "allegro" && cfg.mode != "capture" {
		return cfg, fmt.Errorf("unsupported mode %q (expected allegro or capture)", cfg.mode)
	}
	cfg.instanceID = strings.TrimSpace(cfg.instanceID)
	cfg.designName = decodeOSANSI(strings.TrimSpace(cfg.designName))
	cfg.pipeName = strings.TrimSpace(cfg.pipeName)
	cfg.discoveryDir = strings.TrimSpace(cfg.discoveryDir)
	cfg.installID = strings.TrimSpace(cfg.installID)
	cfg.runtimeID = strings.TrimSpace(cfg.runtimeID)
	cfg.exePath = currentExecutablePath()
	if cfg.runtimeID == "" {
		cfg.runtimeID = inferRuntimeIDFromExePath(cfg.exePath)
	}
	cfg.hmacKeyFile = strings.TrimSpace(cfg.hmacKeyFile)

	if cfg.installID == "" {
		cfg.installID = defaultInstallID()
	}

	if cfg.disablePipe {
		cfg.pipeName = ""
	} else if cfg.pipeName == "" {
		if envPipe := strings.TrimSpace(os.Getenv("BOOMFLOW_PIPE_NAME")); envPipe != "" {
			cfg.pipeName = envPipe
		} else if pipeSupported() {
			cfg.pipeName = defaultPipeName(cfg.mode)
		}
	}

	if cfg.disableDiscovery {
		cfg.discoveryDir = ""
	} else if cfg.discoveryDir == "" {
		cfg.discoveryDir = defaultDiscoveryDir()
	}

	if cfg.mode == "allegro" {
		if cfg.instanceID == "" {
			cfg.instanceID = fmt.Sprintf("bridge-instance-%d", os.Getpid())
		}
		if cfg.designName == "" {
			cfg.designName = "unnamed.brd"
		}
		if cfg.portStart <= 0 {
			cfg.portStart = envInt("BOOMFLOW_TCP_PORT_START", defaultAllegroPortStart)
		}
		if cfg.portEnd <= 0 {
			cfg.portEnd = envInt("BOOMFLOW_TCP_PORT_END", defaultAllegroPortEnd)
		}
		if cfg.portEnd < cfg.portStart {
			cfg.portEnd = cfg.portStart
		}
	} else {
		if cfg.instanceID == "" {
			cfg.instanceID = fmt.Sprintf("capture-router-%d", os.Getpid())
		}
		if cfg.port <= 0 {
			cfg.port = envInt("BOOMFLOW_CAPTURE_TCP_PORT", defaultCapturePort)
		}
	}
	return cfg, nil
}

func buildServerCapabilities(activePipeName string, hmacKeyFromFile bool) []string {
	if activePipeName != "" {
		caps := make([]string, 0, len(defaultPipeCapabilities)+1)
		caps = append(caps, defaultPipeCapabilities...)
		if hmacKeyFromFile {
			caps = append(caps, "hmac-keyfile-v2")
		}
		return caps
	}
	if hmacKeyFromFile {
		return []string{"hmac-keyfile-v2", "dropbox-v1", "plugin-channel-v1"}
	}
	return []string{"tcp-hmac-v1"}
}

func primaryAuthMode(activePipeName string, hmacKeyFromFile bool) string {
	if activePipeName != "" {
		return authModeNamedPipeSID
	}
	if hmacKeyFromFile {
		return authModeHMACKeyFile
	}
	return authModeHMACLegacyV1
}

func marshalEventPayload(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(b)
}

type eventSubscriber struct {
	client *clientConn
	topics []string
	ch     chan []byte
	done   chan struct{}
	once   sync.Once
}

func (sub *eventSubscriber) close() {
	sub.once.Do(func() {
		close(sub.done)
	})
}

type eventHub struct {
	mu       sync.Mutex
	bridge   string
	port     int
	pipeName string
	instID   string
	subs     map[*eventSubscriber]struct{}
	closed   bool
}

func newEventHub(bridge, instID string) *eventHub {
	return &eventHub{
		bridge: bridge,
		instID: instID,
		subs:   make(map[*eventSubscriber]struct{}),
	}
}

func (h *eventHub) setPort(port int) {
	h.mu.Lock()
	h.port = port
	h.mu.Unlock()
}

func (h *eventHub) setPipeName(pipeName string) {
	h.mu.Lock()
	h.pipeName = pipeName
	h.mu.Unlock()
}

func parseSubscribeTopics(raw json.RawMessage) []string {
	if len(raw) == 0 {
		return []string{"*"}
	}
	var params struct {
		Topics []string `json:"topics"`
	}
	if err := json.Unmarshal(raw, &params); err != nil || len(params.Topics) == 0 {
		return []string{"*"}
	}
	out := make([]string, 0, len(params.Topics))
	for _, t := range params.Topics {
		trimmed := strings.TrimSpace(t)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	if len(out) == 0 {
		return []string{"*"}
	}
	return out
}

func eventTopicMatches(topic string, patterns []string) bool {
	if len(patterns) == 0 {
		return true
	}
	for _, pat := range patterns {
		if pat == "*" {
			return true
		}
		if strings.HasSuffix(pat, "*") {
			prefix := strings.TrimSuffix(pat, "*")
			if strings.HasPrefix(topic, prefix) {
				return true
			}
			continue
		}
		if strings.EqualFold(topic, pat) {
			return true
		}
	}
	return false
}

func parseEventStdinLine(line string) (string, string, bool) {
	if !strings.HasPrefix(line, "EVENT:") {
		return "", "", false
	}
	parts := strings.SplitN(line, ":", 3)
	if len(parts) < 3 {
		return "", "", false
	}
	topic := strings.TrimSpace(parts[1])
	if topic == "" {
		return "", "", false
	}
	return topic, strings.TrimSpace(parts[2]), true
}

func (h *eventHub) subscribe(client *clientConn, topics []string) *eventSubscriber {
	sub := &eventSubscriber{
		client: client,
		topics: topics,
		ch:     make(chan []byte, 128),
		done:   make(chan struct{}),
	}
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		sub.close()
		return sub
	}
	h.subs[sub] = struct{}{}
	h.mu.Unlock()

	go func() {
		defer h.unsubscribe(sub)
		for {
			select {
			case <-sub.done:
				return
			case line := <-sub.ch:
				if err := sub.client.writeRawLine(line); err != nil {
					sub.client.close()
					return
				}
			}
		}
	}()
	return sub
}

func (h *eventHub) unsubscribe(sub *eventSubscriber) {
	if sub == nil {
		return
	}
	h.mu.Lock()
	delete(h.subs, sub)
	h.mu.Unlock()
	sub.close()
}

func (h *eventHub) unsubscribeClient(client *clientConn) {
	h.mu.Lock()
	var matched []*eventSubscriber
	for sub := range h.subs {
		if sub.client == client {
			matched = append(matched, sub)
			delete(h.subs, sub)
		}
	}
	h.mu.Unlock()
	for _, sub := range matched {
		sub.close()
	}
}

func (h *eventHub) publish(topic string, payloadRaw string) {
	topic = strings.TrimSpace(topic)
	if topic == "" {
		return
	}

	var payloadVal any
	trimmedPayload := strings.TrimSpace(payloadRaw)
	if trimmedPayload != "" && json.Valid([]byte(trimmedPayload)) {
		payloadVal = json.RawMessage(trimmedPayload)
	} else if trimmedPayload == "" {
		payloadVal = map[string]any{}
	} else {
		payloadVal = map[string]any{"raw": trimmedPayload}
	}

	h.mu.Lock()
	if h.closed || len(h.subs) == 0 {
		h.mu.Unlock()
		return
	}
	msg := map[string]any{
		"event":      topic,
		"ts":         time.Now().UnixMilli(),
		"bridge":     h.bridge,
		"port":       h.port,
		"instanceId": h.instID,
		"payload":    payloadVal,
	}
	if h.pipeName != "" {
		msg["pipeName"] = h.pipeName
	}
	frame, err := json.Marshal(msg)
	if err != nil {
		h.mu.Unlock()
		return
	}
	frame = append(frame, '\n')
	targets := make([]*eventSubscriber, 0, len(h.subs))
	for sub := range h.subs {
		if eventTopicMatches(topic, sub.topics) {
			targets = append(targets, sub)
		}
	}
	h.mu.Unlock()

	for _, sub := range targets {
		select {
		case sub.ch <- frame:
		default:
			// Slow subscriber: drop frame rather than blocking stdinLoop
		}
	}
}

func (h *eventHub) closeAll() {
	h.mu.Lock()
	h.closed = true
	subs := make([]*eventSubscriber, 0, len(h.subs))
	for sub := range h.subs {
		subs = append(subs, sub)
		delete(h.subs, sub)
	}
	h.mu.Unlock()
	for _, sub := range subs {
		sub.close()
		sub.client.close()
	}
}

// =============================================================================
// Allegro Mode
// =============================================================================

type allegroPending struct {
	client        *clientConn
	requestID     string
	command       string
	channel       string
	dropboxHandle string
	operationID   string
	deadline      time.Time
	active        bool
}

func (p *allegroPending) isTrackedOperation() bool {
	return p.channel == channelPlugin || p.operationID != ""
}

type allegroServer struct {
	cfg             config
	stdin           io.Reader
	stdout          io.Writer
	stderr          io.Writer
	stdoutMu        sync.Mutex
	listener        net.Listener
	pipeListener    net.Listener
	activePort      int
	activePipeName  string
	hmacKey         string
	hmacKeyFromFile bool
	createdAtMs     int64
	events          *eventHub

	mu                    sync.Mutex
	discoveryPath         string
	resolvedDesignName    string
	activeRequestID       string
	activeCommand         string
	sessionBlockedUnknown bool
	unknownRequestID      string
	unknownOperationID    string
	unknownSinceMs        int64
	clients               map[*clientConn]struct{}
	pending               map[string]*allegroPending
	queue                 []string
	shuttingDown          bool
	stopCh                chan struct{}
	stopOnce              sync.Once
}

func newAllegroServer(cfg config, stdin io.Reader, stdout, stderr io.Writer) *allegroServer {
	return &allegroServer{
		cfg:     cfg,
		stdin:   stdin,
		stdout:  stdout,
		stderr:  stderr,
		hmacKey: bridgeHMACKey,
		events:  newEventHub(allegroBridgeSignature, cfg.instanceID),
		clients: make(map[*clientConn]struct{}),
		pending: make(map[string]*allegroPending),
		stopCh:  make(chan struct{}),
	}
}

func (s *allegroServer) logVerbose(format string, args ...any) {
	if s.cfg.verbose {
		_, _ = fmt.Fprintf(s.stderr, "[tcp-bridge] "+format+"\n", args...)
	}
}

func (s *allegroServer) logError(format string, args ...any) {
	_, _ = fmt.Fprintf(s.stderr, "[tcp-bridge] "+format+"\n", args...)
}

func (s *allegroServer) writeStdout(line string) {
	s.stdoutMu.Lock()
	defer s.stdoutMu.Unlock()
	_, _ = io.WriteString(s.stdout, line)
}

func (s *allegroServer) displayDesignName() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resolvedDesignName != "" {
		return s.resolvedDesignName
	}
	norm := strings.TrimSpace(s.cfg.designName)
	if norm != "" {
		return norm
	}
	return "unnamed.brd"
}

func (s *allegroServer) capabilities() []string {
	return buildServerCapabilities(s.activePipeName, s.hmacKeyFromFile)
}

func (s *allegroServer) buildDiscoveryRecord() discoveryRecord {
	installID := strings.TrimSpace(s.cfg.installID)
	if installID == "" {
		installID = defaultInstallID()
	}
	return discoveryRecord{
		ProtocolVersion: 2,
		AuthMode:        primaryAuthMode(s.activePipeName, s.hmacKeyFromFile),
		PipeName:        s.activePipeName,
		TCPPort:         s.activePort,
		Bridge:          allegroBridgeSignature,
		InstanceID:      s.cfg.instanceID,
		PID:             os.Getpid(),
		InstallID:       installID,
		RuntimeID:       s.cfg.runtimeID,
		ExePath:         s.cfg.exePath,
		DesignName:      s.displayDesignName(),
		Capabilities:    s.capabilities(),
		CreatedAtMs:     s.createdAtMs,
	}
}

func (s *allegroServer) writeDiscoveryIfEnabled() error {
	if s.cfg.disableDiscovery || strings.TrimSpace(s.cfg.discoveryDir) == "" {
		return nil
	}
	path, err := writeDiscoveryRecord(s.cfg.discoveryDir, "allegro", s.buildDiscoveryRecord())
	if err != nil {
		return err
	}
	s.mu.Lock()
	if !s.shuttingDown {
		s.discoveryPath = path
	} else {
		removeDiscoveryRecord(path)
	}
	s.mu.Unlock()
	return nil
}

func (s *allegroServer) bind() error {
	if strings.TrimSpace(s.cfg.hmacKeyFile) != "" {
		key, err := loadOrCreateHMACKey(s.cfg.hmacKeyFile)
		if err != nil {
			s.logError("hmac key file error: %v", err)
			return err
		}
		s.hmacKey = key
		s.hmacKeyFromFile = true
	} else {
		s.hmacKey = bridgeHMACKey
		s.hmacKeyFromFile = false
	}

	var tcpLn net.Listener
	for port := s.cfg.portStart; port <= s.cfg.portEnd; port++ {
		ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			continue
		}
		tcpLn = ln
		break
	}
	if tcpLn == nil {
		s.logError("no available port in pool (%d-%d)", s.cfg.portStart, s.cfg.portEnd)
		return errors.New("no available port in pool")
	}

	s.listener = tcpLn
	s.activePort = tcpLn.Addr().(*net.TCPAddr).Port
	s.events.setPort(s.activePort)

	if !s.cfg.disablePipe && strings.TrimSpace(s.cfg.pipeName) != "" {
		pl, err := listenNamedPipe(s.cfg.pipeName)
		if err != nil {
			_ = s.listener.Close()
			s.listener = nil
			s.logError("named pipe listen error (%s): %v", s.cfg.pipeName, err)
			return err
		}
		s.pipeListener = pl
		s.activePipeName = s.cfg.pipeName
		s.events.setPipeName(s.activePipeName)
	}

	s.createdAtMs = time.Now().UnixMilli()
	if err := s.writeDiscoveryIfEnabled(); err != nil {
		if s.pipeListener != nil {
			_ = s.pipeListener.Close()
			s.pipeListener = nil
		}
		if s.listener != nil {
			_ = s.listener.Close()
			s.listener = nil
		}
		s.logError("discovery record write error: %v", err)
		return err
	}
	return nil
}

func (s *allegroServer) shutdown() {
	s.stopOnce.Do(func() {
		s.mu.Lock()
		s.shuttingDown = true
		conns := make([]*clientConn, 0, len(s.clients)+len(s.pending))
		seen := make(map[*clientConn]struct{}, len(s.clients)+len(s.pending))
		for c := range s.clients {
			seen[c] = struct{}{}
			conns = append(conns, c)
			delete(s.clients, c)
		}
		for id, p := range s.pending {
			if _, ok := seen[p.client]; !ok {
				seen[p.client] = struct{}{}
				conns = append(conns, p.client)
			}
			delete(s.pending, id)
		}
		s.queue = nil
		s.activeRequestID = ""
		s.activeCommand = ""
		s.sessionBlockedUnknown = false
		s.unknownRequestID = ""
		s.unknownOperationID = ""
		s.unknownSinceMs = 0
		discPath := s.discoveryPath
		s.discoveryPath = ""
		s.mu.Unlock()

		s.events.closeAll()
		close(s.stopCh)
		if s.pipeListener != nil {
			_ = s.pipeListener.Close()
		}
		if s.listener != nil {
			_ = s.listener.Close()
		}
		for _, c := range conns {
			c.close()
		}
		removeDiscoveryRecord(discPath)
	})
}

func (s *allegroServer) run() error {
	if err := s.bind(); err != nil {
		return err
	}
	defer s.shutdown()

	s.writeStdout(fmt.Sprintf("READY:%d\n", s.activePort))
	s.logVerbose("listening tcp=%d pipe=%s", s.activePort, s.activePipeName)

	go s.timeoutLoop()
	go s.stdinLoop()
	if s.pipeListener != nil {
		go s.acceptPipeLoop()
	}

	for {
		conn, err := s.listener.Accept()
		if err != nil {
			select {
			case <-s.stopCh:
				return nil
			default:
				s.logError("accept error: %v", err)
				return nil
			}
		}
		go s.handleConn(conn)
	}
}

func (s *allegroServer) acceptPipeLoop() {
	for {
		conn, err := s.pipeListener.Accept()
		if err != nil {
			select {
			case <-s.stopCh:
				return
			default:
				if errors.Is(err, net.ErrClosed) {
					return
				}
				s.logError("named pipe accept error: %v", err)
				return
			}
		}
		go s.handlePipeConn(conn)
	}
}

func (s *allegroServer) registerClient(client *clientConn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shuttingDown {
		return false
	}
	s.clients[client] = struct{}{}
	return true
}

func (s *allegroServer) handlePipeConn(rawConn net.Conn) {
	client := &clientConn{
		conn:         rawConn,
		authMode:     authModeNamedPipeSID,
		v2Authorized: true,
		isNamedPipe:  true,
	}
	if !s.registerClient(client) {
		client.close()
		return
	}
	defer func() {
		client.close()
		s.cleanupConn(client)
	}()

	helloFrame := map[string]any{
		"type":            "hello",
		"protocolVersion": 2,
		"authMode":        authModeNamedPipeSID,
		"bridge":          allegroBridgeSignature,
		"instanceId":      s.cfg.instanceID,
		"pid":             os.Getpid(),
		"pipeName":        s.activePipeName,
		"tcpPort":         s.activePort,
		"designName":      s.displayDesignName(),
		"capabilities":    s.capabilities(),
	}
	if s.cfg.runtimeID != "" {
		helloFrame["runtimeId"] = s.cfg.runtimeID
	}
	if err := client.writeJSON(helloFrame); err != nil {
		return
	}

	authenticated := true
	reader := bufio.NewReaderSize(rawConn, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			if keepOpen := s.handleClientLine(client, "", &authenticated, trimmed); !keepOpen {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *allegroServer) handleConn(rawConn net.Conn) {
	mode := authModeHMACLegacyV1
	if s.hmacKeyFromFile {
		mode = authModeHMACKeyFile
	}
	client := &clientConn{
		conn:         rawConn,
		authMode:     mode,
		v2Authorized: false,
		isNamedPipe:  false,
	}
	if !s.registerClient(client) {
		client.close()
		return
	}
	defer func() {
		client.close()
		s.cleanupConn(client)
	}()

	challenge, err := generateChallenge()
	if err != nil {
		return
	}
	chFrame := map[string]any{
		"challenge":       challenge,
		"protocolVersion": 2,
	}
	if s.activePipeName != "" {
		chFrame["pipeName"] = s.activePipeName
	}
	if err := client.writeJSON(chFrame); err != nil {
		return
	}

	authenticated := false
	reader := bufio.NewReaderSize(rawConn, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			if keepOpen := s.handleClientLine(client, challenge, &authenticated, trimmed); !keepOpen {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *allegroServer) handleReconcile(client *clientConn, reqID string, rawParams json.RawMessage) bool {
	params := parseReconcileParams(rawParams)

	var (
		wasBlocked   bool
		prevReqID    string
		prevOpID     string
		dispatchLine string
		dropped      []*allegroPending
	)

	s.mu.Lock()
	if s.shuttingDown {
		s.mu.Unlock()
		return false
	}
	if s.sessionBlockedUnknown {
		if params.OperationID != "" && s.unknownOperationID != "" && params.OperationID != s.unknownOperationID {
			expectedOp := s.unknownOperationID
			s.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "RECONCILE_MISMATCH",
				"message": fmt.Sprintf("Blocked operationId is %q, not %q", expectedOp, params.OperationID),
			})
			return true
		}
		if params.RequestID != "" && params.RequestID != s.unknownRequestID {
			expectedReq := s.unknownRequestID
			s.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "RECONCILE_MISMATCH",
				"message": fmt.Sprintf("Blocked requestId is %q, not %q", expectedReq, params.RequestID),
			})
			return true
		}
		wasBlocked = true
		prevReqID = s.unknownRequestID
		prevOpID = s.unknownOperationID
		s.sessionBlockedUnknown = false
		s.unknownRequestID = ""
		s.unknownOperationID = ""
		s.unknownSinceMs = 0

		if params.DropQueued {
			for _, qid := range s.queue {
				if p, ok := s.pending[qid]; ok && !p.active {
					dropped = append(dropped, p)
					delete(s.pending, qid)
				}
			}
			s.queue = nil
		} else {
			dispatchLine = s.popNextLocked()
		}
	}
	s.mu.Unlock()

	if wasBlocked {
		s.events.publish("bridge.session_reconciled", marshalEventPayload(map[string]any{
			"reason":       "explicit_reconcile",
			"requestId":    prevReqID,
			"operationId":  prevOpID,
			"clientReason": params.Reason,
		}))
	}

	for _, item := range dropped {
		_ = item.client.writeJSON(map[string]any{
			"id":          item.requestID,
			"error":       "SESSION_RECONCILED_DROPPED",
			"operationId": item.operationID,
			"message":     "Queued request dropped during explicit session reconciliation",
		})
	}

	res := map[string]any{
		"reconciled":     wasBlocked,
		"wasBlocked":     wasBlocked,
		"sessionBlocked": false,
	}
	if wasBlocked {
		res["previousRequestId"] = prevReqID
		if prevOpID != "" {
			res["previousOperationId"] = prevOpID
		}
	}
	_ = client.writeJSON(map[string]any{
		"id":     reqID,
		"status": "OK",
		"result": res,
	})

	if dispatchLine != "" {
		s.writeStdout(dispatchLine)
	}
	return true
}

func (s *allegroServer) handleClientLine(client *clientConn, challenge string, authenticated *bool, line string) bool {
	var req incomingRequest
	if err := json.Unmarshal([]byte(line), &req); err != nil {
		_ = client.writeJSON(map[string]any{
			"id":      "parse-error",
			"error":   "PARSE_ERROR",
			"message": err.Error(),
		})
		return true
	}

	reqID := strings.TrimSpace(req.ID)
	command := strings.TrimSpace(req.Command)
	channel := strings.ToLower(strings.TrimSpace(req.Channel))
	if channel == "" {
		channel = channelBuiltin
	}

	if reqID == "" || (channel == channelBuiltin && command == "") {
		idOut := reqID
		if idOut == "" {
			idOut = "unknown"
		}
		_ = client.writeJSON(map[string]any{
			"id":      idOut,
			"error":   "INVALID_REQUEST",
			"message": "Missing id or command",
		})
		return true
	}

	if !*authenticated {
		if !verifyHMACWithKey(s.hmacKey, challenge, req.HMAC) {
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "AUTH_FAILED",
				"message": "Challenge-response authentication failed",
			})
			return false
		}
		*authenticated = true
		if s.hmacKeyFromFile {
			client.v2Authorized = true
		}
		s.logVerbose("client authenticated (%s)", client.authMode)
	}

	if channel != channelBuiltin && channel != channelPlugin {
		_ = client.writeJSON(map[string]any{
			"id":      reqID,
			"error":   "INVALID_CHANNEL",
			"message": fmt.Sprintf("Unsupported channel %q", req.Channel),
		})
		return true
	}

	if channel == channelBuiltin {
		if strings.EqualFold(command, "ping") || strings.EqualFold(command, "status") {
			s.mu.Lock()
			busy := s.activeRequestID != "" || len(s.pending) > 0 || s.sessionBlockedUnknown
			activeCmd := s.activeCommand
			pendingCount := len(s.pending)
			blocked := s.sessionBlockedUnknown
			unknownReqID := s.unknownRequestID
			unknownOpID := s.unknownOperationID
			s.mu.Unlock()
			res := map[string]any{
				"pong":            true,
				"protocol":        2,
				"protocolVersion": 2,
				"bridge":          allegroBridgeSignature,
				"port":            s.activePort,
				"instanceId":      s.cfg.instanceID,
				"nodePid":         os.Getpid(),
				"designName":      s.displayDesignName(),
				"busy":            busy,
				"activeCommand":   activeCmd,
				"pendingCount":    pendingCount,
				"authMode":        client.authMode,
				"capabilities":    s.capabilities(),
				"sessionBlocked":  blocked,
			}
			if s.activePipeName != "" {
				res["pipeName"] = s.activePipeName
			}
			if s.cfg.runtimeID != "" {
				res["runtimeId"] = s.cfg.runtimeID
			}
			if blocked {
				res["unknownRequestId"] = unknownReqID
				if unknownOpID != "" {
					res["unknownOperationId"] = unknownOpID
				}
			}
			_ = client.writeJSON(map[string]any{
				"id":     reqID,
				"status": "OK",
				"result": res,
			})
			return true
		}

		if strings.EqualFold(command, "subscribe") {
			topics := parseSubscribeTopics(req.Params)
			s.events.subscribe(client, topics)
			_ = client.writeJSON(map[string]any{
				"id":     reqID,
				"status": "OK",
				"result": map[string]any{
					"subscribed": true,
					"protocol":   2,
					"topics":     topics,
				},
			})
			s.logVerbose("event subscriber registered (%v)", topics)
			return true
		}

		if command == commandReconcile {
			return s.handleReconcile(client, reqID, req.Params)
		}
	}

	var dropboxHandle string
	if channel == channelPlugin {
		handle, err := validatePluginRequest(req, client.v2Authorized || s.cfg.allowLegacyPluginChannel)
		if err != nil {
			code := "INVALID_PLUGIN_REQUEST"
			var pErr *pluginValidationError
			if errors.As(err, &pErr) {
				code = pErr.Code
			}
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   code,
				"message": err.Error(),
			})
			return true
		}
		dropboxHandle = handle
		command = "pluginDispatch"
	}

	timeout := resolveTimeout(req.Timeout)
	operationID := strings.TrimSpace(req.OperationID)
	var dispatchLine string
	s.mu.Lock()
	if s.shuttingDown {
		s.mu.Unlock()
		return false
	}
	if _, dup := s.pending[reqID]; dup {
		s.mu.Unlock()
		_ = client.writeJSON(map[string]any{
			"id":      reqID,
			"error":   "DUPLICATE_REQUEST",
			"message": "Duplicate request id",
		})
		return true
	}
	s.pending[reqID] = &allegroPending{
		client:        client,
		requestID:     reqID,
		command:       command,
		channel:       channel,
		dropboxHandle: dropboxHandle,
		operationID:   operationID,
		deadline:      time.Now().Add(timeout),
		active:        false,
	}
	s.queue = append(s.queue, reqID)
	dispatchLine = s.popNextLocked()
	s.mu.Unlock()

	s.logVerbose("queued %s (channel=%s)", reqID, channel)
	if dispatchLine != "" {
		s.writeStdout(dispatchLine)
	}
	return true
}

func (s *allegroServer) popNextLocked() string {
	if s.shuttingDown || s.activeRequestID != "" || s.sessionBlockedUnknown {
		return ""
	}
	for len(s.queue) > 0 {
		nextID := s.queue[0]
		s.queue = s.queue[1:]
		p, ok := s.pending[nextID]
		if !ok {
			continue
		}
		if p.channel == channelPlugin {
			frame, err := formatAllegroPluginFrame(nextID, p.dropboxHandle)
			if err != nil {
				delete(s.pending, nextID)
				continue
			}
			p.active = true
			s.activeRequestID = nextID
			s.activeCommand = "plugin:" + p.dropboxHandle
			s.logVerbose("plugin request %s -> %s", nextID, p.dropboxHandle)
			return frame
		}
		p.active = true
		s.activeRequestID = nextID
		s.activeCommand = p.command
		s.logVerbose("request %s", nextID)
		return fmt.Sprintf("REQUEST:%s:%s\n", nextID, p.command)
	}
	s.activeCommand = ""
	return ""
}

func (s *allegroServer) cleanupConn(client *clientConn) {
	s.events.unsubscribeClient(client)
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.clients, client)
	for id, p := range s.pending {
		if p.client == client && !p.active {
			delete(s.pending, id)
		}
	}
}

func (s *allegroServer) stdinLoop() {
	defer s.shutdown()
	reader := bufio.NewReaderSize(s.stdin, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			s.handleStdinLine(trimmed)
		}
		if err != nil {
			s.logVerbose("stdin closed")
			return
		}
	}
}

func (s *allegroServer) handleStdinLine(line string) {
	if line == "SHUTDOWN" {
		s.shutdown()
		return
	}
	if strings.HasPrefix(line, "NOTIFY:designName:") {
		name := decodeOSANSI(strings.TrimSpace(strings.TrimPrefix(line, "NOTIFY:designName:")))
		if name != "" && !strings.EqualFold(name, "unnamed.brd") {
			s.mu.Lock()
			changed := s.resolvedDesignName != name
			s.resolvedDesignName = name
			s.mu.Unlock()
			s.logVerbose("design name updated: %s", name)
			if changed {
				_ = s.writeDiscoveryIfEnabled()
				payloadBytes, _ := json.Marshal(map[string]string{"designName": name})
				s.events.publish("design.changed", string(payloadBytes))
			}
		}
		return
	}

	if topic, payload, ok := parseEventStdinLine(line); ok {
		s.events.publish(topic, payload)
		return
	}

	if !strings.HasPrefix(line, "RESPONSE:") {
		s.logVerbose("invalid response format %s", line)
		return
	}
	parts := strings.SplitN(line, ":", 4)
	if len(parts) < 4 {
		s.logVerbose("invalid response format %s", line)
		return
	}
	reqID := parts[1]
	status := parts[2]
	result := preserveNonUTF8SkillResult(parts[3])

	var (
		autoReconciled   bool
		reconciledReqID  string
		reconciledOpID   string
		dispatchLine     string
	)

	s.mu.Lock()
	if s.sessionBlockedUnknown && reqID == s.unknownRequestID {
		autoReconciled = true
		reconciledReqID = s.unknownRequestID
		reconciledOpID = s.unknownOperationID
		s.sessionBlockedUnknown = false
		s.unknownRequestID = ""
		s.unknownOperationID = ""
		s.unknownSinceMs = 0
	}
	if s.activeRequestID == reqID {
		s.activeRequestID = ""
		s.activeCommand = ""
	}
	p, ok := s.pending[reqID]
	if ok {
		delete(s.pending, reqID)
	}
	dispatchLine = s.popNextLocked()
	s.mu.Unlock()

	if autoReconciled {
		s.events.publish("bridge.session_reconciled", marshalEventPayload(map[string]any{
			"reason":      "late_response",
			"requestId":   reconciledReqID,
			"operationId": reconciledOpID,
			"lateStatus":  status,
			"lateResult":  result,
		}))
		s.logVerbose("auto-reconciled unknown session via late response %s", reconciledReqID)
	}

	if ok {
		_ = p.client.writeJSON(map[string]any{
			"id":     reqID,
			"status": status,
			"result": result,
		})
	} else if !autoReconciled {
		s.logVerbose("no pending request %s", reqID)
	}
	s.logVerbose("response %s %s", reqID, strings.TrimSpace(status))
	if dispatchLine != "" {
		s.writeStdout(dispatchLine)
	}
}

func preserveNonUTF8SkillResult(raw string) string {
	if raw == "" || utf8.ValidString(raw) {
		return raw
	}
	var b strings.Builder
	b.Grow(len(raw) + 32)
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if ch >= 0x80 {
			b.WriteByte('\\')
			b.WriteByte('0' + (ch >> 6))
			b.WriteByte('0' + ((ch >> 3) & 7))
			b.WriteByte('0' + (ch & 7))
		} else {
			b.WriteByte(ch)
		}
	}
	return b.String()
}

func (s *allegroServer) timeoutLoop() {
	ticker := time.NewTicker(timeoutTickInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopCh:
			return
		case now := <-ticker.C:
			var (
				expiredNormal []*allegroPending
				expiredUnknown *allegroPending
				blockedSinceMs int64
				dispatchLine  string
				shouldPop     bool
			)
			s.mu.Lock()
			for id, p := range s.pending {
				if now.After(p.deadline) {
					delete(s.pending, id)
					if s.activeRequestID == id {
						s.activeRequestID = ""
						s.activeCommand = ""
						if p.isTrackedOperation() {
							s.sessionBlockedUnknown = true
							s.unknownRequestID = p.requestID
							s.unknownOperationID = p.operationID
							s.unknownSinceMs = now.UnixMilli()
							blockedSinceMs = s.unknownSinceMs
							expiredUnknown = p
						} else {
							expiredNormal = append(expiredNormal, p)
							shouldPop = true
						}
					} else {
						expiredNormal = append(expiredNormal, p)
					}
				}
			}
			if shouldPop && !s.sessionBlockedUnknown {
				dispatchLine = s.popNextLocked()
			}
			s.mu.Unlock()

			if expiredUnknown != nil {
				s.events.publish("bridge.session_blocked", marshalEventPayload(map[string]any{
					"reason":      "timeout_unknown",
					"requestId":   expiredUnknown.requestID,
					"operationId": expiredUnknown.operationID,
					"channel":     expiredUnknown.channel,
					"sinceMs":     blockedSinceMs,
				}))
				resp := map[string]any{
					"id":             expiredUnknown.requestID,
					"error":          "TIMEOUT_UNKNOWN",
					"message":        "Active request timed out while Allegro execution state is unknown; session blocked until reconciled",
					"sessionBlocked": true,
				}
				if expiredUnknown.operationID != "" {
					resp["operationId"] = expiredUnknown.operationID
				}
				_ = expiredUnknown.client.writeJSON(resp)
				s.logVerbose("timeout unknown %s (session blocked)", expiredUnknown.requestID)
			}

			for _, item := range expiredNormal {
				resp := map[string]any{
					"id":      item.requestID,
					"error":   "TIMEOUT",
					"message": "Request timed out",
				}
				if item.operationID != "" {
					resp["operationId"] = item.operationID
				}
				_ = item.client.writeJSON(resp)
				s.logVerbose("timeout %s", item.requestID)
			}
			if dispatchLine != "" {
				s.writeStdout(dispatchLine)
			}
		}
	}
}

// =============================================================================
// Capture Router Mode
// =============================================================================

type capturePending struct {
	client        *clientConn
	requestID     string
	command       string
	channel       string
	dropboxHandle string
	operationID   string
	payload       string
	deadline      time.Time
	active        bool
}

func (p *capturePending) isTrackedOperation() bool {
	return p.channel == channelPlugin || p.operationID != ""
}

type captureRouter struct {
	cfg             config
	stdin           io.Reader
	stdout          io.Writer
	stderr          io.Writer
	stdoutMu        sync.Mutex
	listener        net.Listener
	pipeListener    net.Listener
	activePort      int
	activePipeName  string
	hmacKey         string
	hmacKeyFromFile bool
	createdAtMs     int64
	events          *eventHub

	mu                    sync.Mutex
	discoveryPath         string
	activeRequestID       string
	activeCommand         string
	sessionBlockedUnknown bool
	unknownRequestID      string
	unknownOperationID    string
	unknownSinceMs        int64
	clients               map[*clientConn]struct{}
	pending               map[string]*capturePending
	queue                 []string
	shuttingDown          bool
	stopCh                chan struct{}
	stopOnce              sync.Once
}

func newCaptureRouter(cfg config, stdin io.Reader, stdout, stderr io.Writer) *captureRouter {
	return &captureRouter{
		cfg:     cfg,
		stdin:   stdin,
		stdout:  stdout,
		stderr:  stderr,
		hmacKey: bridgeHMACKey,
		events:  newEventHub(captureBridgeSignature, cfg.instanceID),
		clients: make(map[*clientConn]struct{}),
		pending: make(map[string]*capturePending),
		stopCh:  make(chan struct{}),
	}
}

func (r *captureRouter) logVerbose(format string, args ...any) {
	if r.cfg.verbose {
		_, _ = fmt.Fprintf(r.stderr, "[capture-router] "+format+"\n", args...)
	}
}

func (r *captureRouter) logError(format string, args ...any) {
	_, _ = fmt.Fprintf(r.stderr, "[capture-router] "+format+"\n", args...)
}

func (r *captureRouter) writeStdout(line string) {
	r.stdoutMu.Lock()
	defer r.stdoutMu.Unlock()
	_, _ = io.WriteString(r.stdout, line)
}

func (r *captureRouter) capabilities() []string {
	return buildServerCapabilities(r.activePipeName, r.hmacKeyFromFile)
}

func (r *captureRouter) buildDiscoveryRecord() discoveryRecord {
	installID := strings.TrimSpace(r.cfg.installID)
	if installID == "" {
		installID = defaultInstallID()
	}
	return discoveryRecord{
		ProtocolVersion: 2,
		AuthMode:        primaryAuthMode(r.activePipeName, r.hmacKeyFromFile),
		PipeName:        r.activePipeName,
		TCPPort:         r.activePort,
		Bridge:          captureBridgeSignature,
		InstanceID:      r.cfg.instanceID,
		PID:             os.Getpid(),
		InstallID:       installID,
		RuntimeID:       r.cfg.runtimeID,
		ExePath:         r.cfg.exePath,
		DesignName:      "",
		Capabilities:    r.capabilities(),
		CreatedAtMs:     r.createdAtMs,
	}
}

func (r *captureRouter) bind() error {
	if strings.TrimSpace(r.cfg.hmacKeyFile) != "" {
		key, err := loadOrCreateHMACKey(r.cfg.hmacKeyFile)
		if err != nil {
			r.logError("hmac key file error: %v", err)
			return err
		}
		r.hmacKey = key
		r.hmacKeyFromFile = true
	} else {
		r.hmacKey = bridgeHMACKey
		r.hmacKeyFromFile = false
	}

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", r.cfg.port))
	if err != nil {
		r.logError("server error %v", err)
		return err
	}
	r.listener = ln
	r.activePort = ln.Addr().(*net.TCPAddr).Port
	r.events.setPort(r.activePort)

	if !r.cfg.disablePipe && strings.TrimSpace(r.cfg.pipeName) != "" {
		pl, err := listenNamedPipe(r.cfg.pipeName)
		if err != nil {
			_ = r.listener.Close()
			r.listener = nil
			r.logError("named pipe listen error (%s): %v", r.cfg.pipeName, err)
			return err
		}
		r.pipeListener = pl
		r.activePipeName = r.cfg.pipeName
		r.events.setPipeName(r.activePipeName)
	}

	r.createdAtMs = time.Now().UnixMilli()
	if !r.cfg.disableDiscovery && strings.TrimSpace(r.cfg.discoveryDir) != "" {
		path, err := writeDiscoveryRecord(r.cfg.discoveryDir, "capture", r.buildDiscoveryRecord())
		if err != nil {
			if r.pipeListener != nil {
				_ = r.pipeListener.Close()
				r.pipeListener = nil
			}
			if r.listener != nil {
				_ = r.listener.Close()
				r.listener = nil
			}
			r.logError("discovery record write error: %v", err)
			return err
		}
		r.mu.Lock()
		r.discoveryPath = path
		r.mu.Unlock()
	}
	return nil
}

func (r *captureRouter) shutdown() {
	r.stopOnce.Do(func() {
		r.mu.Lock()
		r.shuttingDown = true
		conns := make([]*clientConn, 0, len(r.clients)+len(r.pending))
		seen := make(map[*clientConn]struct{}, len(r.clients)+len(r.pending))
		for c := range r.clients {
			seen[c] = struct{}{}
			conns = append(conns, c)
			delete(r.clients, c)
		}
		for id, p := range r.pending {
			if _, ok := seen[p.client]; !ok {
				seen[p.client] = struct{}{}
				conns = append(conns, p.client)
			}
			delete(r.pending, id)
		}
		r.queue = nil
		r.activeRequestID = ""
		r.activeCommand = ""
		r.sessionBlockedUnknown = false
		r.unknownRequestID = ""
		r.unknownOperationID = ""
		r.unknownSinceMs = 0
		discPath := r.discoveryPath
		r.discoveryPath = ""
		r.mu.Unlock()

		r.events.closeAll()
		close(r.stopCh)
		if r.pipeListener != nil {
			_ = r.pipeListener.Close()
		}
		if r.listener != nil {
			_ = r.listener.Close()
		}
		for _, c := range conns {
			c.close()
		}
		removeDiscoveryRecord(discPath)
	})
}

func (r *captureRouter) run() error {
	if err := r.bind(); err != nil {
		return err
	}
	defer r.shutdown()

	r.writeStdout(fmt.Sprintf("READY:%d\n", r.activePort))
	r.logVerbose("listening tcp=%d pipe=%s", r.activePort, r.activePipeName)

	go r.timeoutLoop()
	go r.stdinLoop()
	if r.pipeListener != nil {
		go r.acceptPipeLoop()
	}

	for {
		conn, err := r.listener.Accept()
		if err != nil {
			select {
			case <-r.stopCh:
				return nil
			default:
				r.logError("accept error: %v", err)
				return nil
			}
		}
		go r.handleConn(conn)
	}
}

func (r *captureRouter) acceptPipeLoop() {
	for {
		conn, err := r.pipeListener.Accept()
		if err != nil {
			select {
			case <-r.stopCh:
				return
			default:
				if errors.Is(err, net.ErrClosed) {
					return
				}
				r.logError("named pipe accept error: %v", err)
				return
			}
		}
		go r.handlePipeConn(conn)
	}
}

func (r *captureRouter) registerClient(client *clientConn) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.shuttingDown {
		return false
	}
	r.clients[client] = struct{}{}
	return true
}

func (r *captureRouter) statusResult(client *clientConn) map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	busy := r.activeRequestID != "" || r.sessionBlockedUnknown
	if !busy {
		for _, id := range r.queue {
			if _, ok := r.pending[id]; ok {
				busy = true
				break
			}
		}
	}
	res := map[string]any{
		"pong":            true,
		"protocol":        2,
		"protocolVersion": 2,
		"bridge":          captureBridgeSignature,
		"mode":            "router",
		"port":            r.activePort,
		"instanceId":      r.cfg.instanceID,
		"nodePid":         os.Getpid(),
		"busy":            busy,
		"activeCommand":   r.activeCommand,
		"pendingCount":    len(r.pending),
		"authMode":        client.authMode,
		"capabilities":    r.capabilities(),
		"sessionBlocked":  r.sessionBlockedUnknown,
	}
	if r.activePipeName != "" {
		res["pipeName"] = r.activePipeName
	}
	if r.cfg.runtimeID != "" {
		res["runtimeId"] = r.cfg.runtimeID
	}
	if r.sessionBlockedUnknown {
		res["unknownRequestId"] = r.unknownRequestID
		if r.unknownOperationID != "" {
			res["unknownOperationId"] = r.unknownOperationID
		}
	}
	return res
}

func (r *captureRouter) handlePipeConn(rawConn net.Conn) {
	client := &clientConn{
		conn:         rawConn,
		authMode:     authModeNamedPipeSID,
		v2Authorized: true,
		isNamedPipe:  true,
	}
	if !r.registerClient(client) {
		client.close()
		return
	}
	defer func() {
		client.close()
		r.cleanupConn(client)
	}()

	helloFrame := map[string]any{
		"type":            "hello",
		"protocolVersion": 2,
		"authMode":        authModeNamedPipeSID,
		"bridge":          captureBridgeSignature,
		"instanceId":      r.cfg.instanceID,
		"pid":             os.Getpid(),
		"pipeName":        r.activePipeName,
		"tcpPort":         r.activePort,
		"designName":      "",
		"capabilities":    r.capabilities(),
	}
	if r.cfg.runtimeID != "" {
		helloFrame["runtimeId"] = r.cfg.runtimeID
	}
	if err := client.writeJSON(helloFrame); err != nil {
		return
	}

	authenticated := true
	reader := bufio.NewReaderSize(rawConn, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			if keepOpen := r.handleClientLine(client, "", &authenticated, trimmed); !keepOpen {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (r *captureRouter) handleConn(rawConn net.Conn) {
	mode := authModeHMACLegacyV1
	if r.hmacKeyFromFile {
		mode = authModeHMACKeyFile
	}
	client := &clientConn{
		conn:         rawConn,
		authMode:     mode,
		v2Authorized: false,
		isNamedPipe:  false,
	}
	if !r.registerClient(client) {
		client.close()
		return
	}
	defer func() {
		client.close()
		r.cleanupConn(client)
	}()

	challenge, err := generateChallenge()
	if err != nil {
		return
	}
	chFrame := map[string]any{
		"challenge":       challenge,
		"protocolVersion": 2,
	}
	if r.activePipeName != "" {
		chFrame["pipeName"] = r.activePipeName
	}
	if err := client.writeJSON(chFrame); err != nil {
		return
	}

	authenticated := false
	reader := bufio.NewReaderSize(rawConn, 64*1024)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			if keepOpen := r.handleClientLine(client, challenge, &authenticated, trimmed); !keepOpen {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func normalizeCaptureParams(raw json.RawMessage) json.RawMessage {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" || !strings.HasPrefix(trimmed, "{") {
		return json.RawMessage("{}")
	}
	return json.RawMessage(trimmed)
}

func (r *captureRouter) handleReconcile(client *clientConn, reqID string, rawParams json.RawMessage) bool {
	params := parseReconcileParams(rawParams)

	var (
		wasBlocked   bool
		prevReqID    string
		prevOpID     string
		dispatchLine string
		dropped      []*capturePending
	)

	r.mu.Lock()
	if r.shuttingDown {
		r.mu.Unlock()
		return false
	}
	if r.sessionBlockedUnknown {
		if params.OperationID != "" && r.unknownOperationID != "" && params.OperationID != r.unknownOperationID {
			expectedOp := r.unknownOperationID
			r.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "RECONCILE_MISMATCH",
				"message": fmt.Sprintf("Blocked operationId is %q, not %q", expectedOp, params.OperationID),
			})
			return true
		}
		if params.RequestID != "" && params.RequestID != r.unknownRequestID {
			expectedReq := r.unknownRequestID
			r.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "RECONCILE_MISMATCH",
				"message": fmt.Sprintf("Blocked requestId is %q, not %q", expectedReq, params.RequestID),
			})
			return true
		}
		wasBlocked = true
		prevReqID = r.unknownRequestID
		prevOpID = r.unknownOperationID
		r.sessionBlockedUnknown = false
		r.unknownRequestID = ""
		r.unknownOperationID = ""
		r.unknownSinceMs = 0

		if params.DropQueued {
			for _, qid := range r.queue {
				if p, ok := r.pending[qid]; ok && !p.active {
					dropped = append(dropped, p)
					delete(r.pending, qid)
				}
			}
			r.queue = nil
		} else {
			dispatchLine = r.popNextLocked()
		}
	}
	r.mu.Unlock()

	if wasBlocked {
		r.events.publish("bridge.session_reconciled", marshalEventPayload(map[string]any{
			"reason":       "explicit_reconcile",
			"requestId":    prevReqID,
			"operationId":  prevOpID,
			"clientReason": params.Reason,
		}))
	}

	for _, item := range dropped {
		_ = item.client.writeJSON(map[string]any{
			"id":          item.requestID,
			"error":       "SESSION_RECONCILED_DROPPED",
			"operationId": item.operationID,
			"message":     "Queued request dropped during explicit session reconciliation.",
		})
	}

	res := map[string]any{
		"reconciled":     wasBlocked,
		"wasBlocked":     wasBlocked,
		"sessionBlocked": false,
	}
	if wasBlocked {
		res["previousRequestId"] = prevReqID
		if prevOpID != "" {
			res["previousOperationId"] = prevOpID
		}
	}
	_ = client.writeJSON(map[string]any{
		"id":     reqID,
		"status": "OK",
		"result": res,
	})

	if dispatchLine != "" {
		r.writeStdout(dispatchLine)
	}
	return true
}

func (r *captureRouter) handleClientLine(client *clientConn, challenge string, authenticated *bool, line string) bool {
	var req incomingRequest
	if err := json.Unmarshal([]byte(line), &req); err != nil {
		_ = client.writeJSON(map[string]any{
			"id":      "parse-error",
			"error":   "PARSE_ERROR",
			"message": err.Error(),
		})
		return true
	}

	reqID := strings.TrimSpace(req.ID)
	command := strings.TrimSpace(req.Command)
	channel := strings.ToLower(strings.TrimSpace(req.Channel))
	if channel == "" {
		channel = channelBuiltin
	}

	if reqID == "" || (channel == channelBuiltin && command == "") {
		idOut := reqID
		if idOut == "" {
			idOut = "unknown"
		}
		_ = client.writeJSON(map[string]any{
			"id":      idOut,
			"error":   "INVALID_REQUEST",
			"message": "Missing id or command.",
		})
		return true
	}

	if !*authenticated {
		if !verifyHMACWithKey(r.hmacKey, challenge, req.HMAC) {
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "AUTH_FAILED",
				"message": "Challenge-response authentication failed.",
			})
			return false
		}
		*authenticated = true
		if r.hmacKeyFromFile {
			client.v2Authorized = true
		}
	}

	if channel != channelBuiltin && channel != channelPlugin {
		_ = client.writeJSON(map[string]any{
			"id":      reqID,
			"error":   "INVALID_CHANNEL",
			"message": fmt.Sprintf("Unsupported channel %q.", req.Channel),
		})
		return true
	}

	if channel == channelBuiltin {
		if strings.EqualFold(command, "ping") || strings.EqualFold(command, "status") {
			_ = client.writeJSON(map[string]any{
				"id":     reqID,
				"status": "OK",
				"result": r.statusResult(client),
			})
			return true
		}

		if strings.EqualFold(command, "subscribe") {
			topics := parseSubscribeTopics(req.Params)
			r.events.subscribe(client, topics)
			_ = client.writeJSON(map[string]any{
				"id":     reqID,
				"status": "OK",
				"result": map[string]any{
					"subscribed": true,
					"protocol":   2,
					"topics":     topics,
				},
			})
			r.logVerbose("event subscriber registered (%v)", topics)
			return true
		}

		if command == commandReconcile {
			return r.handleReconcile(client, reqID, req.Params)
		}
	}

	var (
		dropboxHandle string
		payloadStr    string
	)
	if channel == channelPlugin {
		handle, err := validatePluginRequest(req, client.v2Authorized || r.cfg.allowLegacyPluginChannel)
		if err != nil {
			code := "INVALID_PLUGIN_REQUEST"
			var pErr *pluginValidationError
			if errors.As(err, &pErr) {
				code = pErr.Code
			}
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   code,
				"message": err.Error(),
			})
			return true
		}
		dropboxHandle = handle
		command = "pluginDispatch"
	} else {
		payloadBytes, err := json.Marshal(struct {
			ID      string          `json:"id"`
			Command string          `json:"command"`
			Params  json.RawMessage `json:"params"`
		}{
			ID:      reqID,
			Command: command,
			Params:  normalizeCaptureParams(req.Params),
		})
		if err != nil {
			_ = client.writeJSON(map[string]any{
				"id":      reqID,
				"error":   "SERIALIZE_ERROR",
				"message": err.Error(),
			})
			return true
		}
		payloadStr = string(payloadBytes)
	}

	timeout := resolveTimeout(req.Timeout)
	operationID := strings.TrimSpace(req.OperationID)
	var dispatchLine string

	r.mu.Lock()
	if r.shuttingDown {
		r.mu.Unlock()
		return false
	}
	if _, dup := r.pending[reqID]; dup {
		r.mu.Unlock()
		_ = client.writeJSON(map[string]any{
			"id":      reqID,
			"error":   "DUPLICATE_REQUEST",
			"message": "Duplicate request id.",
		})
		return true
	}
	r.pending[reqID] = &capturePending{
		client:        client,
		requestID:     reqID,
		command:       command,
		channel:       channel,
		dropboxHandle: dropboxHandle,
		operationID:   operationID,
		payload:       payloadStr,
		deadline:      time.Now().Add(timeout),
		active:        false,
	}
	r.queue = append(r.queue, reqID)
	dispatchLine = r.popNextLocked()
	r.mu.Unlock()

	r.logVerbose("queued %s %s (channel=%s)", reqID, command, channel)
	if dispatchLine != "" {
		r.writeStdout(dispatchLine)
	}
	return true
}

func (r *captureRouter) popNextLocked() string {
	if r.shuttingDown || r.activeRequestID != "" || r.sessionBlockedUnknown {
		return ""
	}
	for len(r.queue) > 0 {
		nextID := r.queue[0]
		r.queue = r.queue[1:]
		p, ok := r.pending[nextID]
		if !ok {
			continue
		}
		if p.channel == channelPlugin {
			frame, err := formatCapturePluginFrame(nextID, p.dropboxHandle)
			if err != nil {
				delete(r.pending, nextID)
				continue
			}
			p.active = true
			r.activeRequestID = nextID
			r.activeCommand = "plugin:" + p.dropboxHandle
			r.logVerbose("forwarded plugin %s -> %s", nextID, p.dropboxHandle)
			return frame
		}
		p.active = true
		r.activeRequestID = nextID
		r.activeCommand = p.command
		r.logVerbose("forwarded %s %s", nextID, p.command)
		return fmt.Sprintf("REQUEST:%s:%s\n", nextID, p.payload)
	}
	r.activeCommand = ""
	return ""
}

func (r *captureRouter) cleanupConn(client *clientConn) {
	r.events.unsubscribeClient(client)
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.clients, client)
	for id, p := range r.pending {
		if p.client == client && !p.active {
			delete(r.pending, id)
		}
	}
}

func (r *captureRouter) stdinLoop() {
	defer r.shutdown()
	reader := bufio.NewReaderSize(r.stdin, 256*1024)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			r.handleStdinLine(trimmed)
		}
		if err != nil {
			r.logVerbose("stdin closed")
			return
		}
	}
}

func (r *captureRouter) handleStdinLine(line string) {
	if line == "SHUTDOWN" {
		r.shutdown()
		return
	}
	if topic, payload, ok := parseEventStdinLine(line); ok {
		r.events.publish(topic, payload)
		return
	}
	if !strings.HasPrefix(line, "RESPONSE:") {
		r.logVerbose("invalid backend line %s", line)
		return
	}
	parts := strings.SplitN(line, ":", 3)
	if len(parts) < 3 {
		r.logVerbose("invalid backend line %s", line)
		return
	}
	reqID := parts[1]
	responseJSON := parts[2]

	var (
		autoReconciled  bool
		reconciledReqID string
		reconciledOpID  string
		dispatchLine    string
	)

	r.mu.Lock()
	if r.sessionBlockedUnknown && reqID == r.unknownRequestID {
		autoReconciled = true
		reconciledReqID = r.unknownRequestID
		reconciledOpID = r.unknownOperationID
		r.sessionBlockedUnknown = false
		r.unknownRequestID = ""
		r.unknownOperationID = ""
		r.unknownSinceMs = 0
	}
	if r.activeRequestID == reqID {
		r.activeRequestID = ""
		r.activeCommand = ""
	}
	p, ok := r.pending[reqID]
	if ok {
		delete(r.pending, reqID)
	}
	dispatchLine = r.popNextLocked()
	r.mu.Unlock()

	if autoReconciled {
		var lateVal any = responseJSON
		if json.Valid([]byte(responseJSON)) {
			lateVal = json.RawMessage(responseJSON)
		}
		r.events.publish("bridge.session_reconciled", marshalEventPayload(map[string]any{
			"reason":       "late_response",
			"requestId":    reconciledReqID,
			"operationId":  reconciledOpID,
			"lateResponse": lateVal,
		}))
		r.logVerbose("auto-reconciled unknown capture session via late response %s", reconciledReqID)
	}

	if ok {
		_ = p.client.writeRawLine([]byte(responseJSON + "\n"))
	}
	r.logVerbose("response %s", reqID)
	if dispatchLine != "" {
		r.writeStdout(dispatchLine)
	}
}

func (r *captureRouter) timeoutLoop() {
	ticker := time.NewTicker(timeoutTickInterval)
	defer ticker.Stop()
	for {
		select {
		case <-r.stopCh:
			return
		case now := <-ticker.C:
			var (
				expiredNormal  []*capturePending
				expiredUnknown *capturePending
				blockedSinceMs int64
				dispatchLine   string
				shouldPop      bool
			)
			r.mu.Lock()
			for id, p := range r.pending {
				if now.After(p.deadline) {
					delete(r.pending, id)
					if r.activeRequestID == id {
						r.activeRequestID = ""
						r.activeCommand = ""
						if p.isTrackedOperation() {
							r.sessionBlockedUnknown = true
							r.unknownRequestID = p.requestID
							r.unknownOperationID = p.operationID
							r.unknownSinceMs = now.UnixMilli()
							blockedSinceMs = r.unknownSinceMs
							expiredUnknown = p
						} else {
							expiredNormal = append(expiredNormal, p)
							shouldPop = true
						}
					} else {
						expiredNormal = append(expiredNormal, p)
					}
				}
			}
			if shouldPop && !r.sessionBlockedUnknown {
				dispatchLine = r.popNextLocked()
			}
			r.mu.Unlock()

			if expiredUnknown != nil {
				r.events.publish("bridge.session_blocked", marshalEventPayload(map[string]any{
					"reason":      "timeout_unknown",
					"requestId":   expiredUnknown.requestID,
					"operationId": expiredUnknown.operationID,
					"channel":     expiredUnknown.channel,
					"sinceMs":     blockedSinceMs,
				}))
				resp := map[string]any{
					"id":             expiredUnknown.requestID,
					"error":          "TIMEOUT_UNKNOWN",
					"message":        "Active capture request timed out while execution state is unknown; session blocked until reconciled.",
					"sessionBlocked": true,
				}
				if expiredUnknown.operationID != "" {
					resp["operationId"] = expiredUnknown.operationID
				}
				_ = expiredUnknown.client.writeJSON(resp)
				r.logVerbose("timeout unknown %s (session blocked)", expiredUnknown.requestID)
			}

			for _, p := range expiredNormal {
				resp := map[string]any{
					"id":      p.requestID,
					"error":   "CAPTURE_BRIDGE_TIMEOUT",
					"message": "Capture bridge request timed out.",
				}
				if p.operationID != "" {
					resp["operationId"] = p.operationID
				}
				_ = p.client.writeJSON(resp)
				r.logVerbose("timeout %s", p.requestID)
			}
			if dispatchLine != "" {
				r.writeStdout(dispatchLine)
			}
		}
	}
}

func main() {
	cfg, err := parseFlags(os.Args[1:])
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[boomflow-bridge] %v\n", err)
		os.Exit(2)
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	if cfg.mode == "allegro" {
		srv := newAllegroServer(cfg, os.Stdin, os.Stdout, os.Stderr)
		go func() {
			<-sigCh
			srv.shutdown()
		}()
		if err := srv.run(); err != nil {
			os.Exit(1)
		}
		return
	}

	router := newCaptureRouter(cfg, os.Stdin, os.Stdout, os.Stderr)
	go func() {
		<-sigCh
		router.shutdown()
	}()
	if err := router.run(); err != nil {
		os.Exit(1)
	}
}
