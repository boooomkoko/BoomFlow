package httpapi

import (
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"gopkg.in/yaml.v3"

	"boomflow/backend/internal/config"
	"boomflow/backend/internal/ota"
	"boomflow/backend/internal/plugins"
)

var contentRangePattern = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)

const allowedPublicCORSOrigin = "https://flow.boooom.cn"

type Server struct {
	config        config.Config
	ota           *ota.Service
	plugins       *plugins.Service
	ghSync        githubSyncManager
	githubAPIBase string
	githubWebBase string
	cdnClient     *http.Client
}

func NewRouter(cfg config.Config, otaService *ota.Service) http.Handler {
	_, router := newServerWithRouterAndPlugins(cfg, otaService, nil)
	return router
}

func NewRouterWithPlugins(cfg config.Config, otaService *ota.Service, pluginService *plugins.Service) http.Handler {
	_, router := newServerWithRouterAndPlugins(cfg, otaService, pluginService)
	return router
}

func newServerWithRouter(cfg config.Config, otaService *ota.Service) (*Server, http.Handler) {
	return newServerWithRouterAndPlugins(cfg, otaService, nil)
}

func newServerWithRouterAndPlugins(cfg config.Config, otaService *ota.Service, pluginService *plugins.Service) (*Server, http.Handler) {
	if pluginService == nil && strings.TrimSpace(cfg.DataDir) != "" {
		if svc, err := plugins.NewService(plugins.ServiceConfig{DataDir: cfg.DataDir}); err == nil {
			pluginService = svc
		}
	}
	server := &Server{
		config:  cfg,
		ota:     otaService,
		plugins: pluginService,
	}
	router := chi.NewRouter()
	router.Use(middleware.Recoverer)

	router.Get("/healthz", func(writer http.ResponseWriter, _ *http.Request) {
		writeJSON(writer, http.StatusOK, map[string]any{
			"ok": true,
		})
	})

	router.Get("/", func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, "/admin", http.StatusFound)
	})
	router.Get("/admin", server.handleAdminDashboard)

	router.Route("/api/admin", func(router chi.Router) {
		router.Use(server.adminAuthMiddleware)
		router.Get("/info", server.handleAdminInfo)
		router.Get("/cdn/check", server.handleAdminCDNCheck)
		router.Post("/uploads/init", server.handleInitUpload)
		router.Put("/uploads/{uploadId}", server.handleUploadChunk)
		router.Post("/uploads/{uploadId}/complete", server.handleCompleteUpload)
		router.Post("/releases/publish", server.handlePublishRelease)
		router.Get("/releases", server.handleListReleases)
		router.Delete("/releases", server.handleDeleteRelease)
		router.Patch("/releases/version", server.handleUpdateReleaseVersion)
		router.Patch("/releases/notes", server.handleUpdateReleaseNotes)
		router.Get("/github/releases", server.handleListGitHubReleases)
		router.Post("/github/sync", server.handleStartGitHubSync)
		router.Get("/github/sync/status", server.handleGitHubSyncStatus)
		router.Post("/github/sync/cancel", server.handleCancelGitHubSync)
		router.Get("/telemetry/summary", server.handleTelemetrySummary)
		router.Get("/community/wechat-group", server.handleAdminGetWeChatGroupQR)
		router.Post("/community/wechat-group", server.handleAdminUploadWeChatGroupQR)
		router.Patch("/community/wechat-group", server.handleAdminUpdateWeChatGroupQRMeta)
		router.Delete("/community/wechat-group", server.handleAdminDeleteWeChatGroupQR)
		router.Post("/plugins/publish", server.handleAdminPublishPlugin)
		router.Post("/plugins/revoke", server.handleAdminRevokePlugin)
		router.Get("/plugins/reports", server.handleAdminListPluginReports)
	})

	router.Group(func(router chi.Router) {
		router.Use(publicCORSMiddleware)
		router.Get("/api/public/releases/latest", server.handlePublicLatestRelease)
		router.Options("/api/public/releases/latest", handleCORSPreflight)
		router.Post("/api/public/telemetry/startup", server.handlePublicStartupTelemetry)
		router.Options("/api/public/telemetry/startup", handleCORSPreflight)
		router.Get("/api/public/community/wechat-group", server.handlePublicWeChatGroupQR)
		router.Options("/api/public/community/wechat-group", handleCORSPreflight)
		router.Get("/api/public/community/wechat-group/image", server.handlePublicWeChatGroupQRImage)
		router.Head("/api/public/community/wechat-group/image", server.handlePublicWeChatGroupQRImage)
		router.Options("/api/public/community/wechat-group/image", handleCORSPreflight)
		router.Get("/ota/{channel}/{platform}/{arch}/latest.yml", server.handlePublicLatestYML)
		router.Options("/ota/{channel}/{platform}/{arch}/latest.yml", handleCORSPreflight)
		router.Get("/ota/{channel}/{platform}/{arch}/{artifact}", server.handlePublicArtifact)
		router.Options("/ota/{channel}/{platform}/{arch}/{artifact}", handleCORSPreflight)
		router.Get("/plugins/index.json", server.handlePublicPluginIndex)
		router.Head("/plugins/index.json", server.handlePublicPluginIndex)
		router.Options("/plugins/index.json", handleCORSPreflight)
		router.Get("/plugins/index.json.minisig", server.handlePublicPluginIndexSignature)
		router.Head("/plugins/index.json.minisig", server.handlePublicPluginIndexSignature)
		router.Options("/plugins/index.json.minisig", handleCORSPreflight)
		router.Get("/plugins/packages/{pluginId}/{version}/{filename}", server.handlePublicPluginPackage)
		router.Head("/plugins/packages/{pluginId}/{version}/{filename}", server.handlePublicPluginPackage)
		router.Options("/plugins/packages/{pluginId}/{version}/{filename}", handleCORSPreflight)
		router.Get("/plugins/details/{pluginId}/{versionFile}", server.handlePublicPluginDetail)
		router.Head("/plugins/details/{pluginId}/{versionFile}", server.handlePublicPluginDetail)
		router.Options("/plugins/details/{pluginId}/{versionFile}", handleCORSPreflight)
		router.Get("/api/public/plugins/quality/{pluginId}", server.handlePublicPluginQuality)
		router.Options("/api/public/plugins/quality/{pluginId}", handleCORSPreflight)
		router.Get("/api/public/plugins/compat/{pluginId}", server.handlePublicPluginCompat)
		router.Options("/api/public/plugins/compat/{pluginId}", handleCORSPreflight)
		router.Post("/api/public/plugins/compat-vote", server.handlePublicPluginCompatVote)
		router.Options("/api/public/plugins/compat-vote", handleCORSPreflight)
		router.Post("/api/public/plugins/report", server.handlePublicPluginReport)
		router.Options("/api/public/plugins/report", handleCORSPreflight)
	})
	return server, router
}

