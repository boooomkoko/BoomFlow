package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	errCodeGatewayUnavailable = -32001
	errCodeGatewayTimeout     = -32002
	errCodeServerError        = -32000
	errCodeInvalidRequest     = -32600
	errCodeParseError         = -32700

	gatewayUnavailableMessage = "BoomFlow Desktop is not running or Local MCP Gateway is disabled. Start BoomFlow and enable MCP Gateway in Settings."
)

var errGatewayUnavailable = errors.New("boomflow local MCP gateway unavailable")

// validateLoopbackHTTPURL enforces strict loopback-only HTTP(S) targets
// (127.0.0.1 / [::1] / localhost / 127.0.0.0/8) for Streamable HTTP mode.
func validateLoopbackHTTPURL(raw string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("empty HTTP URL")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid HTTP URL %q: %w", trimmed, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("unsupported URL scheme %q (must be http or https)", parsed.Scheme)
	}
	if parsed.User != nil {
		return nil, errors.New("URL userinfo is not allowed; pass credentials via --token or BOOMFLOW_MCP_TOKEN")
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host == "" {
		return nil, errors.New("missing host in HTTP URL")
	}
	if host == "localhost" {
		return parsed, nil
	}
	ip := net.ParseIP(host)
	if ip != nil && ip.IsLoopback() {
		return parsed, nil
	}
	return nil, fmt.Errorf("non-loopback HTTP host %q is rejected (only 127.0.0.1, [::1], or localhost allowed)", host)
}

type pendingRequest struct {
	id         optionalRawMessage
	gen        uint64
	sending    bool
	connClosed bool
	timer      *time.Timer
}

type pipeTransport struct {
	pipeName   string
	clientName string
	timeout    time.Duration
	writer     *stdioWriter
	logger     *log.Logger
	getMode    func() frameMode

	mu        sync.Mutex
	conn      net.Conn
	connGen   uint64
	closed    bool
	pending   map[string]*pendingRequest
	pendingWG sync.WaitGroup
	readWG    sync.WaitGroup
}

func newPipeTransport(
	pipeName string,
	clientName string,
	timeout time.Duration,
	writer *stdioWriter,
	logger *log.Logger,
	getMode func() frameMode,
) *pipeTransport {
	return &pipeTransport{
		pipeName:   pipeName,
		clientName: clientName,
		timeout:    timeout,
		writer:     writer,
		logger:     logger,
		getMode:    getMode,
		pending:    make(map[string]*pendingRequest),
	}
}

func (t *pipeTransport) ensureConnected() (net.Conn, uint64, error) {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return nil, 0, net.ErrClosed
	}
	if t.conn != nil {
		c, gen := t.conn, t.connGen
		t.mu.Unlock()
		return c, gen, nil
	}
	t.mu.Unlock()

	dialTimeout := t.timeout
	if dialTimeout > 3*time.Second {
		dialTimeout = 3 * time.Second
	}
	conn, err := dialNamedPipe(t.pipeName, dialTimeout)
	if err != nil {
		return nil, 0, err
	}

	hello := append(makeClientHelloNotification(t.clientName, os.Getpid(), proxyVersion), '\n')
	_ = conn.SetWriteDeadline(time.Now().Add(dialTimeout))
	if _, err := conn.Write(hello); err != nil {
		_ = conn.Close()
		return nil, 0, fmt.Errorf("%w: send clientHello: %v", errGatewayUnavailable, err)
	}
	_ = conn.SetWriteDeadline(time.Time{})

	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		_ = conn.Close()
		return nil, 0, net.ErrClosed
	}
	if t.conn != nil {
		// Another caller connected first (defensive).
		existing, gen := t.conn, t.connGen
		t.mu.Unlock()
		_ = conn.Close()
		return existing, gen, nil
	}
	t.conn = conn
	t.connGen++
	gen := t.connGen
	t.readWG.Add(1)
	t.mu.Unlock()

	t.logger.Printf("connected to gateway named pipe %s (client=%s)", t.pipeName, t.clientName)
	go t.readLoop(conn, gen)
	return conn, gen, nil
}

