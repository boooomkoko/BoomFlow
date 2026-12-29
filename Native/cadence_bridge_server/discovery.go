package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

type discoveryRecord struct {
	ProtocolVersion int      `json:"protocolVersion"`
	AuthMode        string   `json:"authMode"`
	PipeName        string   `json:"pipeName,omitempty"`
	TCPPort         int      `json:"tcpPort"`
	Bridge          string   `json:"bridge"`
	InstanceID      string   `json:"instanceId"`
	PID             int      `json:"pid"`
	InstallID       string   `json:"installId"`
	RuntimeID       string   `json:"runtimeId,omitempty"`
	ExePath         string   `json:"exePath,omitempty"`
	DesignName      string   `json:"designName"`
	Capabilities    []string `json:"capabilities"`
	CreatedAtMs     int64    `json:"createdAtMs"`
}

func currentExecutablePath() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	return filepath.Clean(exe)
}

// inferRuntimeIDFromExePath extracts `<id>` when the bridge binary runs from a
// versioned runtime directory (`.../Cadence/runtime/<id>/Cadence/boomflow_bridge_server.exe`).
// Returns "" for legacy flat layouts or dev repo paths.
func inferRuntimeIDFromExePath(exePath string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(exePath), "\\", "/")
	if normalized == "" {
		return ""
	}
	parts := strings.Split(normalized, "/")
	for i := 0; i+3 < len(parts); i++ {
		if strings.EqualFold(parts[i], "cadence") &&
			strings.EqualFold(parts[i+1], "runtime") &&
			parts[i+2] != "" &&
			strings.EqualFold(parts[i+3], "cadence") {
			candidate := strings.TrimSpace(parts[i+2])
			if candidate != "" && candidate != "." && candidate != ".." {
				return candidate
			}
		}
	}
	return ""
}

func defaultDiscoveryDir() string {
	if envDir := strings.TrimSpace(os.Getenv("BOOMFLOW_DISCOVERY_DIR")); envDir != "" {
		return envDir
	}
	if cacheDir, err := os.UserCacheDir(); err == nil && strings.TrimSpace(cacheDir) != "" {
		return filepath.Join(cacheDir, "BoomFlow", "bridge-sessions")
	}
	return filepath.Join(os.TempDir(), "boomflow-bridge-sessions")
}

func defaultInstallID() string {
	if v := strings.TrimSpace(os.Getenv("BOOMFLOW_INSTALL_ID")); v != "" {
		return v
	}
	return "default"
}

func discoveryFilePath(dir, mode string, pid int) string {
	return filepath.Join(dir, fmt.Sprintf("%s-%d.json", mode, pid))
}

func atomicWriteFile(targetPath string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create dir %s: %w", dir, err)
	}
	base := filepath.Base(targetPath)
	tmpFile, err := os.CreateTemp(dir, "."+base+".*.tmp")
	if err != nil {
		return fmt.Errorf("create temp file in %s: %w", dir, err)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	_ = tmpFile.Chmod(perm)
	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("write temp file %s: %w", tmpPath, err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return fmt.Errorf("sync temp file %s: %w", tmpPath, err)
	}
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close temp file %s: %w", tmpPath, err)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("atomic rename %s -> %s: %w", tmpPath, targetPath, err)
	}
	cleanup = false
	return nil
}

// writeDiscoveryRecord atomically writes <mode>-<pid>.json into dir.
func writeDiscoveryRecord(dir, mode string, rec discoveryRecord) (string, error) {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		return "", nil
	}
	target := discoveryFilePath(dir, mode, rec.PID)
	payload, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return "", err
	}
	payload = append(payload, '\n')
	if err := atomicWriteFile(target, payload, 0o600); err != nil {
		return "", err
	}
	return target, nil
}

func removeDiscoveryRecord(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	_ = os.Remove(path)
}

// loadOrCreateHMACKey reads a trimmed HMAC secret from path, or if the file
// does not yet exist, generates a 32-byte CSPRNG hex key and writes it atomically.
func loadOrCreateHMACKey(path string) (string, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return "", errors.New("empty hmac key file path")
	}

	raw, err := os.ReadFile(path)
	if err == nil {
		key := strings.TrimSpace(string(raw))
		if key == "" {
			return "", fmt.Errorf("hmac key file %s is empty", path)
		}
		return key, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("read hmac key file %s: %w", path, err)
	}

	var keyBytes [32]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		return "", fmt.Errorf("generate CSPRNG hmac key: %w", err)
	}
	keyHex := hex.EncodeToString(keyBytes[:])
	if err := atomicWriteFile(path, []byte(keyHex+"\n"), 0o600); err != nil {
		return "", fmt.Errorf("write hmac key file %s: %w", path, err)
	}
	return keyHex, nil
}