func isAllowedPublicCORSOrigin(origin string) bool {
	trimmed := strings.TrimSpace(origin)
	if trimmed == "" {
		return false
	}
	if trimmed == allowedPublicCORSOrigin ||
		trimmed == "http://tauri.localhost" ||
		trimmed == "https://tauri.localhost" ||
		trimmed == "tauri://localhost" {
		return true
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	return host == "localhost" || host == "127.0.0.1"
}

func publicCORSMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		origin := strings.TrimSpace(request.Header.Get("Origin"))
		if isAllowedPublicCORSOrigin(origin) {
			writer.Header().Set("Access-Control-Allow-Origin", origin)
			writer.Header().Set("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
			writer.Header().Set("Access-Control-Allow-Headers", "Content-Type, If-None-Match")
			writer.Header().Set("Access-Control-Expose-Headers", "ETag, X-Checksum-Sha256")
			writer.Header().Set("Access-Control-Max-Age", "86400")
			writer.Header().Add("Vary", "Origin")
		}
		next.ServeHTTP(writer, request)
	})
}

func handleCORSPreflight(writer http.ResponseWriter, _ *http.Request) {
	writer.WriteHeader(http.StatusNoContent)
}

func (s *Server) adminAuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Cache-Control", "no-store")
		authHeader := strings.TrimSpace(request.Header.Get("Authorization"))
		const bearerPrefix = "Bearer "
		if !strings.HasPrefix(strings.ToLower(authHeader), strings.ToLower(bearerPrefix)) {
			writeAPIError(writer, http.StatusUnauthorized, ota.NewError(ota.ErrCodeUnauthorized, "Missing admin token", ""))
			return
		}
		token := strings.TrimSpace(authHeader[len(bearerPrefix):])
		if token == "" || subtle.ConstantTimeCompare([]byte(token), []byte(s.config.AdminToken)) != 1 {
			writeAPIError(writer, http.StatusUnauthorized, ota.NewError(ota.ErrCodeUnauthorized, "Invalid admin token", ""))
			return
		}
		next.ServeHTTP(writer, request)
	})
}