func (t *pipeTransport) dropConnection(conn net.Conn, gen uint64) {
	t.mu.Lock()
	if t.connGen == gen && t.conn == conn {
		t.conn = nil
	}
	t.mu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
}

func (t *pipeTransport) readLoop(conn net.Conn, gen uint64) {
	defer t.readWG.Done()
	reader := bufio.NewReaderSize(conn, 64*1024)

	for {
		line, err := readBoundedLine(reader, maxFrameBytes)
		if err != nil {
			if errors.Is(err, errFrameTooLarge) {
				t.logger.Printf("dropping oversized frame from gateway (> %d bytes)", maxFrameBytes)
				continue
			}
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				t.logger.Printf("gateway pipe read error: %v", err)
			}
			break
		}

		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}

		var env rpcEnvelope
		if jErr := json.Unmarshal(trimmed, &env); jErr != nil {
			t.logger.Printf("ignoring malformed JSON from gateway: %v", jErr)
			continue
		}

		if env.isResponse() {
			key := env.ID.key()
			t.mu.Lock()
			req, ok := t.pending[key]
			if ok {
				delete(t.pending, key)
				if req.timer != nil {
					req.timer.Stop()
				}
				t.pendingWG.Done()
			}
			t.mu.Unlock()

			if !ok {
				// Response arrived after timeout already answered the client; drop duplicate.
				t.logger.Printf("dropping late gateway response for id=%s", key)
				continue
			}
		}

		if wErr := t.writer.writeMessage(t.getMode(), trimmed); wErr != nil {
			t.logger.Printf("failed writing gateway message to stdout: %v", wErr)
		}
	}

	// Connection ended: clear active conn and fail any in-flight requests owned by this generation.
	var orphaned []optionalRawMessage
	t.mu.Lock()
	if t.connGen == gen && t.conn == conn {
		t.conn = nil
	}
	for k, req := range t.pending {
		if req.gen != gen {
			continue
		}
		if req.sending {
			req.connClosed = true
			continue
		}
		delete(t.pending, k)
		if req.timer != nil {
			req.timer.Stop()
		}
		t.pendingWG.Done()
		orphaned = append(orphaned, req.id)
	}
	t.mu.Unlock()

	_ = conn.Close()

	for _, id := range orphaned {
		errFrame := buildJSONRPCError(id, errCodeGatewayUnavailable, gatewayUnavailableMessage, map[string]any{
			"reason": "gateway_disconnected",
		})
		_ = t.writer.writeMessage(t.getMode(), errFrame)
	}
}

func (t *pipeTransport) handleTimeout(key string, id optionalRawMessage) {
	t.mu.Lock()
	req, ok := t.pending[key]
	if !ok {
		t.mu.Unlock()
		return
	}
	delete(t.pending, key)
	t.pendingWG.Done()
	_ = req
	t.mu.Unlock()

	t.logger.Printf("request id=%s timed out after %s", key, t.timeout)
	errFrame := buildJSONRPCError(id, errCodeGatewayTimeout, fmt.Sprintf("BoomFlow Local MCP Gateway request timed out after %dms.", t.timeout.Milliseconds()), nil)
	_ = t.writer.writeMessage(t.getMode(), errFrame)
}

