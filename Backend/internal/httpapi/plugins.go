package httpapi

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"

	"boomflow/backend/internal/ota"
	"boomflow/backend/internal/plugins"
)

const (
	pluginMultipartOverheadBytes = 2 * 1024 * 1024
	maxPluginPublicJSONBytes     = 64 * 1024
)

type publishPluginJSONRequest struct {
	Meta          plugins.CatalogPluginEntry `json:"meta"`
	PackageBase64 string                     `json:"packageBase64"`
	Filename      string                     `json:"filename,omitempty"`
	Signature     string                     `json:"signature,omitempty"`
}

func (s *Server) requirePluginService(writer http.ResponseWriter) *plugins.Service {
	if s.plugins == nil {
		writeAPIError(writer, http.StatusServiceUnavailable, ota.NewError(ota.ErrCodeInternal, "Plugin catalog service is not configured", ""))
		return nil
	}
	return s.plugins
}

func (s *Server) handlePublicPluginIndex(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	raw, etag := svc.GetIndexJSON()
	writer.Header().Set("ETag", etag)
	writer.Header().Set("Cache-Control", "public, max-age=60")
	writer.Header().Set("X-Content-Type-Options", "nosniff")

	if etagMatches(request.Header.Get("If-None-Match"), etag) {
		writer.WriteHeader(http.StatusNotModified)
		return
	}

	writer.Header().Set("Content-Type", "application/json; charset=utf-8")
	writer.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	writer.WriteHeader(http.StatusOK)
	if request.Method != http.MethodHead {
		_, _ = writer.Write(raw)
	}
}

func (s *Server) handlePublicPluginIndexSignature(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	sig, ok := svc.GetIndexSignature()
	if !ok {
		writePluginError(writer, plugins.NewErrorWithCause(plugins.ErrCodeNotFound, "Detached index signature is not configured", "", plugins.ErrNotFound))
		return
	}

	writer.Header().Set("Content-Type", "text/plain; charset=utf-8")
	writer.Header().Set("Cache-Control", "public, max-age=60")
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writer.Header().Set("Content-Length", strconv.Itoa(len(sig)))
	writer.WriteHeader(http.StatusOK)
	if request.Method != http.MethodHead {
		_, _ = writer.Write(sig)
	}
}

func (s *Server) handlePublicPluginPackage(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	if hasSuspiciousTraversalURI(request) {
		writePluginError(writer, plugins.NewErrorWithCause(plugins.ErrCodeBadRequest, "Invalid package path", "", plugins.ErrInvalidPath))
		return
	}

	pluginID := chi.URLParam(request, "pluginId")
	version := chi.URLParam(request, "version")
	filename := chi.URLParam(request, "filename")

	targetPath, checksum, err := svc.ResolvePackage(pluginID, version, filename)
	if err != nil {
		writePluginError(writer, err)
		return
	}

	file, err := os.Open(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			writePluginError(writer, plugins.NewErrorWithCause(plugins.ErrCodeNotFound, "Plugin package not found", "", plugins.ErrNotFound))
			return
		}
		writePluginError(writer, plugins.NewError(plugins.ErrCodeInternal, "Failed to open plugin package", err.Error()))
		return
	}
	defer file.Close()

	stat, err := file.Stat()
	if err != nil {
		writePluginError(writer, plugins.NewError(plugins.ErrCodeInternal, "Failed to stat plugin package", err.Error()))
		return
	}

	writer.Header().Set("Content-Type", "application/octet-stream")
	writer.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", filename))
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writer.Header().Set("X-Checksum-Sha256", checksum)
	writer.Header().Set("ETag", fmt.Sprintf("\"sha256-%s\"", checksum))
	writer.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	writer.Header().Set("Accept-Ranges", "bytes")

	http.ServeContent(writer, request, stat.Name(), stat.ModTime(), file)
}

func (s *Server) handlePublicPluginDetail(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	if hasSuspiciousTraversalURI(request) {
		writePluginError(writer, plugins.NewErrorWithCause(plugins.ErrCodeBadRequest, "Invalid plugin detail path", "", plugins.ErrInvalidPath))
		return
	}

	pluginID := chi.URLParam(request, "pluginId")
	versionFile := chi.URLParam(request, "versionFile")
	if !strings.HasSuffix(versionFile, ".json") {
		writePluginError(writer, plugins.NewErrorWithCause(plugins.ErrCodeNotFound, "Plugin version detail not found", "", plugins.ErrNotFound))
		return
	}
	version := strings.TrimSuffix(versionFile, ".json")

	raw, etag, err := svc.GetPluginDetailJSON(pluginID, version)
	if err != nil {
		writePluginError(writer, err)
		return
	}

	writer.Header().Set("ETag", etag)
	writer.Header().Set("Cache-Control", "public, max-age=60")
	writer.Header().Set("X-Content-Type-Options", "nosniff")

	if etagMatches(request.Header.Get("If-None-Match"), etag) {
		writer.WriteHeader(http.StatusNotModified)
		return
	}

	writer.Header().Set("Content-Type", "application/json; charset=utf-8")
	writer.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	writer.WriteHeader(http.StatusOK)
	if request.Method != http.MethodHead {
		_, _ = writer.Write(raw)
	}
}