func (s *Server) handleInitUpload(writer http.ResponseWriter, request *http.Request) {
	body := ota.InitUploadRequest{}
	if err := decodeJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}
	response, err := s.ota.InitUpload(body)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, response)
}

func (s *Server) handleUploadChunk(writer http.ResponseWriter, request *http.Request) {
	uploadID := strings.TrimSpace(chi.URLParam(request, "uploadId"))
	rangeHeader := strings.TrimSpace(request.Header.Get("Content-Range"))
	parsedRange, err := parseContentRange(rangeHeader)
	if err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid Content-Range header", err.Error()))
		return
	}
	chunkSHA := strings.TrimSpace(request.Header.Get("X-Chunk-SHA256"))
	if chunkSHA == "" {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Missing X-Chunk-SHA256 header", ""))
		return
	}

	reader := io.LimitReader(request.Body, s.config.ChunkSize+1)
	bytes, err := io.ReadAll(reader)
	if err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Failed to read request body", err.Error()))
		return
	}
	if int64(len(bytes)) > s.config.ChunkSize {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Chunk exceeds OTA_CHUNK_SIZE", ""))
		return
	}

	response, err := s.ota.UploadChunk(ota.UploadChunkRequest{
		UploadID:    uploadID,
		Start:       parsedRange.Start,
		End:         parsedRange.End,
		Total:       parsedRange.Total,
		ChunkSHA256: chunkSHA,
		Data:        bytes,
	})
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, response)
}

func (s *Server) handleCompleteUpload(writer http.ResponseWriter, request *http.Request) {
	uploadID := strings.TrimSpace(chi.URLParam(request, "uploadId"))
	response, err := s.ota.CompleteUpload(uploadID)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, response)
}

func (s *Server) handlePublishRelease(writer http.ResponseWriter, request *http.Request) {
	body := ota.PublishReleaseRequest{}
	if err := decodeJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}
	release, err := s.ota.PublishRelease(body)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	response := map[string]any{
		"kind":        release.Kind,
		"channel":     release.Channel,
		"platform":    release.Platform,
		"arch":        release.Arch,
		"version":     release.Version,
		"publishedAt": release.PublishedAt,
		"files":       release.Files,
	}
	if release.DownloadBaseURL != "" {
		response["downloadBaseUrl"] = release.DownloadBaseURL
	}
	if release.Kind == ota.ReleaseKindApp {
		response["feedUrlTemplate"] = fmt.Sprintf(
			"%s/ota/%s/%s/%s/{currentVersion}",
			strings.TrimRight(s.config.PublicBaseURL, "/"),
			release.Channel,
			release.Platform,
			release.Arch,
		)
	} else {
		response["latestYmlUrl"] = fmt.Sprintf(
			"%s/ota/%s/%s/%s/latest.yml",
			strings.TrimRight(s.config.PublicBaseURL, "/"),
			release.Channel,
			release.Platform,
			release.Arch,
		)
	}
	writeJSON(writer, http.StatusOK, response)
}

func (s *Server) handlePublicLatestRelease(writer http.ResponseWriter, request *http.Request) {
	channel := withDefault(request.URL.Query().Get("channel"), "stable")
	platform := withDefault(request.URL.Query().Get("platform"), "win32")
	arch := withDefault(request.URL.Query().Get("arch"), "x64")

	response, ok := s.ota.LatestRelease(channel, platform, arch)
	if !ok {
		writeAPIError(writer, http.StatusNotFound, ota.NewError(ota.ErrCodeNotFound, "Release not found", ""))
		return
	}
	writer.Header().Set("Cache-Control", "public, max-age=60")
	writeJSON(writer, http.StatusOK, response)
}