func (t *pipeTransport) send(raw []byte, env rpcEnvelope) error {
	line := append(compactSingleLineJSON(raw), '\n')

	conn, gen, err := t.ensureConnected()
	if err != nil {
		return err
	}

	isNotif := env.isNotification()
	key := env.ID.key()
	if !isNotif {
		t.mu.Lock()
		if old, exists := t.pending[key]; exists {
			if old.timer != nil {
				old.timer.Stop()
			}
			t.pending[key] = &pendingRequest{
				id:      env.ID,
				gen:     gen,
				sending: true,
			}
		} else {
			t.pendingWG.Add(1)
			t.pending[key] = &pendingRequest{
				id:      env.ID,
				gen:     gen,
				sending: true,
			}
		}
		t.mu.Unlock()
	}

	writeToPipe := func(c net.Conn) error {
		_ = c.SetWriteDeadline(time.Now().Add(t.timeout))
		_, wErr := c.Write(line)
		_ = c.SetWriteDeadline(time.Time{})
		return wErr
	}

	wErr := writeToPipe(conn)
	if wErr != nil {
		// Pipe may have closed while idle (e.g. BoomFlow restarted); attempt one transparent reconnect.
		t.logger.Printf("gateway pipe write failed (%v); attempting reconnect", wErr)
		t.dropConnection(conn, gen)

		newConn, newGen, dialErr := t.ensureConnected()
		if dialErr != nil {
			if !isNotif {
				t.cancelPending(key)
			}
			return dialErr
		}
		if !isNotif {
			t.mu.Lock()
			if req, ok := t.pending[key]; ok {
				req.gen = newGen
				req.connClosed = false
			}
			t.mu.Unlock()
		}
		if retryErr := writeToPipe(newConn); retryErr != nil {
			t.dropConnection(newConn, newGen)
			if !isNotif {
				t.cancelPending(key)
			}
			return fmt.Errorf("%w: %v", errGatewayUnavailable, retryErr)
		}
		gen = newGen
	}

	if !isNotif {
		t.mu.Lock()
		req, ok := t.pending[key]
		if ok {
			if req.connClosed {
				delete(t.pending, key)
				t.pendingWG.Done()
				t.mu.Unlock()
				return fmt.Errorf("%w: connection closed during send", errGatewayUnavailable)
			}
			req.sending = false
			req.timer = time.AfterFunc(t.timeout, func() {
				t.handleTimeout(key, env.ID)
			})
		}
		t.mu.Unlock()
	}
	return nil
}

func (t *pipeTransport) cancelPending(key string) {
	t.mu.Lock()
	if req, ok := t.pending[key]; ok {
		delete(t.pending, key)
		if req.timer != nil {
			req.timer.Stop()
		}
		t.pendingWG.Done()
	}
	t.mu.Unlock()
}

func (t *pipeTransport) waitPending() {
	t.pendingWG.Wait()
}

func (t *pipeTransport) close() {
	t.mu.Lock()
	t.closed = true
	conn := t.conn
	t.conn = nil
	for k, req := range t.pending {
		delete(t.pending, k)
		if req.timer != nil {
			req.timer.Stop()
		}
		t.pendingWG.Done()
	}
	t.mu.Unlock()

	if conn != nil {
		_ = conn.Close()
	}
	t.readWG.Wait()
}

type httpTransport struct {
	endpoint   string
	token      string
	clientName string
	client     *http.Client
	writer     *stdioWriter
	logger     *log.Logger
	getMode    func() frameMode

	mu        sync.Mutex
	sessionID string
}

func newHTTPTransport(
	endpoint string,
	token string,
	clientName string,
	timeout time.Duration,
	writer *stdioWriter,
	logger *log.Logger,
	getMode func() frameMode,
) (*httpTransport, error) {
	parsed, err := validateLoopbackHTTPURL(endpoint)
	if err != nil {
		return nil, err
	}

	httpClient := &http.Client{
		Timeout: timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("too many redirects")
			}
			if _, vErr := validateLoopbackHTTPURL(req.URL.String()); vErr != nil {
				return fmt.Errorf("redirect blocked: %w", vErr)
			}
			return nil
		},
	}

	return &httpTransport{
		endpoint:   parsed.String(),
		token:      token,
		clientName: clientName,
		client:     httpClient,
		writer:     writer,
		logger:     logger,
		getMode:    getMode,
	}, nil
}

