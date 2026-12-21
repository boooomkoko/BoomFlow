package ota

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/mod/semver"
	"gopkg.in/yaml.v3"
)

var (
	identifierPattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	versionPattern          = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$`)
	sha256Pattern           = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)
	telemetryIDPattern      = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,128}$`)
	winFeatureUpdatePattern = regexp.MustCompile(`\b(2[0-9]H[12]|1[5-9]0[39]|2004)\b`)
	winBuildNumberPattern   = regexp.MustCompile(`\b(\d{4,5})\b`)
)

type uploadsState struct {
	Uploads []*UploadRecord `json:"uploads"`
}

type releasesState struct {
	Releases []*ReleaseRecord `json:"releases"`
}

type telemetryState struct {
	Clients []*TelemetryClientRecord `json:"clients"`
}

type latestYML struct {
	Version string `yaml:"version"`
	Path    string `yaml:"path"`
	Files   []struct {
		URL string `yaml:"url"`
	} `yaml:"files"`
	Packages map[string]struct {
		Path string `yaml:"path"`
		File string `yaml:"file"`
	} `yaml:"packages"`
}

type releasePlan struct {
	kind             string
	stageFiles       []string
	updaterArtifact  string
	updaterSignature string
}

type updaterArtifactPair struct {
	artifactName  string
	signatureName string
	signature     string
}

type Service struct {
	mu     sync.Mutex
	config ServiceConfig

	uploadsByID   map[string]*UploadRecord
	releasesByKey map[string]*ReleaseRecord
	telemetryByID map[string]*TelemetryClientRecord
	wechatGroupQR *WeChatGroupQRRecord
}

func NewService(cfg ServiceConfig) (*Service, error) {
	if strings.TrimSpace(cfg.DataDir) == "" {
		return nil, NewError(ErrCodeValidation, "DataDir is required", "")
	}
	if cfg.ChunkSize <= 0 {
		return nil, NewError(ErrCodeValidation, "ChunkSize must be greater than 0", "")
	}
	if cfg.MaxUploadSize <= 0 {
		return nil, NewError(ErrCodeValidation, "MaxUploadSize must be greater than 0", "")
	}

	service := &Service{
		config:        cfg,
		uploadsByID:   make(map[string]*UploadRecord),
		releasesByKey: make(map[string]*ReleaseRecord),
		telemetryByID: make(map[string]*TelemetryClientRecord),
	}

	if err := service.ensureLayout(); err != nil {
		return nil, err
	}
	if err := service.loadState(); err != nil {
		return nil, err
	}
	return service, nil
}

func (s *Service) InitUpload(request InitUploadRequest) (*InitUploadResponse, error) {
	request.Channel = normalizeIdentifier(request.Channel)
	request.Platform = normalizeIdentifier(request.Platform)
	request.Arch = normalizeIdentifier(request.Arch)
	request.Version = strings.TrimSpace(request.Version)
	request.Filename = sanitizeFilename(request.Filename)
	request.SHA256 = strings.ToLower(strings.TrimSpace(request.SHA256))

	if request.Channel == "" || !identifierPattern.MatchString(request.Channel) {
		return nil, NewError(ErrCodeValidation, "Invalid channel", request.Channel)
	}
	if request.Platform == "" || !identifierPattern.MatchString(request.Platform) {
		return nil, NewError(ErrCodeValidation, "Invalid platform", request.Platform)
	}
	if request.Arch == "" || !identifierPattern.MatchString(request.Arch) {
		return nil, NewError(ErrCodeValidation, "Invalid arch", request.Arch)
	}
	if request.Version == "" || !versionPattern.MatchString(request.Version) {
		return nil, NewError(ErrCodeValidation, "Invalid version", request.Version)
	}
	if request.Filename == "" {
		return nil, NewError(ErrCodeValidation, "Filename is required", "")
	}
	if request.Size <= 0 {
		return nil, NewError(ErrCodeValidation, "Size must be greater than 0", "")
	}
	if request.Size > s.config.MaxUploadSize {
		return nil, NewError(
			ErrCodeValidation,
			"File size exceeds OTA_MAX_UPLOAD_SIZE",
			fmt.Sprintf("%d > %d", request.Size, s.config.MaxUploadSize),
		)
	}
	if !sha256Pattern.MatchString(request.SHA256) {
		return nil, NewError(ErrCodeValidation, "Invalid sha256", request.SHA256)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	uploadID, err := createUploadID()
	if err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to create upload ID", err.Error())
	}
	tempPath := filepath.Join(s.stagingDir(), fmt.Sprintf("%s.part", uploadID))
	now := time.Now().UTC()

	record := &UploadRecord{
		ID:        uploadID,
		Channel:   request.Channel,
		Platform:  request.Platform,
		Arch:      request.Arch,
		Version:   request.Version,
		Filename:  request.Filename,
		Size:      request.Size,
		SHA256:    request.SHA256,
		Offset:    0,
		TempPath:  tempPath,
		CreatedAt: now,
		UpdatedAt: now,
	}

	if err := os.WriteFile(tempPath, nil, 0o644); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to create upload staging file", err.Error())
	}
	s.uploadsByID[uploadID] = record
	if err := s.persistUploadsLocked(); err != nil {
		delete(s.uploadsByID, uploadID)
		_ = os.Remove(tempPath)
		return nil, err
	}

	return &InitUploadResponse{
		UploadID:  uploadID,
		ChunkSize: s.config.ChunkSize,
		Offset:    0,
	}, nil
}

func (s *Service) UploadChunk(request UploadChunkRequest) (*UploadChunkResponse, error) {
	request.ChunkSHA256 = strings.ToLower(strings.TrimSpace(request.ChunkSHA256))
	if request.UploadID == "" {
		return nil, NewError(ErrCodeValidation, "uploadId is required", "")
	}
	if request.Start < 0 || request.End < request.Start || request.Total <= 0 || request.End >= request.Total {
		return nil, NewError(ErrCodeValidation, "Invalid content range", "")
	}
	expectedLen := request.End - request.Start + 1
	if expectedLen != int64(len(request.Data)) {
		return nil, NewError(ErrCodeValidation, "Content range does not match body length", "")
	}
	if int64(len(request.Data)) > s.config.ChunkSize {
		return nil, NewError(ErrCodeValidation, "Chunk exceeds OTA_CHUNK_SIZE", "")
	}
	if request.ChunkSHA256 == "" || !sha256Pattern.MatchString(request.ChunkSHA256) {
		return nil, NewError(ErrCodeValidation, "Invalid X-Chunk-SHA256 header", "")
	}
	chunkSHA := sha256.Sum256(request.Data)
	if hex.EncodeToString(chunkSHA[:]) != request.ChunkSHA256 {
		return nil, NewError(ErrCodeChecksumFailed, "Chunk checksum mismatch", "")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	record, ok := s.uploadsByID[request.UploadID]
	if !ok {
		return nil, NewError(ErrCodeNotFound, "Upload not found", request.UploadID)
	}
	if record.CompletedAt != nil {
		return nil, NewError(ErrCodeConflict, "Upload is already completed", request.UploadID)
	}
	if record.Size != request.Total {
		return nil, NewError(
			ErrCodeValidation,
			"Total size mismatch",
			fmt.Sprintf("%d != %d", request.Total, record.Size),
		)
	}
	if request.Start != record.Offset {
		return nil, NewError(
			ErrCodeOffsetMismatch,
			"Chunk start does not match current upload offset",
			fmt.Sprintf("expected=%d, actual=%d", record.Offset, request.Start),
		)
	}
	if request.End >= record.Size {
		return nil, NewError(ErrCodeValidation, "Chunk end exceeds file size", "")
	}

	file, err := os.OpenFile(record.TempPath, os.O_WRONLY, 0o644)
	if err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to open upload staging file", err.Error())
	}
	defer file.Close()

	if _, err := file.WriteAt(request.Data, request.Start); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to write upload chunk", err.Error())
	}

	record.Offset += int64(len(request.Data))
	record.UpdatedAt = time.Now().UTC()
	if err := s.persistUploadsLocked(); err != nil {
		return nil, err
	}

	return &UploadChunkResponse{Offset: record.Offset}, nil
}