func (s *Server) handlePublicStartupTelemetry(writer http.ResponseWriter, request *http.Request) {
	body := ota.StartupTelemetryRequest{}
	if err := decodeLenientJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}
	response, err := s.ota.RecordStartup(body)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, response)
}

func (s *Server) handlePublicLatestYML(writer http.ResponseWriter, request *http.Request) {
	if s.config.DownloadBaseURL == "" {
		s.servePublicArtifact(writer, request, "latest.yml")
		return
	}

	channel := chi.URLParam(request, "channel")
	platform := chi.URLParam(request, "platform")
	arch := chi.URLParam(request, "arch")

	targetPath, err := s.ota.ResolveArtifactPath(channel, platform, arch, "latest.yml")
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	content, err := os.ReadFile(targetPath)
	if err != nil {
		writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Failed to read latest.yml", err.Error()))
		return
	}

	var raw map[string]any
	if err := yaml.Unmarshal(content, &raw); err != nil {
		writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Failed to parse latest.yml", err.Error()))
		return
	}

	prefix := fmt.Sprintf("%s/ota/%s/%s/%s/", s.config.DownloadBaseURL, channel, platform, arch)
	rewriteLatestYMLURLs(raw, prefix)

	rewritten, err := yaml.Marshal(raw)
	if err != nil {
		writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Failed to encode latest.yml", err.Error()))
		return
	}

	writer.Header().Set("Cache-Control", "public, max-age=60")
	writer.Header().Set("Content-Type", "application/x-yaml; charset=utf-8")
	_, _ = writer.Write(rewritten)
}

func rewriteLatestYMLURLs(raw map[string]any, prefix string) {
	if p, ok := raw["path"].(string); ok && !isAbsoluteURL(p) {
		raw["path"] = prefix + encodeArtifactURLPath(p)
	}

	if files, ok := raw["files"].([]any); ok {
		for _, f := range files {
			if entry, ok := f.(map[string]any); ok {
				if u, ok := entry["url"].(string); ok && !isAbsoluteURL(u) {
					entry["url"] = prefix + encodeArtifactURLPath(u)
				}
			}
		}
	}

	if packages, ok := raw["packages"].(map[string]any); ok {
		for _, pkg := range packages {
			if entry, ok := pkg.(map[string]any); ok {
				if p, ok := entry["path"].(string); ok && !isAbsoluteURL(p) {
					entry["path"] = prefix + encodeArtifactURLPath(p)
				}
				if f, ok := entry["file"].(string); ok && !isAbsoluteURL(f) {
					entry["file"] = prefix + encodeArtifactURLPath(f)
				}
			}
		}
	}
}

func encodeArtifactURLPath(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	return url.PathEscape(trimmed)
}

func isAbsoluteURL(s string) bool {
	return strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")
}

func (s *Server) handlePublicArtifact(writer http.ResponseWriter, request *http.Request) {
	artifact := strings.TrimSpace(chi.URLParam(request, "artifact"))
	channel := chi.URLParam(request, "channel")
	platform := chi.URLParam(request, "platform")
	arch := chi.URLParam(request, "arch")

	if _, err := s.ota.ResolveArtifactPath(channel, platform, arch, artifact); err == nil {
		s.servePublicArtifact(writer, request, artifact)
		return
	} else if apiError, ok := err.(*ota.Error); ok && apiError.Code != ota.ErrCodeNotFound {
		writeServiceError(writer, err)
		return
	}

	if redirectURL, ok := s.ota.ResolveExternalArtifactURL(channel, platform, arch, artifact); ok {
		writer.Header().Set("Cache-Control", "public, max-age=300")
		http.Redirect(writer, request, redirectURL, http.StatusFound)
		return
	}

	updateResponse, handled, err := s.ota.TauriUpdaterRelease(channel, platform, arch, artifact)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	if handled {
		writer.Header().Set("Cache-Control", "public, max-age=60")
		if updateResponse == nil {
			writer.WriteHeader(http.StatusNoContent)
			return
		}
		writeJSON(writer, http.StatusOK, updateResponse)
		return
	}

	s.servePublicArtifact(writer, request, artifact)
}

