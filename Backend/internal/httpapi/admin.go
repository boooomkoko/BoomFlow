package httpapi

import (
	_ "embed"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"boomflow/backend/internal/ota"
)

//go:embed admin/index.html
var adminIndexHTML string

//go:embed admin/admin.css
var adminStylesCSS string

//go:embed admin/admin.js
var adminAppJS string

var renderedAdminHTML []byte

func init() {
	replacer := strings.NewReplacer(
		"/*__ADMIN_CSS__*/", adminStylesCSS,
		"/*__ADMIN_JS__*/", adminAppJS,
	)
	renderedAdminHTML = []byte(replacer.Replace(adminIndexHTML))
}

type adminArtifactDetail struct {
	Name        string `json:"name"`
	Size        int64  `json:"size"`
	DownloadURL string `json:"downloadUrl"`
}

type adminReleaseItem struct {
	*ota.ReleaseRecord
	FileDetails     []adminArtifactDetail `json:"fileDetails"`
	TotalSize       int64                 `json:"totalSize"`
	FeedURLTemplate string                `json:"feedUrlTemplate,omitempty"`
	LatestYmlURL    string                `json:"latestYmlUrl,omitempty"`
	DownloadURL     string                `json:"downloadUrl,omitempty"`
}

func (s *Server) handleAdminDashboard(writer http.ResponseWriter, _ *http.Request) {
	writer.Header().Set("Cache-Control", "no-store")
	writer.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = writer.Write(renderedAdminHTML)
}

func (s *Server) effectiveDownloadBaseURL() string {
	if trimmed := strings.TrimRight(strings.TrimSpace(s.config.DownloadBaseURL), "/"); trimmed != "" {
		return trimmed
	}
	return strings.TrimRight(strings.TrimSpace(s.config.PublicBaseURL), "/")
}

func (s *Server) buildAdminReleaseItems() ([]adminReleaseItem, int64) {
	releases := s.ota.ListReleases()
	publicBase := strings.TrimRight(strings.TrimSpace(s.config.PublicBaseURL), "/")
	downloadBase := s.effectiveDownloadBaseURL()
	items := make([]adminReleaseItem, 0, len(releases))
	var grandTotal int64

	for _, release := range releases {
		releaseDownloadBase := strings.TrimRight(strings.TrimSpace(release.DownloadBaseURL), "/")
		if releaseDownloadBase == "" {
			releaseDownloadBase = downloadBase
		}
		details := make([]adminArtifactDetail, 0, len(release.Files))
		var releaseTotal int64
		for _, name := range release.Files {
			var size int64
			if fullPath, err := s.ota.ResolveArtifactPath(release.Channel, release.Platform, release.Arch, name); err == nil {
				if stat, statErr := os.Stat(fullPath); statErr == nil && !stat.IsDir() {
					size = stat.Size()
				}
			}
			if size == 0 && release.FileSizes != nil {
				if recordedSize, ok := release.FileSizes[name]; ok && recordedSize > 0 {
					size = recordedSize
				}
			}
			releaseTotal += size
			details = append(details, adminArtifactDetail{
				Name: name,
				Size: size,
				DownloadURL: fmt.Sprintf(
					"%s/ota/%s/%s/%s/%s",
					releaseDownloadBase,
					release.Channel,
					release.Platform,
					release.Arch,
					encodeArtifactURLPath(name),
				),
			})
		}
		grandTotal += releaseTotal

		item := adminReleaseItem{
			ReleaseRecord: release,
			FileDetails:   details,
			TotalSize:     releaseTotal,
		}
		if release.Kind == ota.ReleaseKindApp {
			item.FeedURLTemplate = fmt.Sprintf(
				"%s/ota/%s/%s/%s/{currentVersion}",
				publicBase,
				release.Channel,
				release.Platform,
				release.Arch,
			)
			if release.UpdaterArtifact != "" {
				item.DownloadURL = fmt.Sprintf(
					"%s/ota/%s/%s/%s/%s",
					releaseDownloadBase,
					release.Channel,
					release.Platform,
					release.Arch,
					encodeArtifactURLPath(release.UpdaterArtifact),
				)
			}
		} else {
			item.LatestYmlURL = fmt.Sprintf(
				"%s/ota/%s/%s/%s/latest.yml",
				publicBase,
				release.Channel,
				release.Platform,
				release.Arch,
			)
		}
		items = append(items, item)
	}

	return items, grandTotal
}

func (s *Server) handleAdminInfo(writer http.ResponseWriter, _ *http.Request) {
	items, totalBytes := s.buildAdminReleaseItems()
	writeJSON(writer, http.StatusOK, map[string]any{
		"publicBaseUrl":         strings.TrimRight(strings.TrimSpace(s.config.PublicBaseURL), "/"),
		"downloadBaseUrl":       s.effectiveDownloadBaseURL(),
		"githubRepo":            s.defaultGitHubRepo(),
		"githubProxyPrefix":     strings.TrimSpace(s.config.GitHubProxyPrefix),
		"githubTokenConfigured": strings.TrimSpace(s.config.GitHubToken) != "",
		"chunkSize":             s.config.ChunkSize,
		"maxUploadSize":         s.config.MaxUploadSize,
		"releaseCount":          len(items),
		"totalArtifactBytes":    totalBytes,
		"pendingUploadCount":    s.ota.PendingUploadCount(),
		"serverTime":            time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleListReleases(writer http.ResponseWriter, _ *http.Request) {
	items, totalBytes := s.buildAdminReleaseItems()
	writeJSON(writer, http.StatusOK, map[string]any{
		"releases":           items,
		"totalArtifactBytes": totalBytes,
	})
}

func (s *Server) handleTelemetrySummary(writer http.ResponseWriter, _ *http.Request) {
	writeJSON(writer, http.StatusOK, s.ota.TelemetrySummary())
}

type updateVersionRequest struct {
	Channel    string `json:"channel"`
	Platform   string `json:"platform"`
	Arch       string `json:"arch"`
	NewVersion string `json:"newVersion"`
}

type updateNotesRequest struct {
	Channel  string `json:"channel"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	Notes    string `json:"notes"`
}

type deleteReleaseRequest struct {
	Channel  string `json:"channel"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
}

func (s *Server) handleDeleteRelease(writer http.ResponseWriter, request *http.Request) {
	var body deleteReleaseRequest
	if err := decodeJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}
	if err := s.ota.DeleteRelease(body.Channel, body.Platform, body.Arch); err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUpdateReleaseVersion(writer http.ResponseWriter, request *http.Request) {
	var body updateVersionRequest
	if err := decodeJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}
	release, err := s.ota.UpdateReleaseVersion(body.Channel, body.Platform, body.Arch, body.NewVersion)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, release)
}

func (s *Server) handleUpdateReleaseNotes(writer http.ResponseWriter, request *http.Request) {
	var body updateNotesRequest
	if err := decodeJSONBody(request, &body); err != nil {
		writeAPIError(writer, http.StatusBadRequest, ota.NewError(ota.ErrCodeBadRequest, "Invalid request body", err.Error()))
		return
	}
	release, err := s.ota.UpdateReleaseNotes(body.Channel, body.Platform, body.Arch, body.Notes)
	if err != nil {
		writeServiceError(writer, err)
		return
	}
	writeJSON(writer, http.StatusOK, release)
}