func (s *Service) CompleteUpload(uploadID string) (*CompleteUploadResponse, error) {
	uploadID = strings.TrimSpace(uploadID)
	if uploadID == "" {
		return nil, NewError(ErrCodeValidation, "uploadId is required", "")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	record, ok := s.uploadsByID[uploadID]
	if !ok {
		return nil, NewError(ErrCodeNotFound, "Upload not found", uploadID)
	}
	if record.CompletedAt != nil {
		return &CompleteUploadResponse{
			UploadID: uploadID,
			Offset:   record.Offset,
			Complete: true,
		}, nil
	}
	if record.Offset != record.Size {
		return nil, NewError(
			ErrCodeUploadIncomplete,
			"Upload is incomplete",
			fmt.Sprintf("offset=%d,size=%d", record.Offset, record.Size),
		)
	}
	actualSHA, err := fileSHA256(record.TempPath)
	if err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to calculate file checksum", err.Error())
	}
	if actualSHA != record.SHA256 {
		return nil, NewError(
			ErrCodeChecksumFailed,
			"File checksum mismatch",
			fmt.Sprintf("expected=%s, actual=%s", record.SHA256, actualSHA),
		)
	}

	now := time.Now().UTC()
	record.CompletedAt = &now
	record.UpdatedAt = now
	if err := s.persistUploadsLocked(); err != nil {
		return nil, err
	}

	return &CompleteUploadResponse{
		UploadID: uploadID,
		Offset:   record.Offset,
		Complete: true,
	}, nil
}

func (s *Service) PublishRelease(request PublishReleaseRequest) (*ReleaseRecord, error) {
	request.Channel = normalizeIdentifier(request.Channel)
	request.Platform = normalizeIdentifier(request.Platform)
	request.Arch = normalizeIdentifier(request.Arch)
	request.Version = strings.TrimSpace(request.Version)

	if request.Channel == "" || !identifierPattern.MatchString(request.Channel) {
		return nil, NewError(ErrCodeValidation, "Invalid channel", request.Channel)
	}
	if request.Platform == "" || !identifierPattern.MatchString(request.Platform) {
		return nil, NewError(ErrCodeValidation, "Invalid platform", request.Platform)
	}
	if request.Arch == "" || !identifierPattern.MatchString(request.Arch) {
		return nil, NewError(ErrCodeValidation, "Invalid arch", request.Arch)
	}
	if request.Version == "" || !versionPattern.MatchString(request.Version) {
		return nil, NewError(ErrCodeValidation, "Invalid version", request.Version)
	}
	if len(request.UploadIDs) == 0 && len(request.ExternalArtifacts) == 0 {
		return nil, NewError(ErrCodeValidation, "uploadIds or externalArtifacts is required", "")
	}
	if len(request.UploadIDs) > 0 && len(request.ExternalArtifacts) > 0 {
		return nil, NewError(ErrCodeValidation, "Provide either uploadIds or externalArtifacts, not both", "")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if len(request.ExternalArtifacts) > 0 {
		return s.publishExternalReleaseLocked(request)
	}

	uploadRecords := make([]*UploadRecord, 0, len(request.UploadIDs))
	filesByName := make(map[string]*UploadRecord, len(request.UploadIDs))
	for _, uploadID := range request.UploadIDs {
		id := strings.TrimSpace(uploadID)
		record, ok := s.uploadsByID[id]
		if !ok {
			return nil, NewError(ErrCodeNotFound, "Upload not found", id)
		}
		if record.CompletedAt == nil {
			return nil, NewError(ErrCodeUploadIncomplete, "Upload is not completed", id)
		}
		if record.Channel != request.Channel || record.Platform != request.Platform || record.Arch != request.Arch {
			return nil, NewError(ErrCodeValidation, "Upload target mismatch", id)
		}
		if record.Version != request.Version {
			return nil, NewError(ErrCodeValidation, "Upload version mismatch", id)
		}
		lowerName := strings.ToLower(record.Filename)
		if _, exists := filesByName[lowerName]; exists {
			return nil, NewError(ErrCodeValidation, "Duplicate filename in uploadIds", record.Filename)
		}
		uploadRecords = append(uploadRecords, record)
		filesByName[lowerName] = record
	}

	plan, err := buildReleasePlan(uploadRecords, filesByName)
	if err != nil {
		return nil, err
	}

	stageDir := filepath.Join(s.liveRoot(), fmt.Sprintf(".staging-%d", time.Now().UnixNano()))
	if err := os.MkdirAll(stageDir, 0o755); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to create staging release directory", err.Error())
	}
	cleanupStageDir := true
	defer func() {
		if cleanupStageDir {
			_ = os.RemoveAll(stageDir)
		}
	}()

	for _, filename := range plan.stageFiles {
		record := filesByName[strings.ToLower(filename)]
		if err := copyFile(record.TempPath, filepath.Join(stageDir, filename)); err != nil {
			return nil, NewError(ErrCodeInternal, "Failed to stage release artifact", err.Error())
		}
	}

	targetDir := filepath.Join(s.liveRoot(), request.Channel, request.Platform, request.Arch)
	if err := os.MkdirAll(filepath.Dir(targetDir), 0o755); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to create live directory", err.Error())
	}
	backupDir := fmt.Sprintf("%s.bak-%d", targetDir, time.Now().UnixNano())
	targetExists := pathExists(targetDir)
	if targetExists {
		if err := os.Rename(targetDir, backupDir); err != nil {
			return nil, NewError(ErrCodeInternal, "Failed to rotate previous live release", err.Error())
		}
	}

	if err := os.Rename(stageDir, targetDir); err != nil {
		if targetExists {
			_ = os.Rename(backupDir, targetDir)
		}
		return nil, NewError(ErrCodeInternal, "Failed to move staged release into live directory", err.Error())
	}
	cleanupStageDir = false

	sortedFiles := append([]string(nil), plan.stageFiles...)
	sort.Strings(sortedFiles)
	releaseKey := s.releaseKey(request.Channel, request.Platform, request.Arch)
	previousRelease := s.releasesByKey[releaseKey]
	release := &ReleaseRecord{
		Kind:             plan.kind,
		Channel:          request.Channel,
		Platform:         request.Platform,
		Arch:             request.Arch,
		Version:          request.Version,
		Files:            sortedFiles,
		Notes:            strings.TrimSpace(request.Notes),
		UpdaterArtifact:  plan.updaterArtifact,
		UpdaterSignature: plan.updaterSignature,
		PublishedAt:      time.Now().UTC(),
	}
	s.releasesByKey[releaseKey] = release
	if err := s.persistReleasesLocked(); err != nil {
		// Rollback: restore previous metadata and live directory.
		if previousRelease != nil {
			s.releasesByKey[releaseKey] = previousRelease
		} else {
			delete(s.releasesByKey, releaseKey)
		}
		if targetExists {
			if renameErr := os.Rename(targetDir, stageDir); renameErr != nil {
				log.Printf("[ota] rollback: failed to move targetDir back to stageDir: %v", renameErr)
			}
			if renameErr := os.Rename(backupDir, targetDir); renameErr != nil {
				log.Printf("[ota] rollback: failed to restore backupDir to targetDir: %v", renameErr)
			}
		} else {
			if removeErr := os.RemoveAll(targetDir); removeErr != nil {
				log.Printf("[ota] rollback: failed to remove targetDir: %v", removeErr)
			}
		}
		return nil, err
	}

	if targetExists {
		_ = os.RemoveAll(backupDir)
	}

	s.deleteCompletedUploadsLocked()
	_ = s.persistUploadsLocked()

	return cloneReleaseRecord(release), nil
}

