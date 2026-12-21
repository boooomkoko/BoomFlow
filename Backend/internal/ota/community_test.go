package ota

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var (
	samplePNG  = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, 0x00, 0x00, 0x0d}
	sampleJPEG = []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F'}
	sampleWebP = []byte{'R', 'I', 'F', 'F', 0x24, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P', 'V', 'P', '8', ' '}
)

func TestWeChatGroupQRLifecycleAndPersistence(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "ota")
	cfg := ServiceConfig{
		DataDir:       dataDir,
		PublicBaseURL: "https://ota.flow.boooom.cn",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}

	service, err := NewService(cfg)
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	initial := service.GetWeChatGroupQR()
	if initial.Configured || initial.Expired || initial.RemainingSeconds != 0 {
		t.Fatalf("expected unconfigured initial state, got %+v", initial)
	}

	// Upload PNG with default 7-day validity
	saved, err := service.SaveWeChatGroupQR(SaveWeChatGroupQRRequest{
		Data: samplePNG,
		Note: "BoomFlow 微信 1 群",
	})
	if err != nil {
		t.Fatalf("SaveWeChatGroupQR(PNG) failed: %v", err)
	}
	if !saved.Configured || saved.Expired {
		t.Fatalf("expected configured & non-expired status, got %+v", saved)
	}
	if saved.ContentType != "image/png" || saved.Filename != "wechat-group.png" {
		t.Fatalf("unexpected format metadata: %+v", saved)
	}
	if saved.Note != "BoomFlow 微信 1 群" {
		t.Fatalf("unexpected note: %q", saved.Note)
	}
	if !strings.HasPrefix(saved.ImageURL, "https://ota.flow.boooom.cn/api/public/community/wechat-group/image?v=") {
		t.Fatalf("unexpected imageUrl: %q", saved.ImageURL)
	}
	if saved.ExpiresAt == nil || saved.UploadedAt == nil {
		t.Fatalf("expected uploadedAt and expiresAt to be populated")
	}
	delta := saved.ExpiresAt.Sub(*saved.UploadedAt)
	if delta < 7*24*time.Hour-time.Second || delta > 7*24*time.Hour+time.Second {
		t.Fatalf("expected 7-day expiry window, got %v", delta)
	}

	// Reload service from disk and verify persistence
	reloaded, err := NewService(cfg)
	if err != nil {
		t.Fatalf("NewService reload failed: %v", err)
	}
	reloadedStatus := reloaded.GetWeChatGroupQR()
	if !reloadedStatus.Configured || reloadedStatus.SHA256 != saved.SHA256 || reloadedStatus.Note != saved.Note {
		t.Fatalf("persisted state mismatch: %+v vs %+v", reloadedStatus, saved)
	}

	// Replace with JPEG -> old .png should be cleaned up
	replaced, err := reloaded.SaveWeChatGroupQR(SaveWeChatGroupQRRequest{
		Data:      sampleJPEG,
		ValidDays: 5,
	})
	if err != nil {
		t.Fatalf("SaveWeChatGroupQR(JPEG) failed: %v", err)
	}
	if replaced.ContentType != "image/jpeg" || replaced.Filename != "wechat-group.jpg" {
		t.Fatalf("unexpected replaced format: %+v", replaced)
	}
	if pathExists(filepath.Join(dataDir, "community", "wechat-group.png")) {
		t.Fatalf("expected stale wechat-group.png to be removed")
	}

	// Verify image file resolution and bytes
	imgPath, rec, err := reloaded.ResolveWeChatGroupQRImage()
	if err != nil {
		t.Fatalf("ResolveWeChatGroupQRImage failed: %v", err)
	}
	rawBytes, err := os.ReadFile(imgPath)
	if err != nil {
		t.Fatalf("ReadFile failed: %v", err)
	}
	if !bytes.Equal(rawBytes, sampleJPEG) || rec.ContentType != "image/jpeg" {
		t.Fatalf("resolved image mismatch")
	}

	// Update metadata only
	newNote := "已更新至 2 群"
	updated, err := reloaded.UpdateWeChatGroupQRMeta(UpdateWeChatGroupQRMetaRequest{
		ValidDays: 6,
		Note:      &newNote,
	})
	if err != nil {
		t.Fatalf("UpdateWeChatGroupQRMeta failed: %v", err)
	}
	if updated.Note != newNote || updated.SHA256 != replaced.SHA256 {
		t.Fatalf("unexpected metadata update result: %+v", updated)
	}

	// Delete clears state and file
	if err := reloaded.DeleteWeChatGroupQR(); err != nil {
		t.Fatalf("DeleteWeChatGroupQR failed: %v", err)
	}
	if after := reloaded.GetWeChatGroupQR(); after.Configured {
		t.Fatalf("expected unconfigured after delete, got %+v", after)
	}
	if pathExists(filepath.Join(dataDir, "community", "wechat-group.jpg")) {
		t.Fatalf("expected image file removed on delete")
	}
}

func TestWeChatGroupQRValidationAndExpiry(t *testing.T) {
	service := newTestService(t)

	// Reject SVG / non-image payloads
	if _, err := service.SaveWeChatGroupQR(SaveWeChatGroupQRRequest{
		Data: []byte("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
	}); err == nil {
		t.Fatalf("expected SVG payload to be rejected")
	}

	// Reject out-of-range validDays
	if _, err := service.SaveWeChatGroupQR(SaveWeChatGroupQRRequest{
		Data:      sampleWebP,
		ValidDays: 60,
	}); err == nil {
		t.Fatalf("expected validDays=60 to be rejected")
	}

	// Accept WebP with explicit short expiry and test expired detection
	shortExpiry := time.Now().UTC().Add(10 * time.Millisecond)
	if _, err := service.SaveWeChatGroupQR(SaveWeChatGroupQRRequest{
		Data:      sampleWebP,
		ExpiresAt: &shortExpiry,
	}); err != nil {
		t.Fatalf("SaveWeChatGroupQR(WebP) failed: %v", err)
	}

	time.Sleep(25 * time.Millisecond)
	status := service.GetWeChatGroupQR()
	if !status.Configured || !status.Expired || status.RemainingSeconds != 0 {
		t.Fatalf("expected expired status after deadline, got %+v", status)
	}
}