func (h *httpTransport) send(ctx context.Context, raw []byte, env rpcEnvelope) error {
	payload := compactSingleLineJSON(raw)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("X-BoomFlow-Client", h.clientName)
	if h.token != "" {
		req.Header.Set("Authorization", "Bearer "+h.token)
	}

	h.mu.Lock()
	sid := h.sessionID
	h.mu.Unlock()
	if sid != "" {
		req.Header.Set("Mcp-Session-Id", sid)
	}

	resp, err := h.client.Do(req)
	if err != nil {
		return fmt.Errorf("%w: %v", errGatewayUnavailable, err)
	}
	defer resp.Body.Close()

	if newSID := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id")); newSID != "" {
		h.mu.Lock()
		h.sessionID = newSID
		h.mu.Unlock()
	}

	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil
	}

	bodyBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxFrameBytes+1))
	if readErr != nil {
		return fmt.Errorf("failed to read HTTP MCP response: %w", readErr)
	}
	if len(bodyBytes) > maxFrameBytes {
		return errFrameTooLarge
	}

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		if env.isNotification() {
			h.logger.Printf("HTTP MCP gateway rejected notification with HTTP %d", resp.StatusCode)
			return nil
		}
		errFrame := buildJSONRPCError(
			env.ID,
			errCodeGatewayUnavailable,
			fmt.Sprintf("BoomFlow Local MCP Gateway rejected authentication (HTTP %d). Check your MCP token in Settings.", resp.StatusCode),
			map[string]any{"httpStatus": resp.StatusCode},
		)
		return h.writer.writeMessage(h.getMode(), errFrame)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if env.isNotification() {
			h.logger.Printf("HTTP MCP gateway returned HTTP %d for notification", resp.StatusCode)
			return nil
		}
		trimmed := bytes.TrimSpace(bodyBytes)
		var probe map[string]any
		if len(trimmed) > 0 && json.Unmarshal(trimmed, &probe) == nil {
			if _, hasErr := probe["error"]; hasErr {
				return h.writer.writeMessage(h.getMode(), trimmed)
			}
		}
		detail := strings.TrimSpace(string(trimmed))
		if len(detail) > 512 {
			detail = detail[:512]
		}
		errFrame := buildJSONRPCError(
			env.ID,
			errCodeServerError,
			fmt.Sprintf("BoomFlow Local MCP Gateway HTTP error %d", resp.StatusCode),
			detail,
		)
		return h.writer.writeMessage(h.getMode(), errFrame)
	}

	mediaType, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if strings.EqualFold(mediaType, "text/event-stream") {
		return h.forwardSSEBody(bodyBytes)
	}

	trimmed := bytes.TrimSpace(bodyBytes)
	if len(trimmed) == 0 {
		return nil
	}
	return h.writer.writeMessage(h.getMode(), trimmed)
}