func (s *Service) LatestRelease(channel, platform, arch string) (*LatestReleaseResponse, bool) {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)
	if channel == "" || platform == "" || arch == "" {
		return nil, false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	release, ok := s.releasesByKey[s.releaseKey(channel, platform, arch)]
	if !ok {
		return nil, false
	}
	baseURL := strings.TrimRight(s.config.PublicBaseURL, "/")
	response := &LatestReleaseResponse{
		Kind:        release.Kind,
		Channel:     release.Channel,
		Platform:    release.Platform,
		Arch:        release.Arch,
		Version:     release.Version,
		PublishedAt: release.PublishedAt,
		Files:       append([]string(nil), release.Files...),
	}
	if release.Kind == ReleaseKindApp {
		response.FeedURLTemplate = fmt.Sprintf(
			"%s/ota/%s/%s/%s/{currentVersion}",
			baseURL,
			release.Channel,
			release.Platform,
			release.Arch,
		)
	} else {
		response.LatestYmlURL = fmt.Sprintf(
			"%s/ota/%s/%s/%s/latest.yml",
			baseURL,
			release.Channel,
			release.Platform,
			release.Arch,
		)
	}
	return response, true
}

func (s *Service) TauriUpdaterRelease(channel, platform, arch, currentVersion string) (*TauriUpdateResponse, bool, error) {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)
	currentVersion = strings.TrimSpace(currentVersion)
	if channel == "" || platform == "" || arch == "" {
		return nil, false, nil
	}
	if currentVersion == "" || !versionPattern.MatchString(currentVersion) {
		return nil, false, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	release, ok := s.releasesByKey[s.releaseKey(channel, platform, arch)]
	if !ok || release.Kind != ReleaseKindApp {
		return nil, false, nil
	}
	if compareVersions(currentVersion, release.Version) >= 0 {
		return nil, true, nil
	}
	if release.UpdaterArtifact == "" || strings.TrimSpace(release.UpdaterSignature) == "" {
		return nil, false, NewError(ErrCodeInternal, "Updater release is missing artifact metadata", release.Version)
	}

	baseURL := strings.TrimRight(strings.TrimSpace(release.DownloadBaseURL), "/")
	if baseURL == "" {
		baseURL = strings.TrimRight(s.downloadBaseURL(), "/")
	}
	response := &TauriUpdateResponse{
		Version:   release.Version,
		URL:       artifactDownloadURL(baseURL, release.Channel, release.Platform, release.Arch, release.UpdaterArtifact),
		Signature: strings.TrimSpace(release.UpdaterSignature),
		Notes:     release.Notes,
		PubDate:   release.PublishedAt.UTC().Format(time.RFC3339),
	}
	return response, true, nil
}

func (s *Service) ResolveExternalArtifactURL(channel, platform, arch, artifact string) (string, bool) {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)
	artifact = sanitizeFilename(artifact)
	if channel == "" || platform == "" || arch == "" || artifact == "" {
		return "", false
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	release, ok := s.releasesByKey[s.releaseKey(channel, platform, arch)]
	if !ok {
		return "", false
	}
	baseURL := strings.TrimRight(strings.TrimSpace(release.DownloadBaseURL), "/")
	if baseURL == "" {
		return "", false
	}
	for _, name := range release.Files {
		if strings.EqualFold(name, artifact) {
			return artifactDownloadURL(baseURL, release.Channel, release.Platform, release.Arch, name), true
		}
	}
	return "", false
}

func (s *Service) publishExternalReleaseLocked(request PublishReleaseRequest) (*ReleaseRecord, error) {
	downloadBase := strings.TrimRight(strings.TrimSpace(request.DownloadBaseURL), "/")
	if downloadBase == "" {
		downloadBase = strings.TrimRight(strings.TrimSpace(s.config.DownloadBaseURL), "/")
	}
	parsedURL, parseErr := url.Parse(downloadBase)
	if parseErr != nil || parsedURL == nil || parsedURL.Host == "" || (parsedURL.Scheme != "http" && parsedURL.Scheme != "https") {
		return nil, NewError(ErrCodeValidation, "Valid downloadBaseUrl (http/https) is required for externalArtifacts", downloadBase)
	}

	signature := strings.TrimSpace(request.UpdaterSignature)
	if signature == "" {
		return nil, NewError(ErrCodeValidation, "updaterSignature is required for externalArtifacts", "")
	}

	seen := make(map[string]struct{}, len(request.ExternalArtifacts))
	files := make([]string, 0, len(request.ExternalArtifacts))
	fileSizes := make(map[string]int64, len(request.ExternalArtifacts))
	nonSigCandidates := make([]string, 0, len(request.ExternalArtifacts))

	for _, item := range request.ExternalArtifacts {
		name := sanitizeFilename(item.Filename)
		if name == "" || name != strings.TrimSpace(item.Filename) {
			return nil, NewError(ErrCodeValidation, "Invalid external artifact filename", item.Filename)
		}
		if item.Size < 0 {
			return nil, NewError(ErrCodeValidation, "Invalid external artifact size", name)
		}
		lower := strings.ToLower(name)
		if _, dup := seen[lower]; dup {
			return nil, NewError(ErrCodeValidation, "Duplicate filename in externalArtifacts", name)
		}
		seen[lower] = struct{}{}
		files = append(files, name)
		if item.Size > 0 {
			fileSizes[name] = item.Size
		}
		if !strings.HasSuffix(lower, ".sig") {
			nonSigCandidates = append(nonSigCandidates, name)
		}
	}

	updaterArtifact := sanitizeFilename(request.UpdaterArtifact)
	if updaterArtifact != "" {
		if _, exists := seen[strings.ToLower(updaterArtifact)]; !exists {
			return nil, NewError(ErrCodeValidation, "updaterArtifact must appear in externalArtifacts", updaterArtifact)
		}
	} else {
		if len(nonSigCandidates) == 0 {
			return nil, NewError(ErrCodeValidation, "Missing non-signature installer artifact in externalArtifacts", "")
		}
		sort.Slice(nonSigCandidates, func(i, j int) bool {
			lp := updaterArtifactPriority(nonSigCandidates[i])
			rp := updaterArtifactPriority(nonSigCandidates[j])
			if lp != rp {
				return lp < rp
			}
			return strings.ToLower(nonSigCandidates[i]) < strings.ToLower(nonSigCandidates[j])
		})
		updaterArtifact = nonSigCandidates[0]
	}

	sort.Strings(files)
	if len(fileSizes) == 0 {
		fileSizes = nil
	}

	releaseKey := s.releaseKey(request.Channel, request.Platform, request.Arch)
	previousRelease := s.releasesByKey[releaseKey]
	release := &ReleaseRecord{
		Kind:             ReleaseKindApp,
		Channel:          request.Channel,
		Platform:         request.Platform,
		Arch:             request.Arch,
		Version:          request.Version,
		Files:            files,
		FileSizes:        fileSizes,
		DownloadBaseURL:  downloadBase,
		Notes:            strings.TrimSpace(request.Notes),
		UpdaterArtifact:  updaterArtifact,
		UpdaterSignature: signature,
		PublishedAt:      time.Now().UTC(),
	}
	s.releasesByKey[releaseKey] = release
	if err := s.persistReleasesLocked(); err != nil {
		if previousRelease != nil {
			s.releasesByKey[releaseKey] = previousRelease
		} else {
			delete(s.releasesByKey, releaseKey)
		}
		return nil, err
	}

	// Clean up any stale local live artifacts for this target since binaries now live on external CDN.
	targetDir := filepath.Join(s.liveRoot(), request.Channel, request.Platform, request.Arch)
	if pathExists(targetDir) {
		_ = os.RemoveAll(targetDir)
	}

	return cloneReleaseRecord(release), nil
}