func (s *Server) handlePublicPluginQuality(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	if hasSuspiciousTraversalURI(request) {
		writePluginError(writer, plugins.NewErrorWithCause(plugins.ErrCodeBadRequest, "Invalid plugin quality path", "", plugins.ErrInvalidPath))
		return
	}

	pluginID := chi.URLParam(request, "pluginId")
	breakdown, err := svc.GetPluginQuality(pluginID)
	if err != nil {
		writePluginError(writer, err)
		return
	}

	writer.Header().Set("Cache-Control", "public, max-age=30")
	writer.Header().Set("X-Content-Type-Options", "nosniff")
	writeJSON(writer, http.StatusOK, breakdown)
}

func (s *Server) handlePublicPluginCompat(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	pluginID := chi.URLParam(request, "pluginId")
	summary, err := svc.GetCompatSummary(pluginID)
	if err != nil {
		writePluginError(writer, err)
		return
	}

	writer.Header().Set("Cache-Control", "public, max-age=30")
	writeJSON(writer, http.StatusOK, summary)
}

func (s *Server) handlePublicPluginCompatVote(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	var body plugins.CompatVoteRequest
	if err := decodeBoundedJSONBody(request, maxPluginPublicJSONBytes, &body, false); err != nil {
		writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}

	resp, err := svc.RecordCompatVote(body)
	if err != nil {
		writePluginError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, resp)
}

func (s *Server) handlePublicPluginReport(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	var body plugins.AbuseReportRequest
	if err := decodeBoundedJSONBody(request, maxPluginPublicJSONBytes, &body, false); err != nil {
		writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}

	record, err := svc.SubmitReport(body)
	if err != nil {
		writePluginError(writer, err)
		return
	}
	writeJSON(writer, http.StatusCreated, map[string]any{
		"ok":     true,
		"report": record,
	})
}

func (s *Server) handleAdminPublishPlugin(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	mediaType, _, _ := mime.ParseMediaType(request.Header.Get("Content-Type"))
	maxPkg := svc.MaxPackageBytes()

	var (
		meta         plugins.CatalogPluginEntry
		pkgBytes     []byte
		filename     string
		signatureOpt string
	)

	if strings.HasPrefix(mediaType, "multipart/") {
		maxMultipart := maxPkg + pluginMultipartOverheadBytes
		request.Body = http.MaxBytesReader(writer, request.Body, maxMultipart)
		if err := request.ParseMultipartForm(maxMultipart); err != nil {
			var maxBytesErr *http.MaxBytesError
			if errors.As(err, &maxBytesErr) {
				writePluginError(writer, plugins.NewError(plugins.ErrCodeValidation, "Plugin package exceeds maximum allowed size", ""))
				return
			}
			writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Invalid multipart upload", err.Error()))
			return
		}
		if request.MultipartForm != nil {
			defer request.MultipartForm.RemoveAll()
		}

		rawMeta := strings.TrimSpace(request.FormValue("meta"))
		if rawMeta == "" {
			if metaFile, _, mfErr := request.FormFile("meta"); mfErr == nil {
				defer metaFile.Close()
				metaBytes, rErr := io.ReadAll(io.LimitReader(metaFile, 1024*1024))
				if rErr != nil {
					writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Failed to read meta part", rErr.Error()))
					return
				}
				rawMeta = strings.TrimSpace(string(metaBytes))
			}
		}
		if rawMeta == "" {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeValidation, "Missing multipart field 'meta'", ""))
			return
		}
		if err := json.Unmarshal([]byte(rawMeta), &meta); err != nil {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Invalid JSON in 'meta' field", err.Error()))
			return
		}

		pkgFile, header, err := request.FormFile("package")
		if err != nil {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeValidation, "Missing multipart file field 'package'", err.Error()))
			return
		}
		defer pkgFile.Close()

		data, err := io.ReadAll(io.LimitReader(pkgFile, maxPkg+1))
		if err != nil {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Failed to read uploaded package", err.Error()))
			return
		}
		if int64(len(data)) > maxPkg {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeValidation, "Plugin package exceeds maximum allowed size", ""))
			return
		}
		pkgBytes = data
		filename = strings.TrimSpace(request.FormValue("filename"))
		if filename == "" && header != nil {
			filename = strings.TrimSpace(header.Filename)
		}
		signatureOpt = strings.TrimSpace(request.FormValue("signature"))
		if signatureOpt == "" {
			signatureOpt = strings.TrimSpace(request.FormValue("minisig"))
		}
	} else {
		// Base64 JSON payload (base64 expands binary by ~4/3).
		maxJSONBytes := (maxPkg*4)/3 + pluginMultipartOverheadBytes
		var req publishPluginJSONRequest
		if err := decodeBoundedJSONBody(request, maxJSONBytes, &req, true); err != nil {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Invalid JSON publish payload", err.Error()))
			return
		}
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(req.PackageBase64))
		if err != nil {
			writePluginError(writer, plugins.NewError(plugins.ErrCodeValidation, "Invalid packageBase64 encoding", err.Error()))
			return
		}
		meta = req.Meta
		pkgBytes = decoded
		filename = strings.TrimSpace(req.Filename)
		signatureOpt = strings.TrimSpace(req.Signature)
	}

	result, err := svc.PublishPlugin(meta, pkgBytes, filename, signatureOpt)
	if err != nil {
		writePluginError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, result)
}

