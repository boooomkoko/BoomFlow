package httpapi

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"boomflow/backend/internal/ota"
)

const maxCommunityMultipartBytes = ota.MaxCommunityQRBytes + (256 * 1024)

type updateWeChatGroupMetaRequest struct {
	ValidDays int     `json:"validDays,omitempty"`
	ExpiresAt string  `json:"expiresAt,omitempty"`
	Note      *string `json:"note,omitempty"`
}

func (s *Server) handleAdminGetWeChatGroupQR(writer http.ResponseWriter, _ *http.Request) {
	writeJSON(writer, http.StatusOK, s.ota.GetWeChatGroupQR())
}

func (s *Server) handleAdminUploadWeChatGroupQR(writer http.ResponseWriter, request *http.Request) {
	request.Body = http.MaxBytesReader(writer, request.Body, maxCommunityMultipartBytes)
	if err := request.ParseMultipartForm(maxCommunityMultipartBytes); err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			writeAPIError(writer, http.StatusRequestEntityTooLarge, ota.NewError(ota.ErrCodeValidation, "Image file exceeds 10 MB limit", ""))
			return
		}
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid multipart upload", err.Error()))
		return
	}
	if request.MultipartForm != nil {
		defer request.MultipartForm.RemoveAll()
	}

	file, _, err := request.FormFile("file")
	if err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeValidation, "Missing image file field 'file'", err.Error()))
		return
	}
	defer file.Close()

	data, err := io.ReadAll(io.LimitReader(file, ota.MaxCommunityQRBytes+1))
	if err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Failed to read uploaded image", err.Error()))
		return
	}
	if len(data) > ota.MaxCommunityQRBytes {
		writeAPIError(writer, http.StatusRequestEntityTooLarge, ota.NewError(ota.ErrCodeValidation, "Image file exceeds 10 MB limit", ""))
		return
	}

	validDays := 0
	if rawDays := strings.TrimSpace(request.FormValue("validDays")); rawDays != "" {
		parsed, convErr := strconv.Atoi(rawDays)
		if convErr != nil {
			writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeValidation, "Invalid validDays", rawDays))
			return
		}
		validDays = parsed
	}

	var expiresAt *time.Time
	if rawExpires := strings.TrimSpace(request.FormValue("expiresAt")); rawExpires != "" {
		parsed, parseErr := parseFlexibleExpiryTime(rawExpires)
		if parseErr != nil {
			writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeValidation, "Invalid expiresAt", parseErr.Error()))
			return
		}
		expiresAt = &parsed
	}

	status, err := s.ota.SaveWeChatGroupQR(ota.SaveWeChatGroupQRRequest{
		Data:      data,
		ValidDays: validDays,
		ExpiresAt: expiresAt,
		Note:      request.FormValue("note"),
	})
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, status)
}

func (s *Server) handleAdminUpdateWeChatGroupQRMeta(writer http.ResponseWriter, request *http.Request) {
	var body updateWeChatGroupMetaRequest
	if err := decodeJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}

	var expiresAt *time.Time
	if raw := strings.TrimSpace(body.ExpiresAt); raw != "" {
		parsed, err := parseFlexibleExpiryTime(raw)
		if err != nil {
			writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeValidation, "Invalid expiresAt", err.Error()))
			return
		}
		expiresAt = &parsed
	}

	status, err := s.ota.UpdateWeChatGroupQRMeta(ota.UpdateWeChatGroupQRMetaRequest{
		ValidDays: body.ValidDays,
		ExpiresAt: expiresAt,
		Note:      body.Note,
	})
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, status)
}

func (s *Server) handleAdminDeleteWeChatGroupQR(writer http.ResponseWriter, _ *http.Request) {
	if err := s.ota.DeleteWeChatGroupQR(); err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handlePublicWeChatGroupQR(writer http.ResponseWriter, request *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")
	status := s.ota.GetWeChatGroupQR()
	if knownTag := strings.TrimSpace(request.URL.Query().Get("tag")); knownTag != "" &&
		status.Configured &&
		!status.Expired &&
		status.MetaTag != "" &&
		knownTag == status.MetaTag {
		writer.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(writer, http.StatusOK, status)
}

func (s *Server) handlePublicWeChatGroupQRImage(writer http.ResponseWriter, request *http.Request) {
	targetPath, record, err := s.ota.ResolveWeChatGroupQRImage()
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	file, err := os.Open(targetPath)
	if err != nil {
		writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Failed to open WeChat group QR image", err.Error()))
		return
	}
	defer file.Close()

	shortHash := record.SHA256
	if len(shortHash) > 12 {
		shortHash = shortHash[:12]
	}
	versionParam := strings.TrimSpace(request.URL.Query().Get("v"))
	if versionParam != "" && (versionParam == shortHash || versionParam == record.SHA256) {
		writer.Header().Set("Cache-Control", "public, max-age=604800, immutable")
	} else {
		writer.Header().Set("Cache-Control", "no-cache")
	}
	if record.ContentType != "" {
		writer.Header().Set("Content-Type", record.ContentType)
	}
	if record.SHA256 != "" {
		writer.Header().Set("ETag", fmt.Sprintf("\"%s\"", record.SHA256))
	}
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writer.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")

	http.ServeContent(writer, request, record.Filename, record.UploadedAt, file)
}

func parseFlexibleExpiryTime(raw string) (time.Time, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return time.Time{}, fmt.Errorf("empty expiry timestamp")
	}
	if parsed, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return parsed.UTC(), nil
	}
	if parsed, err := time.Parse(time.RFC3339Nano, trimmed); err == nil {
		return parsed.UTC(), nil
	}
	if parsed, err := time.ParseInLocation("2006-01-02", trimmed, time.FixedZone("CST", 8*3600)); err == nil {
		// Treat date-only expiry as end of day (23:59:59 UTC+8).
		return parsed.Add(24*time.Hour - time.Second).UTC(), nil
	}
	return time.Time{}, fmt.Errorf("expected RFC3339 timestamp or YYYY-MM-DD date")
}