func (s *Service) ListReleases() []*ReleaseRecord {
	s.mu.Lock()
	defer s.mu.Unlock()

	releases := make([]*ReleaseRecord, 0, len(s.releasesByKey))
	for _, record := range s.releasesByKey {
		releases = append(releases, cloneReleaseRecord(record))
	}
	sort.Slice(releases, func(i, j int) bool {
		return s.releaseKey(releases[i].Channel, releases[i].Platform, releases[i].Arch) <
			s.releaseKey(releases[j].Channel, releases[j].Platform, releases[j].Arch)
	})
	return releases
}

func (s *Service) UpdateReleaseVersion(channel, platform, arch, newVersion string) (*ReleaseRecord, error) {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)
	newVersion = strings.TrimSpace(newVersion)

	if channel == "" || !identifierPattern.MatchString(channel) {
		return nil, NewError(ErrCodeValidation, "Invalid channel", channel)
	}
	if platform == "" || !identifierPattern.MatchString(platform) {
		return nil, NewError(ErrCodeValidation, "Invalid platform", platform)
	}
	if arch == "" || !identifierPattern.MatchString(arch) {
		return nil, NewError(ErrCodeValidation, "Invalid arch", arch)
	}
	if newVersion == "" || !versionPattern.MatchString(newVersion) {
		return nil, NewError(ErrCodeValidation, "Invalid version", newVersion)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := s.releaseKey(channel, platform, arch)
	release, ok := s.releasesByKey[key]
	if !ok {
		return nil, NewError(ErrCodeNotFound, "Release not found", key)
	}
	if release.Kind == ReleaseKindApp {
		return nil, NewError(ErrCodeValidation, "Version patching is not supported for app updater releases", key)
	}

	ymlPath := filepath.Join(s.liveRoot(), channel, platform, arch, "latest.yml")
	content, err := os.ReadFile(ymlPath)
	if err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to read latest.yml", err.Error())
	}

	var raw map[string]any
	if err := yaml.Unmarshal(content, &raw); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to parse latest.yml", err.Error())
	}

	raw["version"] = newVersion
	raw["releaseDate"] = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")

	updated, err := yaml.Marshal(raw)
	if err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to encode latest.yml", err.Error())
	}

	if err := os.WriteFile(ymlPath, updated, 0o644); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to write latest.yml", err.Error())
	}

	release.Version = newVersion
	if err := s.persistReleasesLocked(); err != nil {
		return nil, err
	}

	return cloneReleaseRecord(release), nil
}

func (s *Service) UpdateReleaseNotes(channel, platform, arch, notes string) (*ReleaseRecord, error) {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)

	if channel == "" || !identifierPattern.MatchString(channel) {
		return nil, NewError(ErrCodeValidation, "Invalid channel", channel)
	}
	if platform == "" || !identifierPattern.MatchString(platform) {
		return nil, NewError(ErrCodeValidation, "Invalid platform", platform)
	}
	if arch == "" || !identifierPattern.MatchString(arch) {
		return nil, NewError(ErrCodeValidation, "Invalid arch", arch)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := s.releaseKey(channel, platform, arch)
	release, ok := s.releasesByKey[key]
	if !ok {
		return nil, NewError(ErrCodeNotFound, "Release not found", key)
	}

	previousNotes := release.Notes
	release.Notes = strings.TrimSpace(notes)
	if err := s.persistReleasesLocked(); err != nil {
		release.Notes = previousNotes
		return nil, err
	}

	return cloneReleaseRecord(release), nil
}

func (s *Service) PendingUploadCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()

	count := 0
	for _, upload := range s.uploadsByID {
		if upload.CompletedAt == nil {
			count++
		}
	}
	return count
}

func (s *Service) DeleteRelease(channel, platform, arch string) error {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)

	if channel == "" || !identifierPattern.MatchString(channel) {
		return NewError(ErrCodeValidation, "Invalid channel", channel)
	}
	if platform == "" || !identifierPattern.MatchString(platform) {
		return NewError(ErrCodeValidation, "Invalid platform", platform)
	}
	if arch == "" || !identifierPattern.MatchString(arch) {
		return NewError(ErrCodeValidation, "Invalid arch", arch)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key := s.releaseKey(channel, platform, arch)
	previous, ok := s.releasesByKey[key]
	if !ok {
		return NewError(ErrCodeNotFound, "Release not found", key)
	}

	delete(s.releasesByKey, key)
	if err := s.persistReleasesLocked(); err != nil {
		s.releasesByKey[key] = previous
		return err
	}

	targetDir := filepath.Join(s.liveRoot(), channel, platform, arch)
	if pathExists(targetDir) {
		if err := os.RemoveAll(targetDir); err != nil {
			log.Printf("[ota] warning: failed to remove release directory %s: %v", targetDir, err)
		}
	}

	return nil
}

func (s *Service) RecordStartup(request StartupTelemetryRequest) (*StartupTelemetryResponse, error) {
	installationID := strings.TrimSpace(request.InstallationID)
	if installationID == "" || !telemetryIDPattern.MatchString(installationID) {
		return nil, NewError(ErrCodeValidation, "Invalid installationId", "")
	}

	record := &TelemetryClientRecord{
		IDHash:         telemetryIDHash(installationID),
		AppVersion:     cleanTelemetryValue(request.AppVersion, 64),
		Channel:        cleanTelemetryIdentifier(request.Channel),
		Platform:       cleanTelemetryIdentifier(request.Platform),
		Arch:           cleanTelemetryIdentifier(request.Arch),
		TauriTarget:    cleanTelemetryValue(request.TauriTarget, 64),
		MachineHash:    cleanTelemetryHash(request.MachineIDHash),
		OSName:         cleanTelemetryValue(request.OSName, 64),
		OSVersion:      cleanTelemetryValue(request.OSVersion, 96),
		OSArch:         cleanTelemetryValue(request.OSArch, 64),
		Locale:         cleanTelemetryValue(request.Locale, 64),
		Timezone:       cleanTelemetryValue(request.Timezone, 64),
		CadenceVersion: cleanTelemetryValue(request.CadenceVersion, 64),
		AllegroVersion: cleanTelemetryValue(request.AllegroVersion, 64),
		CaptureVersion: cleanTelemetryValue(request.CaptureVersion, 64),
		AllegroPresent: request.AllegroPresent,
		CapturePresent: request.CapturePresent,
		AllegroRunning: request.AllegroRunning,
		CaptureRunning: request.CaptureRunning,
		BuildMode:      "release",
	}
	if request.DevMode {
		record.BuildMode = "debug"
	}
	if record.AppVersion == "" {
		record.AppVersion = "unknown"
	}
	if record.Channel == "" {
		record.Channel = "unknown"
	}
	if record.Platform == "" {
		record.Platform = "unknown"
	}
	if record.Arch == "" {
		record.Arch = "unknown"
	}
	if record.OSName == "" {
		record.OSName = "unknown"
	}
	if record.OSVersion == "" {
		record.OSVersion = "unknown"
	}
	if record.OSArch == "" {
		record.OSArch = "unknown"
	}
	if record.Locale == "" {
		record.Locale = "unknown"
	}
	if record.Timezone == "" {
		record.Timezone = "unknown"
	}
	if record.CadenceVersion == "" {
		record.CadenceVersion = "unknown"
	}
	if record.AllegroVersion == "" {
		record.AllegroVersion = "unknown"
	}
	if record.CaptureVersion == "" {
		record.CaptureVersion = "unknown"
	}

	now := time.Now().UTC()

	s.mu.Lock()
	defer s.mu.Unlock()

	existing, ok := s.telemetryByID[record.IDHash]
	if !ok {
		record.FirstSeenAt = now
		record.LastSeenAt = now
		record.LaunchCount = 1
		s.telemetryByID[record.IDHash] = record
	} else {
		existing.LastSeenAt = now
		existing.LaunchCount++
		existing.MachineHash = record.MachineHash
		existing.AppVersion = record.AppVersion
		existing.Channel = record.Channel
		existing.Platform = record.Platform
		existing.Arch = record.Arch
		existing.TauriTarget = record.TauriTarget
		existing.OSName = record.OSName
		existing.OSVersion = record.OSVersion
		existing.OSArch = record.OSArch
		existing.Locale = record.Locale
		existing.Timezone = record.Timezone
		existing.CadenceVersion = record.CadenceVersion
		existing.AllegroVersion = record.AllegroVersion
		existing.CaptureVersion = record.CaptureVersion
		existing.AllegroPresent = record.AllegroPresent
		existing.CapturePresent = record.CapturePresent
		existing.AllegroRunning = record.AllegroRunning
		existing.CaptureRunning = record.CaptureRunning
		existing.BuildMode = record.BuildMode
	}

	if err := s.persistTelemetryLocked(); err != nil {
		return nil, err
	}
	return &StartupTelemetryResponse{OK: true}, nil
}

