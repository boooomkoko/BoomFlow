package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
)

const (
	maxFrameBytes = 4 * 1024 * 1024 // 4 MiB hard bound per JSON-RPC frame
	maxHeaderLine = 16 * 1024       // 16 KiB bound per LSP-style header line
)

var (
	errFrameTooLarge   = errors.New("frame exceeds maximum allowed size (4 MiB)")
	errInvalidFraming  = errors.New("invalid Content-Length framing header")
)

type frameMode int

const (
	frameModeUnknown frameMode = iota
	frameModeNDJSON
	frameModeContentLength
)

func (m frameMode) String() string {
	switch m {
	case frameModeNDJSON:
		return "ndjson"
	case frameModeContentLength:
		return "content-length"
	default:
		return "unknown"
	}
}

// optionalRawMessage distinguishes an omitted JSON field from an explicit null/value.
type optionalRawMessage struct {
	present bool
	raw     json.RawMessage
}

func (o *optionalRawMessage) UnmarshalJSON(b []byte) error {
	o.present = true
	o.raw = append(o.raw[:0], b...)
	return nil
}

func (o optionalRawMessage) key() string {
	if !o.present {
		return ""
	}
	return string(bytes.TrimSpace(o.raw))
}

func (o optionalRawMessage) isNull() bool {
	if !o.present {
		return true
	}
	return bytes.Equal(bytes.TrimSpace(o.raw), []byte("null"))
}

// rpcEnvelope parses only the top-level JSON-RPC 2.0 routing metadata.
type rpcEnvelope struct {
	JSONRPC string             `json:"jsonrpc"`
	ID      optionalRawMessage `json:"id"`
	Method  string             `json:"method"`
}

func (e rpcEnvelope) isNotification() bool {
	return !e.ID.present
}

func (e rpcEnvelope) isResponse() bool {
	return e.ID.present && strings.TrimSpace(e.Method) == ""
}

type rpcErrorBody struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type rpcErrorResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Error   rpcErrorBody    `json:"error"`
}

func buildJSONRPCError(id optionalRawMessage, code int, message string, data any) []byte {
	rawID := json.RawMessage("null")
	if id.present && len(bytes.TrimSpace(id.raw)) > 0 {
		rawID = bytes.TrimSpace(id.raw)
	}
	resp := rpcErrorResponse{
		JSONRPC: "2.0",
		ID:      rawID,
		Error: rpcErrorBody{
			Code:    code,
			Message: message,
			Data:    data,
		},
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		return []byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"internal marshal failure"}}`)
	}
	return encoded
}

func makeClientHelloNotification(clientName string, pid int, version string) []byte {
	payload := map[string]any{
		"jsonrpc": "2.0",
		"method":  "boomflow/clientHello",
		"params": map[string]any{
			"client":       clientName,
			"pid":          pid,
			"proxyVersion": version,
		},
	}
	b, _ := json.Marshal(payload)
	return b
}

// readBoundedLine reads a single line (up to '\n' or EOF) without exceeding maxBytes.
// If the line exceeds maxBytes, the remaining bytes up to '\n' are drained and errFrameTooLarge is returned.
func readBoundedLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var line []byte
	overflow := false

	for {
		chunk, err := r.ReadSlice('\n')
		if !overflow {
			if len(line)+len(chunk) > maxBytes {
				overflow = true
				line = nil
			} else {
				line = append(line, chunk...)
			}
		}

		if err == nil {
			if overflow {
				return nil, errFrameTooLarge
			}
			return line, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			if overflow {
				return nil, errFrameTooLarge
			}
			if len(line) > 0 {
				return line, nil
			}
			return nil, io.EOF
		}
		return nil, err
	}
}

func looksLikeHeaderLine(trimmed string) bool {
	lower := strings.ToLower(trimmed)
	return strings.HasPrefix(lower, "content-length:") ||
		strings.HasPrefix(lower, "content-type:")
}

// readStdioMessage reads one MCP JSON-RPC message from stdin, auto-detecting NDJSON vs
// LSP-style Content-Length framing on the first non-empty line and bounding payload size.
func readStdioMessage(r *bufio.Reader, mode *frameMode, maxBytes int) ([]byte, error) {
	for {
		rawLine, err := readBoundedLine(r, maxBytes)
		if err != nil {
			return nil, err
		}
		trimmed := strings.TrimSpace(string(rawLine))
		if trimmed == "" {
			continue
		}

		if *mode == frameModeUnknown {
			if looksLikeHeaderLine(trimmed) {
				*mode = frameModeContentLength
			} else {
				*mode = frameModeNDJSON
			}
		}

		if *mode == frameModeNDJSON {
			return []byte(trimmed), nil
		}

		// Content-Length framing mode: parse headers starting with this line until blank line.
		contentLength := -1
		curLine := trimmed
		for {
			colonIdx := strings.IndexByte(curLine, ':')
			if colonIdx <= 0 {
				return nil, fmt.Errorf("%w: malformed header %q", errInvalidFraming, curLine)
			}
			key := strings.ToLower(strings.TrimSpace(curLine[:colonIdx]))
			val := strings.TrimSpace(curLine[colonIdx+1:])
			if key == "content-length" {
				n, parseErr := strconv.Atoi(val)
				if parseErr != nil || n < 0 {
					return nil, fmt.Errorf("%w: invalid Content-Length value %q", errInvalidFraming, val)
				}
				contentLength = n
			}

			nextRaw, nextErr := readBoundedLine(r, maxHeaderLine)
			if nextErr != nil {
				if errors.Is(nextErr, io.EOF) {
					return nil, io.ErrUnexpectedEOF
				}
				return nil, nextErr
			}
			curLine = strings.TrimSpace(string(nextRaw))
			if curLine == "" {
				break
			}
		}

		if contentLength < 0 {
			return nil, fmt.Errorf("%w: missing Content-Length header", errInvalidFraming)
		}
		if contentLength > maxBytes {
			// Drain bounded or report error immediately before allocating oversized buffer.
			_, _ = io.CopyN(io.Discard, r, int64(contentLength))
			return nil, errFrameTooLarge
		}

		payload := make([]byte, contentLength)
		if _, err := io.ReadFull(r, payload); err != nil {
			return nil, err
		}
		return bytes.TrimSpace(payload), nil
	}
}

func compactSingleLineJSON(payload []byte) []byte {
	trimmed := bytes.TrimSpace(payload)
	if !bytes.ContainsAny(trimmed, "\r\n") {
		return trimmed
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, trimmed); err == nil {
		return buf.Bytes()
	}
	// Fallback: strip raw newlines if not valid JSON so NDJSON stream stays framed.
	replaced := bytes.ReplaceAll(trimmed, []byte("\r"), nil)
	return bytes.ReplaceAll(replaced, []byte("\n"), []byte(" "))
}

type stdioWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func newStdioWriter(w io.Writer) *stdioWriter {
	return &stdioWriter{w: w}
}

func (sw *stdioWriter) writeMessage(mode frameMode, payload []byte) error {
	clean := compactSingleLineJSON(payload)
	if len(clean) == 0 {
		return nil
	}

	var frame []byte
	if mode == frameModeContentLength {
		header := fmt.Sprintf("Content-Length: %d\r\n\r\n", len(clean))
		frame = make([]byte, 0, len(header)+len(clean))
		frame = append(frame, header...)
		frame = append(frame, clean...)
	} else {
		frame = make([]byte, 0, len(clean)+1)
		frame = append(frame, clean...)
		frame = append(frame, '\n')
	}

	sw.mu.Lock()
	defer sw.mu.Unlock()
	_, err := sw.w.Write(frame)
	return err
}