func (s *Server) servePublicArtifact(writer http.ResponseWriter, request *http.Request, artifact string) {
	channel := chi.URLParam(request, "channel")
	platform := chi.URLParam(request, "platform")
	arch := chi.URLParam(request, "arch")

	targetPath, err := s.ota.ResolveArtifactPath(channel, platform, arch, artifact)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	file, err := os.Open(targetPath)
	if err != nil {
		writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Failed to open artifact", err.Error()))
		return
	}
	defer file.Close()

	stat, err := file.Stat()
	if err != nil {
		writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Failed to stat artifact", err.Error()))
		return
	}
	if strings.EqualFold(artifact, "latest.yml") {
		writer.Header().Set("Cache-Control", "public, max-age=60")
	} else {
		writer.Header().Set("Cache-Control", "public, max-age=86400")
	}
	writer.Header().Set("Accept-Ranges", "bytes")
	http.ServeContent(writer, request, stat.Name(), stat.ModTime(), file)
}

type parsedContentRange struct {
	Start int64
	End   int64
	Total int64
}

func parseContentRange(value string) (parsedContentRange, error) {
	matches := contentRangePattern.FindStringSubmatch(strings.TrimSpace(value))
	if len(matches) != 4 {
		return parsedContentRange{}, fmt.Errorf("expected format: bytes start-end/total")
	}
	start, err := strconv.ParseInt(matches[1], 10, 64)
	if err != nil {
		return parsedContentRange{}, fmt.Errorf("invalid start: %w", err)
	}
	end, err := strconv.ParseInt(matches[2], 10, 64)
	if err != nil {
		return parsedContentRange{}, fmt.Errorf("invalid end: %w", err)
	}
	total, err := strconv.ParseInt(matches[3], 10, 64)
	if err != nil {
		return parsedContentRange{}, fmt.Errorf("invalid total: %w", err)
	}
	if start < 0 || end < start || total <= 0 {
		return parsedContentRange{}, fmt.Errorf("invalid range values")
	}
	return parsedContentRange{
		Start: start,
		End:   end,
		Total: total,
	}, nil
}

func decodeJSONBody(request *http.Request, target any) error {
	defer request.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(request.Body, 8*1024*1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	return nil
}

func decodeLenientJSONBody(request *http.Request, target any) error {
	defer request.Body.Close()
	decoder := json.NewDecoder(io.LimitReader(request.Body, 8*1024*1024))
	if err := decoder.Decode(target); err != nil {
		return err
	}
	return nil
}

func writeServiceError(writer http.ResponseWriter, err error) {
	if apiError, ok := err.(*ota.Error); ok {
		statusCode := http.StatusInternalServerError
		switch apiError.Code {
		case ota.ErrCodeValidation, ota.ErrCodeBadRequest:
			statusCode = http.StatusBadRequest
		case ota.ErrCodeUnauthorized:
			statusCode = http.StatusUnauthorized
		case ota.ErrCodeNotFound:
			statusCode = http.StatusNotFound
		case ota.ErrCodeConflict, ota.ErrCodeOffsetMismatch:
			statusCode = http.StatusConflict
		case ota.ErrCodeChecksumFailed, ota.ErrCodeUploadIncomplete:
			statusCode = http.StatusUnprocessableEntity
		}
		writeAPIError(writer, statusCode, apiError)
		return
	}
	writeAPIError(writer, http.StatusInternalServerError, ota.NewError(ota.ErrCodeInternal, "Internal server error", err.Error()))
}

func writeAPIError(writer http.ResponseWriter, statusCode int, apiError *ota.Error) {
	writeJSON(writer, statusCode, map[string]any{
		"ok":    false,
		"error": apiError,
	})
}

func writeJSON(writer http.ResponseWriter, statusCode int, payload any) {
	writer.Header().Set("Content-Type", "application/json; charset=utf-8")
	writer.WriteHeader(statusCode)
	_ = json.NewEncoder(writer).Encode(payload)
}

func withDefault(value, fallback string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return fallback
	}
	return trimmed
}
