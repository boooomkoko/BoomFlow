package ota

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const wechatGroupImageBase = "wechat-group"

type communityState struct {
	WeChatGroupQR *WeChatGroupQRRecord `json:"wechatGroupQr,omitempty"`
}

func (s *Service) communityDir() string {
	return filepath.Join(s.config.DataDir, "community")
}

func (s *Service) communityPath() string {
	return filepath.Join(s.metaDir(), "community.json")
}

func (s *Service) loadCommunityState() error {
	state := communityState{}
	if err := readJSONFile(s.communityPath(), &state); err != nil {
		return err
	}
	if state.WeChatGroupQR == nil {
		s.wechatGroupQR = nil
		return nil
	}
	record := *state.WeChatGroupQR
	record.Filename = sanitizeFilename(record.Filename)
	if record.Filename == "" {
		s.wechatGroupQR = nil
		return nil
	}
	fullPath := filepath.Join(s.communityDir(), record.Filename)
	if !pathExists(fullPath) {
		s.wechatGroupQR = nil
		return nil
	}
	s.wechatGroupQR = &record
	return nil
}

func (s *Service) persistCommunityLocked() error {
	var state communityState
	if s.wechatGroupQR != nil {
		clone := *s.wechatGroupQR
		state.WeChatGroupQR = &clone
	}
	return writeJSONAtomic(s.communityPath(), state)
}

func (s *Service) GetWeChatGroupQR() WeChatGroupQRStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buildWeChatGroupQRStatusLocked(time.Now().UTC())
}

func (s *Service) SaveWeChatGroupQR(request SaveWeChatGroupQRRequest) (WeChatGroupQRStatus, error) {
	if len(request.Data) == 0 {
		return WeChatGroupQRStatus{}, NewError(ErrCodeValidation, "Image file is required", "")
	}
	if len(request.Data) > MaxCommunityQRBytes {
		return WeChatGroupQRStatus{}, NewError(
			ErrCodeValidation,
			"Image file exceeds 10 MB limit",
			fmt.Sprintf("%d > %d", len(request.Data), MaxCommunityQRBytes),
		)
	}

	contentType, ext, ok := detectSupportedImageFormat(request.Data)
	if !ok {
		return WeChatGroupQRStatus{}, NewError(
			ErrCodeValidation,
			"Unsupported image format",
			"Only PNG, JPEG, WebP, and GIF images are supported",
		)
	}

	now := time.Now().UTC()
	expiresAt, err := resolveWeChatGroupExpiresAt(now, request.ValidDays, request.ExpiresAt)
	if err != nil {
		return WeChatGroupQRStatus{}, err
	}
	note := cleanCommunityNote(request.Note)
	hash := sha256.Sum256(request.Data)
	shaHex := hex.EncodeToString(hash[:])
	filename := wechatGroupImageBase + ext
	targetPath := filepath.Join(s.communityDir(), filename)

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(s.communityDir(), 0o755); err != nil {
		return WeChatGroupQRStatus{}, NewError(ErrCodeInternal, "Failed to create community directory", err.Error())
	}
	if err := writeBytesAtomic(targetPath, request.Data); err != nil {
		return WeChatGroupQRStatus{}, err
	}

	// Clean up any stale file from a previous extension (e.g. .jpg -> .png).
	if s.wechatGroupQR != nil && s.wechatGroupQR.Filename != "" && s.wechatGroupQR.Filename != filename {
		_ = os.Remove(filepath.Join(s.communityDir(), s.wechatGroupQR.Filename))
	}
	for _, oldExt := range []string{".png", ".jpg", ".webp", ".gif"} {
		candidate := wechatGroupImageBase + oldExt
		if candidate != filename {
			_ = os.Remove(filepath.Join(s.communityDir(), candidate))
		}
	}

	prev := s.wechatGroupQR
	s.wechatGroupQR = &WeChatGroupQRRecord{
		Filename:    filename,
		ContentType: contentType,
		Size:        int64(len(request.Data)),
		SHA256:      shaHex,
		Note:        note,
		UploadedAt:  now,
		ExpiresAt:   expiresAt,
	}
	if err := s.persistCommunityLocked(); err != nil {
		s.wechatGroupQR = prev
		return WeChatGroupQRStatus{}, err
	}
	return s.buildWeChatGroupQRStatusLocked(now), nil
}