func (s *Server) handleAdminRevokePlugin(writer http.ResponseWriter, request *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	var body plugins.RevokePluginRequest
	if err := decodeBoundedJSONBody(request, maxPluginPublicJSONBytes, &body, true); err != nil {
		writePluginError(writer, plugins.NewError(plugins.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}

	result, err := svc.Revoke(body)
	if err != nil {
		writePluginError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, result)
}

func (s *Server) handleAdminListPluginReports(writer http.ResponseWriter, _ *http.Request) {
	svc := s.requirePluginService(writer)
	if svc == nil {
		return
	}

	reports := svc.ListReports()
	writeJSON(writer, http.StatusOK, map[string]any{
		"ok":      true,
		"reports": reports,
	})
}

func writePluginError(writer http.ResponseWriter, err error) {
	var pluginErr *plugins.Error
	if errors.As(err, &pluginErr) {
		statusCode := http.StatusInternalServerError
		switch pluginErr.Code {
		case plugins.ErrCodeBadRequest, plugins.ErrCodeValidation:
			statusCode = http.StatusBadRequest
		case plugins.ErrCodeNotFound:
			statusCode = http.StatusNotFound
		case plugins.ErrCodeConflict:
			statusCode = http.StatusConflict
		case plugins.ErrCodeChecksumFailed:
			statusCode = http.StatusUnprocessableEntity
		case plugins.ErrCodeRateLimited:
			statusCode = http.StatusTooManyRequests
		}
		writeJSON(writer, statusCode, map[string]any{
			"ok":    false,
			"error": pluginErr,
		})
		return
	}
	writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Internal server error", err.Error()))
}

func decodeBoundedJSONBody(request *http.Request, limitBytes int64, target any, disallowUnknown bool) error {
	defer request.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(request.Body, limitBytes))
	if disallowUnknown {
		decoder.DisallowUnknownFields()
	}
	if err := decoder.Decode(target); err != nil {
		return err
	}
	return nil
}

func etagMatches(ifNoneMatch, currentETag string) bool {
	trimmedHeader := strings.TrimSpace(ifNoneMatch)
	if trimmedHeader == "" || currentETag == "" {
		return false
	}
	if trimmedHeader == "*" {
		return true
	}
	normalizedCurrent := strings.TrimPrefix(strings.TrimSpace(currentETag), "W/")
	for _, part := range strings.Split(trimmedHeader, ",") {
		candidate := strings.TrimSpace(part)
		if candidate == "" {
			continue
		}
		if candidate == "*" {
			return true
		}
		if strings.TrimPrefix(candidate, "W/") == normalizedCurrent {
			return true
		}
	}
	return false
}

func hasSuspiciousTraversalURI(request *http.Request) bool {
	if request == nil || request.URL == nil {
		return false
	}
	uriPath := request.RequestURI
	if idx := strings.IndexByte(uriPath, '?'); idx >= 0 {
		uriPath = uriPath[:idx]
	}
	lowerRaw := strings.ToLower(uriPath + " " + request.URL.RawPath + " " + request.URL.Path)
	return strings.Contains(lowerRaw, "..") ||
		strings.Contains(lowerRaw, "%2e%2e") ||
		strings.Contains(lowerRaw, "%2f") ||
		strings.Contains(lowerRaw, "%5c") ||
		strings.Contains(lowerRaw, `\`)
}