func (h *httpTransport) forwardSSEBody(body []byte) error {
	scanner := bufio.NewScanner(bytes.NewReader(body))
	scanner.Buffer(make([]byte, 0, 64*1024), maxFrameBytes+1024)

	var dataLines []string
	flushEvent := func() error {
		if len(dataLines) == 0 {
			return nil
		}
		payload := strings.TrimSpace(strings.Join(dataLines, "\n"))
		dataLines = dataLines[:0]
		if payload == "" || payload == "[DONE]" {
			return nil
		}
		return h.writer.writeMessage(h.getMode(), []byte(payload))
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if err := flushEvent(); err != nil {
				return err
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "data:") {
			val := strings.TrimPrefix(line, "data:")
			val = strings.TrimPrefix(val, " ")
			dataLines = append(dataLines, val)
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return flushEvent()
}

type proxyEngine struct {
	cfg    proxyConfig
	writer *stdioWriter
	logger *log.Logger
	mode   atomic.Int32

	pipe *pipeTransport
	http *httpTransport
}

func newProxyEngine(cfg proxyConfig, stdout io.Writer, stderr io.Writer) (*proxyEngine, error) {
	logger := log.New(stderr, "[boomflow-mcp-proxy] ", log.LstdFlags)
	writer := newStdioWriter(stdout)

	e := &proxyEngine{
		cfg:    cfg,
		writer: writer,
		logger: logger,
	}
	getMode := func() frameMode {
		m := frameMode(e.mode.Load())
		if m == frameModeUnknown {
			return frameModeNDJSON
		}
		return m
	}

	if cfg.httpURL != "" {
		ht, err := newHTTPTransport(cfg.httpURL, cfg.token, cfg.clientName, cfg.timeout, writer, logger, getMode)
		if err != nil {
			return nil, err
		}
		e.http = ht
	}

	// Use Named Pipe whenever HTTP-only mode was not exclusively selected.
	// - Default (no --http): Named Pipe primary.
	// - --http without explicit --pipe: HTTP primary.
	// - Both --pipe and --http: Named Pipe primary with HTTP fallback when pipe is unavailable.
	usePipe := cfg.httpURL == "" || cfg.pipeExplicit
	if usePipe {
		if cfg.pipeName == "" {
			return nil, errors.New("named pipe path is empty")
		}
		if err := validateLocalPipeName(cfg.pipeName); err != nil {
			return nil, err
		}
		e.pipe = newPipeTransport(cfg.pipeName, cfg.clientName, cfg.timeout, writer, logger, getMode)
	}

	return e, nil
}

func (e *proxyEngine) currentMode() frameMode {
	m := frameMode(e.mode.Load())
	if m == frameModeUnknown {
		return frameModeNDJSON
	}
	return m
}

func (e *proxyEngine) run(ctx context.Context, stdin io.Reader) error {
	defer func() {
		if e.pipe != nil {
			e.pipe.close()
		}
	}()

	reader := bufio.NewReaderSize(stdin, 64*1024)
	detected := frameModeUnknown

	for {
		if ctx.Err() != nil {
			return nil
		}

		msg, err := readStdioMessage(reader, &detected, maxFrameBytes)
		if detected != frameModeUnknown {
			e.mode.Store(int32(detected))
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if e.pipe != nil {
					e.pipe.waitPending()
				}
				return nil
			}
			if errors.Is(err, errFrameTooLarge) {
				e.logger.Printf("rejected oversized stdin frame: %v", err)
				errFrame := buildJSONRPCError(optionalRawMessage{}, errCodeInvalidRequest, err.Error(), nil)
				_ = e.writer.writeMessage(e.currentMode(), errFrame)
				continue
			}
			if errors.Is(err, errInvalidFraming) {
				e.logger.Printf("framing error on stdin: %v", err)
				errFrame := buildJSONRPCError(optionalRawMessage{}, errCodeParseError, err.Error(), nil)
				_ = e.writer.writeMessage(e.currentMode(), errFrame)
				return err
			}
			return err
		}

		if len(msg) == 0 {
			continue
		}

		var env rpcEnvelope
		if err := json.Unmarshal(msg, &env); err != nil {
			e.logger.Printf("malformed JSON-RPC on stdin: %v", err)
			errFrame := buildJSONRPCError(optionalRawMessage{}, errCodeParseError, fmt.Sprintf("Parse error: %v", err), nil)
			_ = e.writer.writeMessage(e.currentMode(), errFrame)
			continue
		}

		e.dispatch(ctx, msg, env)
	}
}

func (e *proxyEngine) dispatch(ctx context.Context, raw []byte, env rpcEnvelope) {
	if e.pipe != nil {
		err := e.pipe.send(raw, env)
		if err == nil {
			return
		}
		if errors.Is(err, errGatewayUnavailable) && e.http != nil {
			e.logger.Printf("named pipe unavailable (%v); falling back to loopback HTTP %s", err, e.http.endpoint)
			if httpErr := e.http.send(ctx, raw, env); httpErr == nil {
				return
			} else {
				err = httpErr
			}
		}
		e.handleSendError(env, err)
		return
	}

	if e.http != nil {
		if err := e.http.send(ctx, raw, env); err != nil {
			e.handleSendError(env, err)
		}
	}
}

func (e *proxyEngine) handleSendError(env rpcEnvelope, err error) {
	if env.isNotification() {
		e.logger.Printf("dropping notification %q while gateway unavailable: %v", env.Method, err)
		return
	}

	code := errCodeServerError
	msg := err.Error()
	if errors.Is(err, errGatewayUnavailable) {
		code = errCodeGatewayUnavailable
		msg = gatewayUnavailableMessage
	}
	e.logger.Printf("returning JSON-RPC error %d for method=%q id=%s: %v", code, env.Method, env.ID.key(), err)
	errFrame := buildJSONRPCError(env.ID, code, msg, nil)
	_ = e.writer.writeMessage(e.currentMode(), errFrame)
}