func (s *Service) TelemetrySummary() TelemetrySummary {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UTC()
	todayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	sevenDaysAgo := now.AddDate(0, 0, -7)
	thirtyDaysAgo := now.AddDate(0, 0, -30)

	byAppVersion := make(map[string]int)
	byChannel := make(map[string]int)
	byPlatform := make(map[string]int)
	byArch := make(map[string]int)
	byOS := make(map[string]int)
	byOSFamily := make(map[string]int)
	byOSVersion := make(map[string]int)
	byOSArch := make(map[string]int)
	byLocale := make(map[string]int)
	byTimezone := make(map[string]int)
	byCadenceVersion := make(map[string]int)
	byCadenceSuite := make(map[string]int)
	byAllegroVersion := make(map[string]int)
	byCaptureVersion := make(map[string]int)
	byBuildMode := make(map[string]int)
	byLaunchTier := make(map[string]int)
	dailyNewMap := make(map[string]int)
	machineHashes := make(map[string]struct{})
	clients := make([]*TelemetryClientRecord, 0, len(s.telemetryByID))
	var startupCount int64
	var lastStartupAt *time.Time
	activeToday := 0
	active7Days := 0
	active30Days := 0
	newToday := 0
	new7Days := 0
	cadenceIdentified := 0
	cadenceMismatch := 0

	for _, client := range s.telemetryByID {
		clients = append(clients, cloneTelemetryClientRecord(client))
		startupCount += client.LaunchCount
		if lastStartupAt == nil || client.LastSeenAt.After(*lastStartupAt) {
			seenAt := client.LastSeenAt
			lastStartupAt = &seenAt
		}
		if !client.LastSeenAt.Before(todayStart) {
			activeToday++
		}
		if !client.LastSeenAt.Before(sevenDaysAgo) {
			active7Days++
		}
		if !client.LastSeenAt.Before(thirtyDaysAgo) {
			active30Days++
		}
		if !client.FirstSeenAt.IsZero() {
			if !client.FirstSeenAt.Before(todayStart) {
				newToday++
			}
			if !client.FirstSeenAt.Before(sevenDaysAgo) {
				new7Days++
			}
			dayKey := client.FirstSeenAt.UTC().Format("2006-01-02")
			dailyNewMap[dayKey]++
		}
		if client.MachineHash != "" {
			machineHashes[client.MachineHash] = struct{}{}
		}
		if isKnownTelemetryValue(client.CadenceVersion) {
			cadenceIdentified++
		}
		if isKnownTelemetryValue(client.AllegroVersion) &&
			isKnownTelemetryValue(client.CaptureVersion) &&
			!strings.EqualFold(strings.TrimSpace(client.AllegroVersion), strings.TrimSpace(client.CaptureVersion)) {
			cadenceMismatch++
		}

		incrementBucket(byAppVersion, client.AppVersion)
		incrementBucket(byChannel, client.Channel)
		incrementBucket(byPlatform, client.Platform)
		incrementBucket(byArch, client.Arch)
		incrementBucket(byOS, client.OSName)
		incrementBucket(byOSFamily, normalizeTelemetryOSFamily(client.OSName, client.OSVersion))
		incrementBucket(byOSVersion, client.OSVersion)
		incrementBucket(byOSArch, client.OSArch)
		incrementBucket(byLocale, client.Locale)
		incrementBucket(byTimezone, client.Timezone)
		incrementBucket(byCadenceVersion, client.CadenceVersion)
		incrementBucket(byCadenceSuite, cadenceSuiteBucket(client))
		incrementBucket(byAllegroVersion, client.AllegroVersion)
		incrementBucket(byCaptureVersion, client.CaptureVersion)
		incrementBucket(byBuildMode, client.BuildMode)
		incrementBucket(byLaunchTier, launchTierBucket(client.LaunchCount))
	}

	sort.Slice(clients, func(i, j int) bool {
		if clients[i].LastSeenAt.Equal(clients[j].LastSeenAt) {
			return clients[i].IDHash < clients[j].IDHash
		}
		return clients[i].LastSeenAt.After(clients[j].LastSeenAt)
	})

	recentCount := len(clients)
	if recentCount > 50 {
		recentCount = 50
	}
	recentClients := make([]TelemetryClientSummary, 0, recentCount)
	for _, client := range clients[:recentCount] {
		recentClients = append(recentClients, summarizeTelemetryClient(client))
	}

	dailyNew := make([]TelemetryDailyPoint, 0, 14)
	for offset := 13; offset >= 0; offset-- {
		day := todayStart.AddDate(0, 0, -offset)
		key := day.Format("2006-01-02")
		dailyNew = append(dailyNew, TelemetryDailyPoint{
			Date:     key,
			NewCount: dailyNewMap[key],
		})
	}

	return TelemetrySummary{
		TotalInstallations: len(s.telemetryByID),
		TotalMachines:      len(machineHashes),
		ActiveToday:        activeToday,
		Active7Days:        active7Days,
		Active30Days:       active30Days,
		NewToday:           newToday,
		New7Days:           new7Days,
		CadenceIdentified:  cadenceIdentified,
		CadenceMismatch:    cadenceMismatch,
		StartupCount:       startupCount,
		LastStartupAt:      lastStartupAt,
		ByAppVersion:       buildTelemetryBuckets(byAppVersion),
		ByChannel:          buildTelemetryBuckets(byChannel),
		ByPlatform:         buildTelemetryBuckets(byPlatform),
		ByArch:             buildTelemetryBuckets(byArch),
		ByOS:               buildTelemetryBuckets(byOS),
		ByOSFamily:         buildTelemetryBuckets(byOSFamily),
		ByOSVersion:        buildTelemetryBuckets(byOSVersion),
		ByOSArch:           buildTelemetryBuckets(byOSArch),
		ByLocale:           buildTelemetryBuckets(byLocale),
		ByTimezone:         buildTelemetryBuckets(byTimezone),
		ByCadenceVersion:   buildTelemetryBuckets(byCadenceVersion),
		ByCadenceSuite:     buildOrderedTelemetryBuckets(byCadenceSuite, []string{"Allegro + Capture", "仅 Allegro", "仅 Capture", "未识别"}),
		ByAllegroVersion:   buildTelemetryBuckets(byAllegroVersion),
		ByCaptureVersion:   buildTelemetryBuckets(byCaptureVersion),
		ByBuildMode:        buildTelemetryBuckets(byBuildMode),
		ByLaunchTier:       buildOrderedTelemetryBuckets(byLaunchTier, []string{"1 次（首次）", "2–5 次", "6–20 次", "20+ 次（高频）"}),
		DailyNew:           dailyNew,
		RecentClients:      recentClients,
	}
}