func (s *Service) UpdateWeChatGroupQRMeta(request UpdateWeChatGroupQRMetaRequest) (WeChatGroupQRStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.wechatGroupQR == nil {
		return WeChatGroupQRStatus{}, NewError(ErrCodeNotFound, "WeChat group QR code is not configured", "")
	}

	updated := *s.wechatGroupQR
	now := time.Now().UTC()
	if request.ExpiresAt != nil || request.ValidDays > 0 {
		baseTime := updated.UploadedAt
		if baseTime.IsZero() {
			baseTime = now
		}
		expiresAt, err := resolveWeChatGroupExpiresAt(baseTime, request.ValidDays, request.ExpiresAt)
		if err != nil {
			return WeChatGroupQRStatus{}, err
		}
		updated.ExpiresAt = expiresAt
	}
	if request.Note != nil {
		updated.Note = cleanCommunityNote(*request.Note)
	}

	prev := s.wechatGroupQR
	s.wechatGroupQR = &updated
	if err := s.persistCommunityLocked(); err != nil {
		s.wechatGroupQR = prev
		return WeChatGroupQRStatus{}, err
	}
	return s.buildWeChatGroupQRStatusLocked(now), nil
}

func (s *Service) DeleteWeChatGroupQR() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.wechatGroupQR != nil && s.wechatGroupQR.Filename != "" {
		_ = os.Remove(filepath.Join(s.communityDir(), s.wechatGroupQR.Filename))
	}
	for _, ext := range []string{".png", ".jpg", ".webp", ".gif"} {
		_ = os.Remove(filepath.Join(s.communityDir(), wechatGroupImageBase+ext))
	}

	prev := s.wechatGroupQR
	s.wechatGroupQR = nil
	if err := s.persistCommunityLocked(); err != nil {
		s.wechatGroupQR = prev
		return err
	}
	return nil
}

func (s *Service) ResolveWeChatGroupQRImage() (string, WeChatGroupQRRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.wechatGroupQR == nil || strings.TrimSpace(s.wechatGroupQR.Filename) == "" {
		return "", WeChatGroupQRRecord{}, NewError(ErrCodeNotFound, "WeChat group QR code is not configured", "")
	}
	record := *s.wechatGroupQR
	fullPath := filepath.Join(s.communityDir(), sanitizeFilename(record.Filename))
	if !pathExists(fullPath) {
		return "", WeChatGroupQRRecord{}, NewError(ErrCodeNotFound, "WeChat group QR image file not found", "")
	}
	return fullPath, record, nil
}

