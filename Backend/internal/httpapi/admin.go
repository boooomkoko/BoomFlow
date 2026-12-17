package httpapi

import (
	"context"
	_ "embed"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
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
	FileDetails              []adminArtifactDetail `json:"fileDetails"`
	TotalSize                int64                 `json:"totalSize"`
	LocalFileCount           int                   `json:"localFileCount"`
	ExternalCDN              bool                  `json:"externalCdn"`
	EffectiveDownloadBaseURL string                `json:"effectiveDownloadBaseUrl,omitempty"`
	FeedURLTemplate          string                `json:"feedUrlTemplate,omitempty"`
	LatestYmlURL             string                `json:"latestYmlUrl,omitempty"`
	DownloadURL              string                `json:"downloadUrl,omitempty"`
}

type adminReleaseSummary struct {
	totalBytes      int64
	localBytes      int64
	cdnBytes        int64
	cdnReleaseCount int
	cdnDomains      []string
}

type adminCDNCheckItem struct {
	Channel         string `json:"channel"`
	Platform        string `json:"platform"`
	Arch            string `json:"arch"`
	Version         string `json:"version"`
	Artifact        string `json:"artifact"`
	DownloadBaseURL string `json:"downloadBaseUrl"`
	URL             string `json:"url"`
	OK              bool   `json:"ok"`
	StatusCode      int    `json:"statusCode"`
	ExpectedSize    int64  `json:"expectedSize"`
	ActualSize      int64  `json:"actualSize"`
	SizeMatch       bool   `json:"sizeMatch"`
	LatencyMs       int64  `json:"latencyMs"`
	CacheStatus     string `json:"cacheStatus,omitempty"`
	Server          string `json:"server,omitempty"`
	Error           string `json:"error,omitempty"`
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

func isExternalCDNBase(publicBase, downloadBase string) bool {
	pub := strings.TrimRight(strings.TrimSpace(publicBase), "/")
	dl := strings.TrimRight(strings.TrimSpace(downloadBase), "/")
	return dl != "" && !strings.EqualFold(dl, pub)
}

func (s *Server) buildAdminReleaseItems() ([]adminReleaseItem, adminReleaseSummary) {
	releases := s.ota.ListReleases()
	publicBase := strings.TrimRight(strings.TrimSpace(s.config.PublicBaseURL), "/")
	downloadBase := s.effectiveDownloadBaseURL()
	items := make([]adminReleaseItem, 0, len(releases))
	summary := adminReleaseSummary{}
	cdnDomainSet := make(map[string]struct{})
	if isExternalCDNBase(publicBase, downloadBase) {
		cdnDomainSet[downloadBase] = struct{}{}
	}

	for _, release := range releases {
		releaseDownloadBase := strings.TrimRight(strings.TrimSpace(release.DownloadBaseURL), "/")
		if releaseDownloadBase == "" {
			releaseDownloadBase = downloadBase
		}
		externalCDN := isExternalCDNBase(publicBase, releaseDownloadBase)
		if externalCDN {
			summary.cdnReleaseCount++
			cdnDomainSet[releaseDownloadBase] = struct{}{}
		}

		details := make([]adminArtifactDetail, 0, len(release.Files))
		var releaseTotal int64
		var localFileCount int
		for _, name := range release.Files {
			var size int64
			hasLocalFile := false
			if fullPath, err := s.ota.ResolveArtifactPath(release.Channel, release.Platform, release.Arch, name); err == nil {
				if stat, statErr := os.Stat(fullPath); statErr == nil && !stat.IsDir() {
					size = stat.Size()
					hasLocalFile = true
					localFileCount++
					summary.localBytes += size
				}
			}
			if !hasLocalFile && release.FileSizes != nil {
				if recordedSize, ok := release.FileSizes[name]; ok && recordedSize > 0 {
					size = recordedSize
				}
			}
			if externalCDN {
				summary.cdnBytes += size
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
		summary.totalBytes += releaseTotal

		item := adminReleaseItem{
			ReleaseRecord:            release,
			FileDetails:              details,
			TotalSize:                releaseTotal,
			LocalFileCount:           localFileCount,
			ExternalCDN:              externalCDN,
			EffectiveDownloadBaseURL: releaseDownloadBase,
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

	cdnDomains := make([]string, 0, len(cdnDomainSet))
	for domain := range cdnDomainSet {
		cdnDomains = append(cdnDomains, domain)
	}
	sort.Strings(cdnDomains)
	summary.cdnDomains = cdnDomains

	return items, summary
}

func (s *Server) handleAdminInfo(writer http.ResponseWriter, _ *http.Request) {
	items, summary := s.buildAdminReleaseItems()
	writeJSON(writer, http.StatusOK, map[string]any{
		"publicBaseUrl":         strings.TrimRight(strings.TrimSpace(s.config.PublicBaseURL), "/"),
		"downloadBaseUrl":       s.effectiveDownloadBaseURL(),
		"githubRepo":            s.defaultGitHubRepo(),
		"githubProxyPrefix":     strings.TrimSpace(s.config.GitHubProxyPrefix),
		"githubTokenConfigured": strings.TrimSpace(s.config.GitHubToken) != "",
		"chunkSize":             s.config.ChunkSize,
		"maxUploadSize":         s.config.MaxUploadSize,
		"releaseCount":          len(items),
		"cdnReleaseCount":       summary.cdnReleaseCount,
		"cdnDomains":            summary.cdnDomains,
		"totalArtifactBytes":    summary.totalBytes,
		"localArtifactBytes":    summary.localBytes,
		"cdnArtifactBytes":      summary.cdnBytes,
		"pendingUploadCount":    s.ota.PendingUploadCount(),
		"serverTime":            time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleListReleases(writer http.ResponseWriter, _ *http.Request) {
	items, summary := s.buildAdminReleaseItems()
	writeJSON(writer, http.StatusOK, map[string]any{
		"releases":           items,
		"totalArtifactBytes": summary.totalBytes,
		"localArtifactBytes": summary.localBytes,
		"cdnArtifactBytes":   summary.cdnBytes,
		"cdnReleaseCount":    summary.cdnReleaseCount,
		"cdnDomains":         summary.cdnDomains,
	})
}

func (s *Server) cdnHTTPClient() *http.Client {
	if s.cdnClient != nil {
		return s.cdnClient
	}
	return &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(_ *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return fmt.Errorf("too many redirects")
			}
			return nil
		},
	}
}

func primaryReleaseArtifact(item adminReleaseItem) (string, int64) {
	if item.UpdaterArtifact != "" {
		for _, detail := range item.FileDetails {
			if strings.EqualFold(detail.Name, item.UpdaterArtifact) {
				return detail.Name, detail.Size
			}
		}
		return item.UpdaterArtifact, 0
	}
	for _, detail := range item.FileDetails {
		if strings.EqualFold(detail.Name, "latest.yml") {
			return detail.Name, detail.Size
		}
	}
	if len(item.FileDetails) > 0 {
		return item.FileDetails[0].Name, item.FileDetails[0].Size
	}
	if len(item.Files) > 0 {
		return item.Files[0], 0
	}
	return "", 0
}

func firstNonEmptyHeader(headers http.Header, names ...string) string {
	for _, name := range names {
		if val := strings.TrimSpace(headers.Get(name)); val != "" {
			return val
		}
	}
	return ""
}

func (s *Server) handleAdminCDNCheck(writer http.ResponseWriter, request *http.Request) {
	filterCh := strings.TrimSpace(request.URL.Query().Get("channel"))
	filterPl := strings.TrimSpace(request.URL.Query().Get("platform"))
	filterAr := strings.TrimSpace(request.URL.Query().Get("arch"))
	hasFilter := filterCh != "" || filterPl != "" || filterAr != ""

	items, _ := s.buildAdminReleaseItems()
	targets := make([]adminReleaseItem, 0, len(items))
	for _, item := range items {
		if hasFilter {
			if filterCh != "" && !strings.EqualFold(item.Channel, filterCh) {
				continue
			}
			if filterPl != "" && !strings.EqualFold(item.Platform, filterPl) {
				continue
			}
			if filterAr != "" && !strings.EqualFold(item.Arch, filterAr) {
				continue
			}
			targets = append(targets, item)
			continue
		}
		if item.ExternalCDN {
			targets = append(targets, item)
		}
	}

	results := make([]adminCDNCheckItem, len(targets))
	client := s.cdnHTTPClient()

	var wg sync.WaitGroup
	for idx, item := range targets {
		wg.Add(1)
		go func(i int, rel adminReleaseItem) {
			defer wg.Done()
			artifact, expectedSize := primaryReleaseArtifact(rel)
			entry := adminCDNCheckItem{
				Channel:         rel.Channel,
				Platform:        rel.Platform,
				Arch:            rel.Arch,
				Version:         rel.Version,
				Artifact:        artifact,
				DownloadBaseURL: rel.EffectiveDownloadBaseURL,
				ExpectedSize:    expectedSize,
				ActualSize:      -1,
			}
			if artifact == "" || rel.EffectiveDownloadBaseURL == "" {
				entry.Error = "缺少可探测的产物或下载域名"
				results[i] = entry
				return
			}
			targetURL := fmt.Sprintf(
				"%s/ota/%s/%s/%s/%s",
				rel.EffectiveDownloadBaseURL,
				rel.Channel,
				rel.Platform,
				rel.Arch,
				encodeArtifactURLPath(artifact),
			)
			entry.URL = targetURL

			ctx, cancel := context.WithTimeout(request.Context(), 10*time.Second)
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, http.MethodHead, targetURL, nil)
			if err != nil {
				entry.Error = err.Error()
				results[i] = entry
				return
			}
			req.Header.Set("User-Agent", "BoomFlow-OTA-Admin/1.0")

			started := time.Now()
			resp, err := client.Do(req)
			entry.LatencyMs = time.Since(started).Milliseconds()
			if entry.LatencyMs < 1 {
				entry.LatencyMs = 1
			}
			if err != nil {
				entry.Error = err.Error()
				results[i] = entry
				return
			}
			_ = resp.Body.Close()

			entry.StatusCode = resp.StatusCode
			entry.ActualSize = resp.ContentLength
			entry.CacheStatus = firstNonEmptyHeader(resp.Header, "X-Cache-Lookup", "X-Cache", "CF-Cache-Status", "X-Cache-Status")
			entry.Server = strings.TrimSpace(resp.Header.Get("Server"))
			entry.SizeMatch = expectedSize <= 0 || resp.ContentLength <= 0 || resp.ContentLength == expectedSize
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				if entry.SizeMatch {
					entry.OK = true
				} else {
					entry.Error = fmt.Sprintf("文件大小不一致（预期 %d，CDN 返回 %d）", expectedSize, resp.ContentLength)
				}
			} else {
				entry.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
			}
			results[i] = entry
		}(idx, item)
	}
	wg.Wait()

	healthy := 0
	for _, r := range results {
		if r.OK {
			healthy++
		}
	}

	writeJSON(writer, http.StatusOK, map[string]any{
		"checkedAt": time.Now().UTC().Format(time.RFC3339),
		"total":     len(results),
		"healthy":   healthy,
		"items":     results,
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