func (s *Service) ResolveArtifactPath(channel, platform, arch, artifact string) (string, error) {
	channel = normalizeIdentifier(channel)
	platform = normalizeIdentifier(platform)
	arch = normalizeIdentifier(arch)
	artifact = sanitizeFilename(artifact)
	if channel == "" || platform == "" || arch == "" || artifact == "" {
		return "", NewError(ErrCodeValidation, "Invalid artifact path", "")
	}
	fullPath := filepath.Join(s.liveRoot(), channel, platform, arch, artifact)
	if !pathExists(fullPath) {
		return "", NewError(ErrCodeNotFound, "Artifact not found", artifact)
	}
	return fullPath, nil
}

func (s *Service) ensureLayout() error {
	dirs := []string{
		s.stagingDir(),
		s.liveRoot(),
		s.metaDir(),
		s.communityDir(),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return NewError(ErrCodeInternal, "Failed to create OTA data directory", err.Error())
		}
	}
	return nil
}

func (s *Service) loadState() error {
	uploads := uploadsState{}
	if err := readJSONFile(s.uploadsPath(), &uploads); err != nil {
		return err
	}
	for _, upload := range uploads.Uploads {
		record := *upload
		s.uploadsByID[record.ID] = &record
	}

	releases := releasesState{}
	if err := readJSONFile(s.releasesPath(), &releases); err != nil {
		return err
	}
	for _, release := range releases.Releases {
		record := *release
		if strings.TrimSpace(record.Kind) == "" {
			record.Kind = ReleaseKindResource
		}
		s.releasesByKey[s.releaseKey(record.Channel, record.Platform, record.Arch)] = &record
	}

	telemetry := telemetryState{}
	if err := readJSONFile(s.telemetryPath(), &telemetry); err != nil {
		return err
	}
	for _, client := range telemetry.Clients {
		record := *client
		if strings.TrimSpace(record.IDHash) == "" {
			continue
		}
		if strings.TrimSpace(record.BuildMode) == "" {
			record.BuildMode = "unknown"
		}
		s.telemetryByID[record.IDHash] = &record
	}
	if err := s.loadCommunityState(); err != nil {
		return err
	}
	return nil
}

func (s *Service) persistUploadsLocked() error {
	state := uploadsState{Uploads: make([]*UploadRecord, 0, len(s.uploadsByID))}
	for _, record := range s.uploadsByID {
		clone := *record
		state.Uploads = append(state.Uploads, &clone)
	}
	sort.Slice(state.Uploads, func(left, right int) bool {
		return state.Uploads[left].CreatedAt.Before(state.Uploads[right].CreatedAt)
	})
	return writeJSONAtomic(s.uploadsPath(), state)
}

func (s *Service) persistReleasesLocked() error {
	state := releasesState{Releases: make([]*ReleaseRecord, 0, len(s.releasesByKey))}
	for _, record := range s.releasesByKey {
		state.Releases = append(state.Releases, cloneReleaseRecord(record))
	}
	sort.Slice(state.Releases, func(left, right int) bool {
		return s.releaseKey(
			state.Releases[left].Channel,
			state.Releases[left].Platform,
			state.Releases[left].Arch,
		) < s.releaseKey(
			state.Releases[right].Channel,
			state.Releases[right].Platform,
			state.Releases[right].Arch,
		)
	})
	return writeJSONAtomic(s.releasesPath(), state)
}

func (s *Service) persistTelemetryLocked() error {
	state := telemetryState{Clients: make([]*TelemetryClientRecord, 0, len(s.telemetryByID))}
	for _, record := range s.telemetryByID {
		state.Clients = append(state.Clients, cloneTelemetryClientRecord(record))
	}
	sort.Slice(state.Clients, func(left, right int) bool {
		if state.Clients[left].LastSeenAt.Equal(state.Clients[right].LastSeenAt) {
			return state.Clients[left].IDHash < state.Clients[right].IDHash
		}
		return state.Clients[left].LastSeenAt.After(state.Clients[right].LastSeenAt)
	})
	return writeJSONAtomic(s.telemetryPath(), state)
}

// deleteCompletedUploadsLocked removes all completed uploads from the in-memory
// map and their staging files. Deleting from a map during range iteration is
// safe per the Go specification.
func (s *Service) deleteCompletedUploadsLocked() {
	for uploadID, record := range s.uploadsByID {
		if record.CompletedAt == nil {
			continue
		}
		_ = os.Remove(record.TempPath)
		delete(s.uploadsByID, uploadID)
	}
}

func (s *Service) stagingDir() string {
	return filepath.Join(s.config.DataDir, "staging")
}

func (s *Service) liveRoot() string {
	return filepath.Join(s.config.DataDir, "live")
}

func (s *Service) metaDir() string {
	return filepath.Join(s.config.DataDir, "meta")
}

func (s *Service) uploadsPath() string {
	return filepath.Join(s.metaDir(), "uploads.json")
}

func (s *Service) releasesPath() string {
	return filepath.Join(s.metaDir(), "releases.json")
}

func (s *Service) telemetryPath() string {
	return filepath.Join(s.metaDir(), "telemetry.json")
}

func (s *Service) releaseKey(channel, platform, arch string) string {
	return fmt.Sprintf("%s/%s/%s", channel, platform, arch)
}

func (s *Service) downloadBaseURL() string {
	if strings.TrimSpace(s.config.DownloadBaseURL) != "" {
		return strings.TrimRight(s.config.DownloadBaseURL, "/")
	}
	return strings.TrimRight(s.config.PublicBaseURL, "/")
}

func artifactDownloadURL(baseURL, channel, platform, arch, artifact string) string {
	return fmt.Sprintf(
		"%s/ota/%s/%s/%s/%s",
		strings.TrimRight(baseURL, "/"),
		channel,
		platform,
		arch,
		url.PathEscape(strings.TrimSpace(artifact)),
	)
}