func (s *Service) buildWeChatGroupQRStatusLocked(now time.Time) WeChatGroupQRStatus {
	if s.wechatGroupQR == nil || strings.TrimSpace(s.wechatGroupQR.Filename) == "" {
		return WeChatGroupQRStatus{
			Configured:       false,
			Expired:          false,
			RemainingSeconds: 0,
		}
	}
	fullPath := filepath.Join(s.communityDir(), sanitizeFilename(s.wechatGroupQR.Filename))
	if !pathExists(fullPath) {
		return WeChatGroupQRStatus{
			Configured:       false,
			Expired:          false,
			RemainingSeconds: 0,
		}
	}

	record := *s.wechatGroupQR
	shortHash := record.SHA256
	if len(shortHash) > 12 {
		shortHash = shortHash[:12]
	}
	imagePath := "/api/public/community/wechat-group/image"
	if shortHash != "" {
		imagePath = fmt.Sprintf("%s?v=%s", imagePath, shortHash)
	}
	imageURL := imagePath
	if publicBase := strings.TrimRight(strings.TrimSpace(s.config.PublicBaseURL), "/"); publicBase != "" {
		imageURL = publicBase + imagePath
	}

	uploadedAt := record.UploadedAt.UTC()
	expiresAt := record.ExpiresAt.UTC()
	var remaining int64
	expired := false
	if !expiresAt.IsZero() {
		diff := expiresAt.Sub(now)
		if diff <= 0 {
			expired = true
			remaining = 0
		} else {
			remaining = int64(diff.Seconds())
		}
	}

	metaTag := buildWeChatGroupMetaTag(record.SHA256, expiresAt, record.Note)

	return WeChatGroupQRStatus{
		Configured:       true,
		ImageURL:         imageURL,
		ImagePath:        imagePath,
		Filename:         record.Filename,
		ContentType:      record.ContentType,
		Size:             record.Size,
		SHA256:           record.SHA256,
		MetaTag:          metaTag,
		Note:             record.Note,
		UploadedAt:       &uploadedAt,
		ExpiresAt:        &expiresAt,
		Expired:          expired,
		RemainingSeconds: remaining,
	}
}

func buildWeChatGroupMetaTag(shaHex string, expiresAt time.Time, note string) string {
	raw := fmt.Sprintf("%s|%s|%s", strings.TrimSpace(shaHex), expiresAt.UTC().Format(time.RFC3339Nano), strings.TrimSpace(note))
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:8])
}

func resolveWeChatGroupExpiresAt(base time.Time, validDays int, explicit *time.Time) (time.Time, error) {
	if explicit != nil {
		target := explicit.UTC()
		if !target.After(base) {
			return time.Time{}, NewError(ErrCodeValidation, "expiresAt must be in the future", target.Format(time.RFC3339))
		}
		if target.Sub(base) > time.Duration(MaxWeChatGroupValidDays)*24*time.Hour+24*time.Hour {
			return time.Time{}, NewError(
				ErrCodeValidation,
				fmt.Sprintf("expiresAt cannot exceed %d days", MaxWeChatGroupValidDays),
				target.Format(time.RFC3339),
			)
		}
		return target, nil
	}
	days := validDays
	if days == 0 {
		days = DefaultWeChatGroupValidDays
	}
	if days < 1 || days > MaxWeChatGroupValidDays {
		return time.Time{}, NewError(
			ErrCodeValidation,
			fmt.Sprintf("validDays must be between 1 and %d", MaxWeChatGroupValidDays),
			fmt.Sprintf("%d", days),
		)
	}
	return base.UTC().Add(time.Duration(days) * 24 * time.Hour), nil
}

func detectSupportedImageFormat(data []byte) (string, string, bool) {
	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return "image/png", ".png", true
	}
	// JPEG: FF D8 FF
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return "image/jpeg", ".jpg", true
	}
	// WebP: RIFF....WEBP
	if len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp", ".webp", true
	}
	// GIF: GIF87a or GIF89a
	if len(data) >= 6 && (bytes.Equal(data[:6], []byte("GIF87a")) || bytes.Equal(data[:6], []byte("GIF89a"))) {
		return "image/gif", ".gif", true
	}
	return "", "", false
}

func cleanCommunityNote(value string) string {
	return cleanTelemetryValue(value, 120)
}

func writeBytesAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return NewError(ErrCodeInternal, "Failed to create directory", err.Error())
	}
	tempPath := fmt.Sprintf("%s.tmp-%d", path, time.Now().UnixNano())
	if err := os.WriteFile(tempPath, data, 0o644); err != nil {
		return NewError(ErrCodeInternal, "Failed to write file", err.Error())
	}
	if err := os.Rename(tempPath, path); err != nil {
		_ = os.Remove(tempPath)
		return NewError(ErrCodeInternal, "Failed to atomically replace file", err.Error())
	}
	return nil
}
