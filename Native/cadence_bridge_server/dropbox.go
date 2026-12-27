package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	channelBuiltin   = "builtin"
	channelPlugin    = "plugin"
	commandReconcile = "__reconcile__"

	authModeNamedPipeSID = "named-pipe-sid"
	authModeHMACKeyFile  = "hmac-keyfile-v2"
	authModeHMACLegacyV1 = "hmac-legacy-v1"
)

var (
	dropboxHandlePattern = regexp.MustCompile(`^req_[0-9a-f]{32}$`)
	safeRequestIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)

	defaultPipeCapabilities = []string{
		"named-pipe-v2",
		"dropbox-v1",
		"plugin-channel-v1",
		"full-duplex-mux",
	}
)

type pluginValidationError struct {
	Code    string
	Message string
}

func (e *pluginValidationError) Error() string {
	return e.Message
}

// validateDropboxHandle strictly validates a request drop-box handle against
// ^req_[0-9a-f]{32}$, rejecting whitespace, uppercase, traversal, quotes, or code.
func validateDropboxHandle(handle string) error {
	if len(handle) != 36 || !dropboxHandlePattern.MatchString(handle) {
		return &pluginValidationError{
			Code:    "INVALID_DROPBOX_HANDLE",
			Message: "Dropbox handle must strictly match ^req_[0-9a-f]{32}$",
		}
	}
	return nil
}

func containsForbiddenRawExpr(cmd string) bool {
	lower := strings.ToLower(cmd)
	for _, token := range []string{
		"progn", "load", "eval", "system", "axlshell", "ipcbeginprocess",
		"(", ")", ";", "\"", "'", "`", "\n", "\r", ":", "/", "\\",
	} {
		if strings.Contains(lower, token) {
			return true
		}
	}
	return false
}

// validatePluginRequest enforces channel == "plugin" security boundaries:
//   - Requires v2 authentication (Named Pipe SID or explicit HMAC keyfile)
//   - Rejects any raw SKILL/Tcl expression (progn, load, parens, etc.) or non-dispatch command
//   - Enforces strict dropboxHandle format (^req_[0-9a-f]{32}$)
//   - Enforces safe ASCII requestId (no frame delimiters or control chars)
func validatePluginRequest(req incomingRequest, v2Authorized bool) (string, error) {
	if !v2Authorized {
		return "", &pluginValidationError{
			Code:    "PLUGIN_CHANNEL_FORBIDDEN",
			Message: "Plugin channel requires Named Pipe v2 or explicit --hmac-key-file authentication",
		}
	}

	reqID := strings.TrimSpace(req.ID)
	if !safeRequestIDPattern.MatchString(reqID) {
		return "", &pluginValidationError{
			Code:    "INVALID_REQUEST",
			Message: "Plugin request id must be 1-128 safe ASCII characters ([A-Za-z0-9._-])",
		}
	}

	rawCmd := strings.TrimSpace(req.Command)
	if rawCmd != "" {
		if containsForbiddenRawExpr(rawCmd) {
			return "", &pluginValidationError{
				Code:    "INVALID_PLUGIN_REQUEST",
				Message: "Raw expressions (such as progn/load) are forbidden on plugin channel",
			}
		}
		if !strings.EqualFold(rawCmd, "pluginDispatch") && !strings.EqualFold(rawCmd, "plugin_dispatch") {
			return "", &pluginValidationError{
				Code:    "INVALID_PLUGIN_REQUEST",
				Message: fmt.Sprintf("Unsupported command %q on plugin channel; use dropboxHandle only", rawCmd),
			}
		}
	}

	if err := validateDropboxHandle(req.DropboxHandle); err != nil {
		return "", err
	}

	return req.DropboxHandle, nil
}

// formatAllegroPluginFrame formats the dedicated stdio frame sent to Allegro SKILL:
// PLUGIN:<reqId>:<dropboxHandle>\n
func formatAllegroPluginFrame(reqID, dropboxHandle string) (string, error) {
	if !safeRequestIDPattern.MatchString(reqID) {
		return "", errors.New("unsafe request id for plugin frame")
	}
	if err := validateDropboxHandle(dropboxHandle); err != nil {
		return "", err
	}
	return fmt.Sprintf("PLUGIN:%s:%s\n", reqID, dropboxHandle), nil
}

// formatCapturePluginFrame formats the dedicated structured frame sent to OrCAD Capture Tcl:
// PLUGIN:<reqId>:{"id":"<reqId>","channel":"plugin","command":"pluginDispatch","params":{"handle":"<dropboxHandle>"}}\n
func formatCapturePluginFrame(reqID, dropboxHandle string) (string, error) {
	if !safeRequestIDPattern.MatchString(reqID) {
		return "", errors.New("unsafe request id for plugin frame")
	}
	if err := validateDropboxHandle(dropboxHandle); err != nil {
		return "", err
	}
	payloadBytes, err := json.Marshal(struct {
		ID      string `json:"id"`
		Channel string `json:"channel"`
		Command string `json:"command"`
		Params  struct {
			Handle string `json:"handle"`
		} `json:"params"`
	}{
		ID:      reqID,
		Channel: channelPlugin,
		Command: "pluginDispatch",
		Params: struct {
			Handle string `json:"handle"`
		}{
			Handle: dropboxHandle,
		},
	})
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("PLUGIN:%s:%s\n", reqID, string(payloadBytes)), nil
}