func normalizeIdentifier(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func sanitizeFilename(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	base := filepath.Base(strings.ReplaceAll(trimmed, "\\", "/"))
	if base == "." || base == ".." {
		return ""
	}
	return base
}

func createUploadID() (string, error) {
	buffer := make([]byte, 16)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return hex.EncodeToString(buffer), nil
}

func fileSHA256(targetPath string) (string, error) {
	file, err := os.Open(targetPath)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func copyFile(sourcePath, destinationPath string) error {
	sourceFile, err := os.Open(sourcePath)
	if err != nil {
		return err
	}
	defer sourceFile.Close()
	info, err := sourceFile.Stat()
	if err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(destinationPath), 0o755); err != nil {
		return err
	}
	destinationFile, err := os.OpenFile(destinationPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer destinationFile.Close()
	if _, err := io.Copy(destinationFile, sourceFile); err != nil {
		return err
	}
	if err := destinationFile.Chmod(info.Mode()); err != nil {
		return err
	}
	return nil
}

func findLatestYML(records []*UploadRecord) *UploadRecord {
	for _, record := range records {
		if strings.EqualFold(record.Filename, "latest.yml") {
			return record
		}
	}
	return nil
}

func requiredFilesFromLatestYML(latestPath, latestFilename string) ([]string, error) {
	content, err := os.ReadFile(latestPath)
	if err != nil {
		return nil, err
	}
	parsed := latestYML{}
	if err := yaml.Unmarshal(content, &parsed); err != nil {
		return nil, err
	}
	if strings.TrimSpace(parsed.Version) == "" {
		return nil, fmt.Errorf("latest.yml is missing version")
	}

	required := map[string]struct{}{
		sanitizeFilename(latestFilename): {},
	}
	if parsed.Path != "" {
		pathFile := sanitizeFilename(parsed.Path)
		if pathFile != "" {
			required[pathFile] = struct{}{}
		}
	}
	for _, file := range parsed.Files {
		fileName := sanitizeFilename(file.URL)
		if fileName == "" {
			continue
		}
		required[fileName] = struct{}{}
	}
	for _, pkg := range parsed.Packages {
		packagePath := sanitizeFilename(pkg.Path)
		if packagePath != "" {
			required[packagePath] = struct{}{}
		}
		packageFile := sanitizeFilename(pkg.File)
		if packageFile != "" {
			required[packageFile] = struct{}{}
		}
	}
	output := make([]string, 0, len(required))
	for fileName := range required {
		if fileName == "" {
			continue
		}
		output = append(output, fileName)
	}
	sort.Strings(output)
	return output, nil
}

func buildReleasePlan(uploadRecords []*UploadRecord, filesByName map[string]*UploadRecord) (*releasePlan, error) {
	if latestRecord := findLatestYML(uploadRecords); latestRecord != nil {
		requiredFiles, err := requiredFilesFromLatestYML(latestRecord.TempPath, latestRecord.Filename)
		if err != nil {
			return nil, NewError(ErrCodeValidation, "Failed to parse latest.yml", err.Error())
		}
		for _, filename := range requiredFiles {
			if _, ok := filesByName[strings.ToLower(filename)]; !ok {
				return nil, NewError(ErrCodeValidation, "Missing required artifact from latest.yml", filename)
			}
		}
		return &releasePlan{
			kind:       ReleaseKindResource,
			stageFiles: requiredFiles,
		}, nil
	}

	pair, found, err := findUpdaterArtifactPair(uploadRecords, filesByName)
	if err != nil {
		return nil, NewError(ErrCodeValidation, "Failed to resolve updater artifact pair", err.Error())
	}
	if !found {
		return nil, NewError(
			ErrCodeValidation,
			"Unable to determine release kind",
			"Provide latest.yml for resource OTA or a signed updater artifact pair for app OTA",
		)
	}

	stageFiles := make([]string, 0, len(uploadRecords))
	for _, record := range uploadRecords {
		stageFiles = append(stageFiles, record.Filename)
	}
	sort.Strings(stageFiles)

	return &releasePlan{
		kind:             ReleaseKindApp,
		stageFiles:       stageFiles,
		updaterArtifact:  pair.artifactName,
		updaterSignature: pair.signature,
	}, nil
}

func findUpdaterArtifactPair(uploadRecords []*UploadRecord, filesByName map[string]*UploadRecord) (*updaterArtifactPair, bool, error) {
	candidates := make([]updaterArtifactPair, 0)
	seenArtifacts := make(map[string]struct{})

	for _, record := range uploadRecords {
		lowerName := strings.ToLower(record.Filename)
		if !strings.HasSuffix(lowerName, ".sig") {
			continue
		}

		artifactName := sanitizeFilename(record.Filename[:len(record.Filename)-len(".sig")])
		if artifactName == "" {
			continue
		}
		artifactKey := strings.ToLower(artifactName)
		if _, ok := filesByName[artifactKey]; !ok {
			continue
		}
		if _, exists := seenArtifacts[artifactKey]; exists {
			continue
		}

		signatureBytes, err := os.ReadFile(record.TempPath)
		if err != nil {
			return nil, true, err
		}
		signature := strings.TrimSpace(string(signatureBytes))
		if signature == "" {
			return nil, true, fmt.Errorf("%s is empty", record.Filename)
		}

		candidates = append(candidates, updaterArtifactPair{
			artifactName:  artifactName,
			signatureName: record.Filename,
			signature:     signature,
		})
		seenArtifacts[artifactKey] = struct{}{}
	}

	if len(candidates) == 0 {
		return nil, false, nil
	}

	sort.Slice(candidates, func(i, j int) bool {
		leftPriority := updaterArtifactPriority(candidates[i].artifactName)
		rightPriority := updaterArtifactPriority(candidates[j].artifactName)
		if leftPriority != rightPriority {
			return leftPriority < rightPriority
		}
		return strings.ToLower(candidates[i].artifactName) < strings.ToLower(candidates[j].artifactName)
	})

	selected := candidates[0]
	return &selected, true, nil
}

func updaterArtifactPriority(name string) int {
	lowerName := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lowerName, ".nsis.zip"):
		return 0
	case strings.HasSuffix(lowerName, ".msi.zip"):
		return 1
	default:
		return 10
	}
}

func compareVersions(currentVersion, latestVersion string) int {
	current := normalizeSemver(currentVersion)
	latest := normalizeSemver(latestVersion)
	if current == "" || latest == "" {
		return strings.Compare(strings.ToLower(currentVersion), strings.ToLower(latestVersion))
	}
	return semver.Compare(current, latest)
}

func normalizeSemver(version string) string {
	normalized := strings.TrimSpace(version)
	if normalized == "" {
		return ""
	}
	if !strings.HasPrefix(normalized, "v") {
		normalized = "v" + normalized
	}
	if !semver.IsValid(normalized) {
		return ""
	}
	return normalized
}

func cloneReleaseRecord(record *ReleaseRecord) *ReleaseRecord {
	if record == nil {
		return nil
	}
	copy := *record
	if strings.TrimSpace(copy.Kind) == "" {
		copy.Kind = ReleaseKindResource
	}
	copy.Files = append([]string(nil), record.Files...)
	if len(record.FileSizes) > 0 {
		copy.FileSizes = make(map[string]int64, len(record.FileSizes))
		for k, v := range record.FileSizes {
			copy.FileSizes[k] = v
		}
	}
	return &copy
}

func telemetryIDHash(installationID string) string {
	hash := sha256.Sum256([]byte(strings.TrimSpace(installationID)))
	return hex.EncodeToString(hash[:])
}

func cleanTelemetryIdentifier(value string) string {
	normalized := normalizeIdentifier(value)
	if normalized == "" || !identifierPattern.MatchString(normalized) {
		return ""
	}
	return normalized
}

func cleanTelemetryHash(value string) string {
	value = strings.ToLower(strings.TrimSpace(value))
	if !sha256Pattern.MatchString(value) {
		return ""
	}
	return value
}

func cleanTelemetryValue(value string, maxLen int) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	value = strings.Map(func(r rune) rune {
		if r < 32 || r == 127 {
			return -1
		}
		return r
	}, value)
	value = strings.TrimSpace(value)
	if value == "" {
		return ""
	}
	if maxLen > 0 && len(value) > maxLen {
		runes := []rune(value)
		if len(runes) > maxLen {
			value = string(runes[:maxLen])
		}
	}
	return value
}

func incrementBucket(target map[string]int, value string) {
	value = cleanTelemetryValue(value, 64)
	if value == "" {
		value = "unknown"
	}
	target[value]++
}

func isKnownTelemetryValue(value string) bool {
	trimmed := strings.TrimSpace(value)
	return trimmed != "" && !strings.EqualFold(trimmed, "unknown")
}

func cadenceSuiteBucket(client *TelemetryClientRecord) string {
	hasAllegro := client.AllegroPresent || isKnownTelemetryValue(client.AllegroVersion)
	hasCapture := client.CapturePresent || isKnownTelemetryValue(client.CaptureVersion)
	switch {
	case hasAllegro && hasCapture:
		return "Allegro + Capture"
	case hasAllegro:
		return "仅 Allegro"
	case hasCapture:
		return "仅 Capture"
	default:
		return "未识别"
	}
}

func launchTierBucket(launchCount int64) string {
	switch {
	case launchCount <= 1:
		return "1 次（首次）"
	case launchCount <= 5:
		return "2–5 次"
	case launchCount <= 20:
		return "6–20 次"
	default:
		return "20+ 次（高频）"
	}
}

// normalizeTelemetryOSFamily collapses verbose Windows registry strings (which also
// notoriously report "Windows 10" on Windows 11 builds >= 22000) into concise OS
// family + feature release labels such as "Windows 11 24H2" or "Windows 10 22H2".
func normalizeTelemetryOSFamily(osName, osVersion string) string {
	rawVer := strings.TrimSpace(osVersion)
	rawOS := strings.TrimSpace(osName)
	lowerOS := strings.ToLower(rawOS)
	lowerVer := strings.ToLower(rawVer)

	isWindows := lowerOS == "windows" || strings.Contains(lowerVer, "windows")
	if !isWindows {
		if isKnownTelemetryValue(rawVer) {
			return rawVer
		}
		if isKnownTelemetryValue(rawOS) {
			return rawOS
		}
		return "unknown"
	}
	if !isKnownTelemetryValue(rawVer) {
		return "Windows"
	}

	buildNum := 0
	for _, match := range winBuildNumberPattern.FindAllStringSubmatch(rawVer, -1) {
		if n, err := strconv.Atoi(match[1]); err == nil && n >= 7000 {
			buildNum = n
		}
	}

	family := "Windows"
	switch {
	case buildNum >= 22000:
		family = "Windows 11"
	case buildNum >= 10240:
		family = "Windows 10"
	case buildNum >= 9200:
		family = "Windows 8.1"
	case buildNum >= 7600:
		family = "Windows 7"
	case strings.Contains(lowerVer, "windows 11"):
		family = "Windows 11"
	case strings.Contains(lowerVer, "windows 10"):
		family = "Windows 10"
	case strings.Contains(lowerVer, "windows server"):
		family = "Windows Server"
	}
	if strings.Contains(lowerVer, "windows server") {
		family = "Windows Server"
	}

	release := ""
	if m := winFeatureUpdatePattern.FindString(strings.ToUpper(rawVer)); m != "" {
		release = m
	} else if buildNum > 0 {
		switch {
		case buildNum >= 26300:
			release = "26H2"
		case buildNum >= 26200:
			release = "25H2"
		case buildNum >= 26100:
			release = "24H2"
		case buildNum >= 22631:
			release = "23H2"
		case buildNum >= 22621:
			release = "22H2"
		case buildNum >= 22000:
			release = "21H2"
		case buildNum >= 19045:
			release = "22H2"
		case buildNum >= 19044:
			release = "21H2"
		case buildNum >= 19043:
			release = "21H1"
		case buildNum >= 19042:
			release = "20H2"
		case buildNum >= 19041:
			release = "2004"
		}
	}

	if release != "" {
		return family + " " + release
	}
	return family
}

func formatTelemetryOSShort(osName, osVersion string) string {
	family := normalizeTelemetryOSFamily(osName, osVersion)
	family = strings.Replace(family, "Windows 11", "Win11", 1)
	family = strings.Replace(family, "Windows 10", "Win10", 1)
	family = strings.Replace(family, "Windows Server", "WinServer", 1)
	return family
}

func buildOrderedTelemetryBuckets(source map[string]int, order []string) []TelemetryBucket {
	buckets := make([]TelemetryBucket, 0, len(source))
	seen := make(map[string]struct{}, len(order))
	for _, name := range order {
		if count, ok := source[name]; ok && count > 0 {
			buckets = append(buckets, TelemetryBucket{Name: name, Count: count})
			seen[name] = struct{}{}
		}
	}
	var extras []TelemetryBucket
	for name, count := range source {
		if _, ok := seen[name]; ok || count <= 0 {
			continue
		}
		extras = append(extras, TelemetryBucket{Name: name, Count: count})
	}
	sort.Slice(extras, func(i, j int) bool {
		if extras[i].Count == extras[j].Count {
			return extras[i].Name < extras[j].Name
		}
		return extras[i].Count > extras[j].Count
	})
	return append(buckets, extras...)
}

func buildTelemetryBuckets(source map[string]int) []TelemetryBucket {
	buckets := make([]TelemetryBucket, 0, len(source))
	for name, count := range source {
		buckets = append(buckets, TelemetryBucket{Name: name, Count: count})
	}
	sort.Slice(buckets, func(i, j int) bool {
		if buckets[i].Count == buckets[j].Count {
			return buckets[i].Name < buckets[j].Name
		}
		return buckets[i].Count > buckets[j].Count
	})
	return buckets
}

func cloneTelemetryClientRecord(record *TelemetryClientRecord) *TelemetryClientRecord {
	if record == nil {
		return nil
	}
	copy := *record
	return &copy
}

func summarizeTelemetryClient(record *TelemetryClientRecord) TelemetryClientSummary {
	idShort := record.IDHash
	if len(idShort) > 12 {
		idShort = idShort[:12]
	}
	machineShort := record.MachineHash
	if len(machineShort) > 12 {
		machineShort = machineShort[:12]
	}
	return TelemetryClientSummary{
		IDShort:        idShort,
		MachineShort:   machineShort,
		FirstSeenAt:    record.FirstSeenAt,
		LastSeenAt:     record.LastSeenAt,
		LaunchCount:    record.LaunchCount,
		AppVersion:     record.AppVersion,
		Channel:        record.Channel,
		Platform:       record.Platform,
		Arch:           record.Arch,
		OSName:         record.OSName,
		OSVersion:      record.OSVersion,
		OSShort:        formatTelemetryOSShort(record.OSName, record.OSVersion),
		OSArch:         record.OSArch,
		Locale:         record.Locale,
		Timezone:       record.Timezone,
		CadenceVersion: record.CadenceVersion,
		AllegroVersion: record.AllegroVersion,
		CaptureVersion: record.CaptureVersion,
		AllegroPresent: record.AllegroPresent,
		CapturePresent: record.CapturePresent,
		AllegroRunning: record.AllegroRunning,
		CaptureRunning: record.CaptureRunning,
		BuildMode:      record.BuildMode,
	}
}

func writeJSONAtomic(path string, value any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return NewError(ErrCodeInternal, "Failed to create metadata directory", err.Error())
	}
	bytes, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return NewError(ErrCodeInternal, "Failed to encode metadata", err.Error())
	}
	tempPath := fmt.Sprintf("%s.tmp-%d", path, time.Now().UnixNano())
	if err := os.WriteFile(tempPath, bytes, 0o644); err != nil {
		return NewError(ErrCodeInternal, "Failed to write metadata", err.Error())
	}
	if err := os.Rename(tempPath, path); err != nil {
		_ = os.Remove(tempPath)
		return NewError(ErrCodeInternal, "Failed to atomically replace metadata", err.Error())
	}
	return nil
}

func readJSONFile(path string, value any) error {
	if !pathExists(path) {
		return nil
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return NewError(ErrCodeInternal, "Failed to read metadata", err.Error())
	}
	if len(strings.TrimSpace(string(content))) == 0 {
		return nil
	}
	if err := json.Unmarshal(content, value); err != nil {
		return NewError(ErrCodeInternal, "Failed to decode metadata", err.Error())
	}
	return nil
}

func pathExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
