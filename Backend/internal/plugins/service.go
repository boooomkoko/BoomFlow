package plugins

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	// Aligned with plugin-core Manifest v1 identifier rules (lowercase ASCII publisher.name).
	pluginIDPattern        = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,30}\.[a-z0-9][a-z0-9-]{0,40}$`)
	publisherPattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,30}$`)
	versionPattern         = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)
	packageFilenamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.bfpkg$`)
	sha256HexPattern       = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)
	spbVersionPattern      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$`)
)

var windowsReservedDeviceNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {},
	"COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {},
	"LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

var validTrustTiers = map[string]struct{}{
	"official":  {},
	"verified":  {},
	"community": {},
	"local":     {},
	"private":   {},
}

var validRiskLevels = map[string]struct{}{
	"low":             {},
	"medium":          {},
	"high":            {},
	"critical_opaque": {},
}

var validHosts = map[string]struct{}{
	"allegro":    {},
	"capture":    {},
	"standalone": {},
}

var validReportCategories = map[string]struct{}{
	ReportCategoryCopyright: {},
	ReportCategoryMalicious: {},
	ReportCategoryBroken:    {},
	ReportCategoryOther:     {},
}

type ServiceConfig struct {
	DataDir         string
	MaxPackageBytes int64
	BundleTTL       time.Duration
	HMACSecret      []byte
	VoteRateMax     int
	VoteRateWindow  time.Duration
	NowFunc         func() time.Time
}

type storedVoteRecord struct {
	PluginID    string `json:"pluginId"`
	Version     string `json:"version"`
	Host        string `json:"host,omitempty"`
	SPBVersion  string `json:"spbVersion"`
	Works       bool   `json:"works"`
	UpdatedAtMs int64  `json:"updatedAtMs"`
}

type votesFileState struct {
	SchemaVersion int                         `json:"schemaVersion"`
	Votes         map[string]storedVoteRecord `json:"votes"`
}

type reportsFileState struct {
	SchemaVersion int                 `json:"schemaVersion"`
	Reports       []AbuseReportRecord `json:"reports"`
}

type digestsFileState struct {
	SchemaVersion int               `json:"schemaVersion"`
	Digests       map[string]string `json:"digests"` // "pluginId@version" -> lowercase sha256
}

type Service struct {
	mu              sync.RWMutex
	rootDir         string
	maxPackageBytes int64
	bundleTTL       time.Duration
	hmacSecret      []byte
	voteRateMax     int
	voteRateWindow  time.Duration
	nowFunc         func() time.Time

	bundle        CatalogBundle
	indexBytes    []byte
	indexETag     string
	indexMinisig  []byte
	digestsByVer  map[string]string
	votesByKey    map[string]storedVoteRecord
	voteWindows   map[string][]time.Time
	reports       []AbuseReportRecord
}

func NewService(cfg ServiceConfig) (*Service, error) {
	dataDir := strings.TrimSpace(cfg.DataDir)
	if dataDir == "" {
		return nil, NewError(ErrCodeValidation, "DataDir is required", "")
	}
	maxPkg := cfg.MaxPackageBytes
	if maxPkg <= 0 {
		maxPkg = DefaultMaxPackageBytes
	}
	ttl := cfg.BundleTTL
	if ttl <= 0 {
		ttl = DefaultBundleTTL
	}
	rateMax := cfg.VoteRateMax
	if rateMax <= 0 {
		rateMax = DefaultVoteRateMax
	}
	rateWindow := cfg.VoteRateWindow
	if rateWindow <= 0 {
		rateWindow = DefaultVoteRateWindow
	}
	nowFunc := cfg.NowFunc
	if nowFunc == nil {
		nowFunc = func() time.Time { return time.Now().UTC() }
	}

	rootDir := filepath.Join(dataDir, "plugins")
	s := &Service{
		rootDir:         rootDir,
		maxPackageBytes: maxPkg,
		bundleTTL:       ttl,
		voteRateMax:     rateMax,
		voteRateWindow:  rateWindow,
		nowFunc:         nowFunc,
		digestsByVer:    make(map[string]string),
		votesByKey:      make(map[string]storedVoteRecord),
		voteWindows:     make(map[string][]time.Time),
		reports:         []AbuseReportRecord{},
	}

	if err := s.ensureLayout(); err != nil {
		return nil, err
	}
	secret, err := s.loadOrCreateHMACSecret(cfg.HMACSecret)
	if err != nil {
		return nil, err
	}
	s.hmacSecret = secret

	if err := s.loadState(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Service) MaxPackageBytes() int64 {
	return s.maxPackageBytes
}

func (s *Service) indexPath() string {
	return filepath.Join(s.rootDir, "index.json")
}

func (s *Service) indexSignaturePath() string {
	return filepath.Join(s.rootDir, "index.json.minisig")
}

func (s *Service) votesPath() string {
	return filepath.Join(s.rootDir, "votes.json")
}

func (s *Service) reportsPath() string {
	return filepath.Join(s.rootDir, "reports.json")
}

func (s *Service) digestsPath() string {
	return filepath.Join(s.rootDir, "digests.json")
}

func (s *Service) hmacSecretPath() string {
	return filepath.Join(s.rootDir, ".hmac_secret")
}

func (s *Service) packagesDir() string {
	return filepath.Join(s.rootDir, "packages")
}

func (s *Service) ensureLayout() error {
	for _, dir := range []string{s.rootDir, s.packagesDir()} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return NewError(ErrCodeInternal, "Failed to create plugins storage directory", err.Error())
		}
	}
	return nil
}

func (s *Service) loadOrCreateHMACSecret(explicit []byte) ([]byte, error) {
	if len(explicit) > 0 {
		out := make([]byte, len(explicit))
		copy(out, explicit)
		return out, nil
	}
	path := s.hmacSecretPath()
	if raw, err := os.ReadFile(path); err == nil {
		trimmed := strings.TrimSpace(string(raw))
		if decoded, decErr := hex.DecodeString(trimmed); decErr == nil && len(decoded) >= 16 {
			return decoded, nil
		}
	} else if !os.IsNotExist(err) {
		return nil, NewError(ErrCodeInternal, "Failed to read HMAC secret", err.Error())
	}

	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to generate HMAC secret", err.Error())
	}
	if err := writeBytesAtomic(path, []byte(hex.EncodeToString(secret)+"\n"), 0o600); err != nil {
		return nil, err
	}
	return secret, nil
}

func (s *Service) loadState() error {
	// Load or initialize index.json
	if raw, err := os.ReadFile(s.indexPath()); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		var bundle CatalogBundle
		if err := json.Unmarshal(raw, &bundle); err != nil {
			return NewError(ErrCodeInternal, "Failed to parse plugins index.json", err.Error())
		}
		normalizeBundle(&bundle)
		s.bundle = bundle
		s.indexBytes = raw
		s.indexETag = computeStrongETag(raw)
	} else if err != nil && !os.IsNotExist(err) {
		return NewError(ErrCodeInternal, "Failed to read plugins index.json", err.Error())
	} else {
		now := s.nowFunc().UTC()
		s.bundle = CatalogBundle{
			SchemaVersion: CatalogSchemaVersion,
			Serial:        0,
			IssuedAtMs:    now.UnixMilli(),
			ExpiresAtMs:   now.Add(s.bundleTTL).UnixMilli(),
			Plugins:       []CatalogPluginEntry{},
			Revocations:   []RevocationEntry{},
		}
		encoded, err := encodeCanonicalJSON(s.bundle)
		if err != nil {
			return err
		}
		if err := writeBytesAtomic(s.indexPath(), encoded, 0o644); err != nil {
			return err
		}
		s.indexBytes = encoded
		s.indexETag = computeStrongETag(encoded)
	}

	// Load optional index.json.minisig
	if sigRaw, err := os.ReadFile(s.indexSignaturePath()); err == nil && len(strings.TrimSpace(string(sigRaw))) > 0 {
		s.indexMinisig = sigRaw
	} else if err != nil && !os.IsNotExist(err) {
		return NewError(ErrCodeInternal, "Failed to read index.json.minisig", err.Error())
	}

	// Load digest history (and seed from active catalog + revocations)
	var digestsState digestsFileState
	if err := readJSONFile(s.digestsPath(), &digestsState); err != nil {
		return err
	}
	for k, v := range digestsState.Digests {
		if v != "" {
			s.digestsByVer[k] = strings.ToLower(strings.TrimSpace(v))
		}
	}
	for _, entry := range s.bundle.Plugins {
		if entry.ID != "" && entry.Version != "" && entry.DownloadSHA256 != "" {
			s.digestsByVer[versionKey(entry.ID, entry.Version)] = strings.ToLower(entry.DownloadSHA256)
		}
	}
	for _, rev := range s.bundle.Revocations {
		if rev.PluginID != "" && rev.Version != "" && rev.PackageDigest != "" {
			key := versionKey(rev.PluginID, rev.Version)
			if _, exists := s.digestsByVer[key]; !exists {
				s.digestsByVer[key] = strings.ToLower(rev.PackageDigest)
			}
		}
	}

	// Load votes.json
	var votesState votesFileState
	if err := readJSONFile(s.votesPath(), &votesState); err != nil {
		return err
	}
	for k, v := range votesState.Votes {
		s.votesByKey[k] = v
	}

	// Load reports.json
	var reportsState reportsFileState
	if err := readJSONFile(s.reportsPath(), &reportsState); err != nil {
		return err
	}
	if reportsState.Reports != nil {
		s.reports = reportsState.Reports
	}

	return nil
}

// GetIndexJSON returns the exact persisted index.json bytes and its strong SHA-256 ETag.
func (s *Service) GetIndexJSON() ([]byte, string) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]byte, len(s.indexBytes))
	copy(out, s.indexBytes)
	return out, s.indexETag
}

// GetIndexSignature returns the stored detached minisign signature for index.json, if configured.
func (s *Service) GetIndexSignature() ([]byte, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if len(s.indexMinisig) == 0 {
		return nil, false
	}
	out := make([]byte, len(s.indexMinisig))
	copy(out, s.indexMinisig)
	return out, true
}

// PublishPlugin validates metadata and package bytes, archives the .bfpkg atomically,
// enforces same-(id, version) digest immutability, bumps serial, and commits index.json atomically.
func (s *Service) PublishPlugin(
	meta CatalogPluginEntry,
	bfpkgBytes []byte,
	filename string,
	signatureOpt string,
) (PublishResult, error) {
	if len(bfpkgBytes) == 0 {
		return PublishResult{}, NewError(ErrCodeValidation, "Plugin package bytes must not be empty", "")
	}
	if int64(len(bfpkgBytes)) > s.maxPackageBytes {
		return PublishResult{}, NewError(
			ErrCodeValidation,
			"Plugin package exceeds maximum allowed size",
			fmt.Sprintf("%d > %d", len(bfpkgBytes), s.maxPackageBytes),
		)
	}

	entry, err := sanitizeAndValidateEntry(meta)
	if err != nil {
		return PublishResult{}, err
	}

	cleanFilename := strings.TrimSpace(filename)
	if cleanFilename == "" {
		cleanFilename = fmt.Sprintf("%s-%s.bfpkg", entry.ID, entry.Version)
	}
	if err := validatePackageFilename(cleanFilename); err != nil {
		return PublishResult{}, err
	}

	sum := sha256.Sum256(bfpkgBytes)
	computedSHA := hex.EncodeToString(sum[:])

	if entry.DownloadSHA256 != "" && !strings.EqualFold(entry.DownloadSHA256, computedSHA) {
		return PublishResult{}, NewError(
			ErrCodeChecksumFailed,
			"Declared downloadSha256 does not match uploaded package bytes",
			fmt.Sprintf("declared=%s computed=%s", entry.DownloadSHA256, computedSHA),
		)
	}

	entry.DownloadSHA256 = computedSHA
	entry.SizeBytes = int64(len(bfpkgBytes))
	entry.DownloadURL = fmt.Sprintf("/plugins/packages/%s/%s/%s", entry.ID, entry.Version, cleanFilename)

	targetPath, err := s.safePackageFilePath(entry.ID, entry.Version, cleanFilename)
	if err != nil {
		return PublishResult{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	vKey := versionKey(entry.ID, entry.Version)
	if prevDigest, exists := s.digestsByVer[vKey]; exists && prevDigest != "" && !strings.EqualFold(prevDigest, computedSHA) {
		return PublishResult{}, NewErrorWithCause(
			ErrCodeConflict,
			ErrVersionConflict.Message,
			fmt.Sprintf("%s@%s already published with sha256 %s (attempted %s)", entry.ID, entry.Version, prevDigest, computedSHA),
			ErrVersionConflict,
		)
	}
	for _, existing := range s.bundle.Plugins {
		if existing.ID == entry.ID && existing.Version == entry.Version &&
			existing.DownloadSHA256 != "" && !strings.EqualFold(existing.DownloadSHA256, computedSHA) {
			return PublishResult{}, NewErrorWithCause(
				ErrCodeConflict,
				ErrVersionConflict.Message,
				fmt.Sprintf("%s@%s already exists with sha256 %s (attempted %s)", entry.ID, entry.Version, existing.DownloadSHA256, computedSHA),
				ErrVersionConflict,
			)
		}
	}

	if err := writeBytesAtomic(targetPath, bfpkgBytes, 0o644); err != nil {
		return PublishResult{}, err
	}

	nextBundle := cloneBundle(s.bundle)
	replaced := false
	for i := range nextBundle.Plugins {
		if nextBundle.Plugins[i].ID == entry.ID && nextBundle.Plugins[i].Version == entry.Version {
			nextBundle.Plugins[i] = entry
			replaced = true
			break
		}
	}
	if !replaced {
		nextBundle.Plugins = append(nextBundle.Plugins, entry)
	}
	sortCatalogEntries(nextBundle.Plugins)

	now := s.nowFunc().UTC()
	nextBundle.SchemaVersion = CatalogSchemaVersion
	nextBundle.Serial = s.bundle.Serial + 1
	nextBundle.IssuedAtMs = now.UnixMilli()
	nextBundle.ExpiresAtMs = now.Add(s.bundleTTL).UnixMilli()

	encoded, err := encodeCanonicalJSON(nextBundle)
	if err != nil {
		return PublishResult{}, err
	}
	if err := writeBytesAtomic(s.indexPath(), encoded, 0o644); err != nil {
		return PublishResult{}, err
	}

	nextDigests := make(map[string]string, len(s.digestsByVer)+1)
	for k, v := range s.digestsByVer {
		nextDigests[k] = v
	}
	nextDigests[vKey] = computedSHA
	if err := s.persistDigests(nextDigests); err != nil {
		return PublishResult{}, err
	}

	if err := s.updateIndexSignatureLocked(signatureOpt); err != nil {
		return PublishResult{}, err
	}

	s.bundle = nextBundle
	s.indexBytes = encoded
	s.indexETag = computeStrongETag(encoded)
	s.digestsByVer = nextDigests

	return PublishResult{
		OK:     true,
		Serial: nextBundle.Serial,
		ETag:   s.indexETag,
		Plugin: entry,
	}, nil
}

// RevokePlugin records a revocation entry, removes matching active catalog entries,
// optionally deletes mirrored .bfpkg files, bumps serial, and commits index.json atomically.
func (s *Service) RevokePlugin(
	pluginID string,
	version string,
	digest string,
	reason string,
	deleteMirror bool,
) (RevokeResult, error) {
	remove := true
	return s.Revoke(RevokePluginRequest{
		PluginID:          pluginID,
		Version:           version,
		PackageDigest:     digest,
		Reason:            reason,
		RemoveFromCatalog: &remove,
		DeleteMirror:      deleteMirror,
	})
}

// Revoke handles full revocation / DMCA takedown requests with configurable catalog removal.
func (s *Service) Revoke(req RevokePluginRequest) (RevokeResult, error) {
	pluginID := strings.TrimSpace(req.PluginID)
	if err := validatePluginID(pluginID); err != nil {
		return RevokeResult{}, err
	}
	version := strings.TrimSpace(req.Version)
	if version != "" {
		if err := validateVersion(version); err != nil {
			return RevokeResult{}, err
		}
	}
	digest := strings.ToLower(strings.TrimSpace(req.PackageDigest))
	if digest != "" && !sha256HexPattern.MatchString(digest) {
		return RevokeResult{}, NewError(ErrCodeValidation, "Invalid packageDigest", digest)
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		return RevokeResult{}, NewError(ErrCodeValidation, "Revocation reason is required", "")
	}
	if len(reason) > 1000 {
		return RevokeResult{}, NewError(ErrCodeValidation, "Revocation reason exceeds 1000 characters", "")
	}

	removeFromCatalog := true
	if req.RemoveFromCatalog != nil {
		removeFromCatalog = *req.RemoveFromCatalog
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowFunc().UTC()
	nextSerial := s.bundle.Serial + 1

	revEntry := RevocationEntry{
		PluginID:      pluginID,
		PackageDigest: digest,
		Version:       version,
		Reason:        reason,
		Serial:        nextSerial,
		IssuedAtMs:    now.UnixMilli(),
	}

	nextBundle := cloneBundle(s.bundle)
	kept := make([]CatalogPluginEntry, 0, len(nextBundle.Plugins))
	matched := make([]CatalogPluginEntry, 0)

	for _, entry := range nextBundle.Plugins {
		if matchesRevocationTarget(entry, pluginID, version, digest) {
			matched = append(matched, entry)
			if !removeFromCatalog {
				kept = append(kept, entry)
			}
		} else {
			kept = append(kept, entry)
		}
	}

	nextBundle.Plugins = kept
	nextBundle.Revocations = append(nextBundle.Revocations, revEntry)
	nextBundle.SchemaVersion = CatalogSchemaVersion
	nextBundle.Serial = nextSerial
	nextBundle.IssuedAtMs = now.UnixMilli()
	nextBundle.ExpiresAtMs = now.Add(s.bundleTTL).UnixMilli()

	encoded, err := encodeCanonicalJSON(nextBundle)
	if err != nil {
		return RevokeResult{}, err
	}
	if err := writeBytesAtomic(s.indexPath(), encoded, 0o644); err != nil {
		return RevokeResult{}, err
	}

	if err := s.updateIndexSignatureLocked(req.Signature); err != nil {
		return RevokeResult{}, err
	}

	s.bundle = nextBundle
	s.indexBytes = encoded
	s.indexETag = computeStrongETag(encoded)

	var deletedMirrors []string
	if req.DeleteMirror {
		deletedSet := make(map[string]struct{})
		for _, entry := range matched {
			if relName := extractFilenameFromDownloadURL(entry.DownloadURL); relName != "" {
				if p, err := s.safePackageFilePath(entry.ID, entry.Version, relName); err == nil {
					if err := os.Remove(p); err == nil {
						deletedSet[entry.DownloadURL] = struct{}{}
						cleanupEmptyParents(filepath.Dir(p), s.packagesDir())
					}
				}
			}
		}
		// If targeting a specific plugin/version (or whole plugin) whose entry was already removed,
		// also prune remaining mirrored .bfpkg files when no specific digest filter restricts it.
		if digest == "" {
			if version != "" {
				if verDir, err := s.safePackageVersionDir(pluginID, version); err == nil {
					if entries, readErr := os.ReadDir(verDir); readErr == nil {
						for _, de := range entries {
							if de.IsDir() || !strings.HasSuffix(strings.ToLower(de.Name()), ".bfpkg") {
								continue
							}
							if p, pErr := s.safePackageFilePath(pluginID, version, de.Name()); pErr == nil {
								if os.Remove(p) == nil {
									deletedSet[fmt.Sprintf("/plugins/packages/%s/%s/%s", pluginID, version, de.Name())] = struct{}{}
								}
							}
						}
						cleanupEmptyParents(verDir, s.packagesDir())
					}
				}
			} else {
				if pluginDir, err := s.safePackagePluginDir(pluginID); err == nil {
					_ = filepath.WalkDir(pluginDir, func(path string, d os.DirEntry, walkErr error) error {
						if walkErr != nil || d.IsDir() {
							return nil
						}
						if strings.HasSuffix(strings.ToLower(d.Name()), ".bfpkg") {
							if rel, rErr := filepath.Rel(s.packagesDir(), path); rErr == nil {
								if os.Remove(path) == nil {
									deletedSet["/plugins/packages/"+filepath.ToSlash(rel)] = struct{}{}
								}
							}
						}
						return nil
					})
					_ = os.RemoveAll(pluginDir)
				}
			}
		}
		for item := range deletedSet {
			deletedMirrors = append(deletedMirrors, item)
		}
		sort.Strings(deletedMirrors)
	}

	removedCount := 0
	if removeFromCatalog {
		removedCount = len(matched)
	}

	return RevokeResult{
		OK:             true,
		Serial:         nextSerial,
		ETag:           s.indexETag,
		RemovedCount:   removedCount,
		DeletedMirrors: deletedMirrors,
		Revocation:     revEntry,
	}, nil
}

// ResolvePackage validates path segments, prevents traversal, and returns the archived .bfpkg
// file path along with its verified lowercase SHA-256 hex checksum.
func (s *Service) ResolvePackage(pluginID, version, filename string) (string, string, error) {
	if err := validatePluginID(pluginID); err != nil {
		return "", "", NewErrorWithCause(ErrCodeBadRequest, "Invalid pluginId", err.Error(), ErrInvalidPath)
	}
	if err := validateVersion(version); err != nil {
		return "", "", NewErrorWithCause(ErrCodeBadRequest, "Invalid version", err.Error(), ErrInvalidPath)
	}
	if err := validatePackageFilename(filename); err != nil {
		return "", "", NewErrorWithCause(ErrCodeBadRequest, "Invalid package filename", err.Error(), ErrInvalidPath)
	}

	targetPath, err := s.safePackageFilePath(pluginID, version, filename)
	if err != nil {
		return "", "", err
	}

	info, err := os.Lstat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", "", NewErrorWithCause(ErrCodeNotFound, "Plugin package not found", "", ErrNotFound)
		}
		return "", "", NewError(ErrCodeInternal, "Failed to inspect plugin package", err.Error())
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return "", "", NewErrorWithCause(ErrCodeBadRequest, "Invalid package file type", "", ErrInvalidPath)
	}

	expectedURL := fmt.Sprintf("/plugins/packages/%s/%s/%s", pluginID, version, filename)
	s.mu.RLock()
	cachedSHA := ""
	for _, entry := range s.bundle.Plugins {
		if entry.ID == pluginID && entry.Version == version && entry.DownloadURL == expectedURL {
			cachedSHA = entry.DownloadSHA256
			break
		}
	}
	s.mu.RUnlock()

	if cachedSHA != "" {
		return targetPath, cachedSHA, nil
	}

	computedSHA, err := computeFileSHA256(targetPath)
	if err != nil {
		return "", "", NewError(ErrCodeInternal, "Failed to hash plugin package", err.Error())
	}
	return targetPath, computedSHA, nil
}

// RecordCompatVote deduplicates votes by HMAC-SHA256(secret, installId|deviceHash|pluginId|version|spbVersion)
// with a sliding-window per-key rate guard, updating votes idempotently without inflating totals.
func (s *Service) RecordCompatVote(req CompatVoteRequest) (CompatVoteResponse, error) {
	installID := strings.TrimSpace(req.InstallID)
	deviceHash := strings.TrimSpace(req.DeviceHash)
	pluginID := strings.TrimSpace(req.PluginID)
	version := strings.TrimSpace(req.Version)
	host := strings.ToLower(strings.TrimSpace(req.Host))
	spbVersion := strings.TrimSpace(req.SPBVersion)

	if installID == "" || len(installID) > 128 {
		return CompatVoteResponse{}, NewError(ErrCodeValidation, "installId must be 1..128 characters", "")
	}
	if deviceHash == "" || len(deviceHash) > 128 {
		return CompatVoteResponse{}, NewError(ErrCodeValidation, "deviceHash must be 1..128 characters", "")
	}
	if err := validatePluginID(pluginID); err != nil {
		return CompatVoteResponse{}, err
	}
	if err := validateVersion(version); err != nil {
		return CompatVoteResponse{}, err
	}
	if host != "" {
		if _, ok := validHosts[host]; !ok {
			return CompatVoteResponse{}, NewError(ErrCodeValidation, "Invalid host", host)
		}
	}
	if spbVersion == "" || !spbVersionPattern.MatchString(spbVersion) {
		return CompatVoteResponse{}, NewError(ErrCodeValidation, "Invalid spbVersion", spbVersion)
	}

	dedupKey := s.computeVoteDedupKey(installID, deviceHash, pluginID, version, spbVersion)

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowFunc().UTC()
	if !s.allowVoteRateLocked(dedupKey, now) {
		return CompatVoteResponse{}, NewErrorWithCause(
			ErrCodeRateLimited,
			ErrRateLimited.Message,
			"Compatibility vote rate limit exceeded for this device/plugin combination",
			ErrRateLimited,
		)
	}

	_, existed := s.votesByKey[dedupKey]
	nextVotes := make(map[string]storedVoteRecord, len(s.votesByKey)+1)
	for k, v := range s.votesByKey {
		nextVotes[k] = v
	}
	nextVotes[dedupKey] = storedVoteRecord{
		PluginID:    pluginID,
		Version:     version,
		Host:        host,
		SPBVersion:  spbVersion,
		Works:       req.Works,
		UpdatedAtMs: now.UnixMilli(),
	}

	if err := s.persistVotes(nextVotes); err != nil {
		return CompatVoteResponse{}, err
	}
	s.votesByKey = nextVotes

	summary := s.buildCompatSummaryLocked(pluginID, now)
	return CompatVoteResponse{
		OK:      true,
		Updated: existed,
		Summary: summary,
	}, nil
}

// GetCompatSummary returns aggregated deduplicated compatibility votes for a plugin.
func (s *Service) GetCompatSummary(pluginID string) (CompatSummary, error) {
	trimmed := strings.TrimSpace(pluginID)
	if err := validatePluginID(trimmed); err != nil {
		return CompatSummary{}, err
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	return s.buildCompatSummaryLocked(trimmed, s.nowFunc().UTC()), nil
}

// GetPluginDetail returns detailed version metadata, version-scoped compatibility summary,
// and revocation status for a published plugin version (§8.2).
func (s *Service) GetPluginDetail(pluginID, version string) (PluginVersionDetail, error) {
	cleanID := strings.TrimSpace(pluginID)
	if err := validatePluginID(cleanID); err != nil {
		return PluginVersionDetail{}, NewErrorWithCause(ErrCodeBadRequest, "Invalid pluginId", err.Error(), ErrInvalidPath)
	}
	cleanVer := strings.TrimSpace(version)
	if err := validateVersion(cleanVer); err != nil {
		return PluginVersionDetail{}, NewErrorWithCause(ErrCodeBadRequest, "Invalid version", err.Error(), ErrInvalidPath)
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	return s.buildPluginDetailLocked(cleanID, cleanVer)
}

// GetPluginDetailJSON returns deterministic canonical JSON bytes and a strong SHA-256 ETag
// for GET /plugins/details/{pluginId}/{version}.json (§8.2).
func (s *Service) GetPluginDetailJSON(pluginID, version string) ([]byte, string, error) {
	detail, err := s.GetPluginDetail(pluginID, version)
	if err != nil {
		return nil, "", err
	}
	encoded, err := encodeCanonicalJSON(detail)
	if err != nil {
		return nil, "", err
	}
	return encoded, computeStrongETag(encoded), nil
}

// GetPluginQuality returns a transparent quality breakdown for a plugin (§8.3),
// including sample sufficiency (>= 10) and review trigger (> 15% confirmed failure rate).
func (s *Service) GetPluginQuality(pluginID string) (QualityBreakdown, error) {
	cleanID := strings.TrimSpace(pluginID)
	if err := validatePluginID(cleanID); err != nil {
		return QualityBreakdown{}, NewErrorWithCause(ErrCodeBadRequest, "Invalid pluginId", err.Error(), ErrInvalidPath)
	}

	s.mu.RLock()
	defer s.mu.RUnlock()

	now := s.nowFunc().UTC()
	summary := s.buildCompatSummaryLocked(cleanID, now)

	var (
		hasCatalogEntry bool
		latestEntry     CatalogPluginEntry
	)
	for _, entry := range s.bundle.Plugins {
		if entry.ID != cleanID {
			continue
		}
		if !hasCatalogEntry || compareSemver(entry.Version, latestEntry.Version) > 0 {
			latestEntry = entry
			hasCatalogEntry = true
		}
	}

	latestVersion := ""
	if hasCatalogEntry {
		latestVersion = latestEntry.Version
	} else {
		for _, b := range summary.Entries {
			if latestVersion == "" || compareSemver(b.Version, latestVersion) > 0 {
				latestVersion = b.Version
			}
		}
	}

	sampleCount := summary.TotalVotes
	compatWorks := summary.WorksCount
	compatBroken := summary.BrokenCount
	sampleSufficient := sampleCount >= MinQualitySampleCount

	confirmedFailureRate := 0.0
	if sampleCount > 0 {
		confirmedFailureRate = roundTo4Decimals(float64(compatBroken) / float64(sampleCount))
	}

	// Exact integer comparison avoids IEEE-754 boundary drift at 0.15 (e.g. 3/20 == 0.15 is NOT > 0.15).
	reviewTriggered := sampleSufficient && compatBroken*100 > sampleCount*15

	qualityScore := 0.0
	if hasCatalogEntry && latestEntry.QualityScore > 0 {
		qualityScore = latestEntry.QualityScore
	} else if sampleSufficient && sampleCount > 0 {
		qualityScore = math.Round((1.0-float64(compatBroken)/float64(sampleCount))*1000) / 10
	}

	buckets := make([]QualityBucket, 0, len(summary.Entries))
	for _, b := range summary.Entries {
		rate := 0.0
		if b.TotalVotes > 0 {
			rate = roundTo4Decimals(float64(b.BrokenCount) / float64(b.TotalVotes))
		}
		buckets = append(buckets, QualityBucket{
			PluginID:    b.PluginID,
			Version:     b.Version,
			Host:        b.Host,
			SPBVersion:  b.SPBVersion,
			WorksCount:  b.WorksCount,
			BrokenCount: b.BrokenCount,
			TotalVotes:  b.TotalVotes,
			FailureRate: rate,
		})
	}

	return QualityBreakdown{
		PluginID:             cleanID,
		LatestVersion:        latestVersion,
		QualityScore:         qualityScore,
		SampleCount:          sampleCount,
		CompatWorks:          compatWorks,
		CompatBroken:         compatBroken,
		ConfirmedFailureRate: confirmedFailureRate,
		SampleSufficient:     sampleSufficient,
		ReviewTriggered:      reviewTriggered,
		Buckets:              buckets,
		UpdatedAtMs:          summary.UpdatedAtMs,
	}, nil
}

// SubmitReport validates and atomically persists a copyright/DMCA/abuse takedown report.
func (s *Service) SubmitReport(req AbuseReportRequest) (AbuseReportRecord, error) {
	pluginID := strings.TrimSpace(req.PluginID)
	if err := validatePluginID(pluginID); err != nil {
		return AbuseReportRecord{}, err
	}
	version := strings.TrimSpace(req.Version)
	if version != "" {
		if err := validateVersion(version); err != nil {
			return AbuseReportRecord{}, err
		}
	}
	category := strings.ToLower(strings.TrimSpace(req.Category))
	if _, ok := validReportCategories[category]; !ok {
		return AbuseReportRecord{}, NewError(
			ErrCodeValidation,
			"category must be one of copyright, malicious, broken, other",
			category,
		)
	}
	reason := strings.TrimSpace(req.Reason)
	if reason == "" {
		return AbuseReportRecord{}, NewError(ErrCodeValidation, "reason is required", "")
	}
	if len(reason) > 2000 {
		return AbuseReportRecord{}, NewError(ErrCodeValidation, "reason exceeds 2000 characters", "")
	}
	contact := strings.TrimSpace(req.ReporterContact)
	if len(contact) > 256 {
		return AbuseReportRecord{}, NewError(ErrCodeValidation, "reporterContact exceeds 256 characters", "")
	}

	reportID, err := generateRecordID("rep")
	if err != nil {
		return AbuseReportRecord{}, NewError(ErrCodeInternal, "Failed to generate report ID", err.Error())
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowFunc().UTC()
	record := AbuseReportRecord{
		ID:              reportID,
		PluginID:        pluginID,
		Version:         version,
		Category:        category,
		Reason:          reason,
		ReporterContact: contact,
		CreatedAtMs:     now.UnixMilli(),
		Status:          ReportStatusOpen,
	}

	nextReports := make([]AbuseReportRecord, len(s.reports)+1)
	copy(nextReports, s.reports)
	nextReports[len(s.reports)] = record

	if err := s.persistReports(nextReports); err != nil {
		return AbuseReportRecord{}, err
	}
	s.reports = nextReports
	return record, nil
}

// ListReports returns all stored copyright/DMCA/abuse reports ordered newest-first.
func (s *Service) ListReports() []AbuseReportRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]AbuseReportRecord, len(s.reports))
	copy(out, s.reports)
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAtMs == out[j].CreatedAtMs {
			return out[i].ID > out[j].ID
		}
		return out[i].CreatedAtMs > out[j].CreatedAtMs
	})
	return out
}

func (s *Service) computeVoteDedupKey(installID, deviceHash, pluginID, version, spbVersion string) string {
	mac := hmac.New(sha256.New, s.hmacSecret)
	payload := strings.Join([]string{installID, deviceHash, pluginID, version, spbVersion}, "|")
	_, _ = mac.Write([]byte(payload))
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *Service) allowVoteRateLocked(key string, now time.Time) bool {
	cutoff := now.Add(-s.voteRateWindow)
	history := s.voteWindows[key]
	kept := history[:0]
	for _, ts := range history {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) >= s.voteRateMax {
		s.voteWindows[key] = kept
		return false
	}
	kept = append(kept, now)
	s.voteWindows[key] = kept

	// Opportunistically bound map size if many distinct keys accumulate.
	if len(s.voteWindows) > 10000 {
		for k, times := range s.voteWindows {
			active := false
			for _, ts := range times {
				if ts.After(cutoff) {
					active = true
					break
				}
			}
			if !active {
				delete(s.voteWindows, k)
			}
		}
	}
	return true
}

func (s *Service) buildCompatSummaryLocked(pluginID string, now time.Time) CompatSummary {
	return s.buildFilteredCompatSummaryLocked(pluginID, "", now.UnixMilli())
}

func (s *Service) buildFilteredCompatSummaryLocked(pluginID, versionFilter string, fallbackUpdatedAtMs int64) CompatSummary {
	type bucketKey struct {
		version    string
		spbVersion string
	}
	buckets := make(map[bucketKey]*CompatBucket)
	var latestUpdate int64

	for _, vote := range s.votesByKey {
		if vote.PluginID != pluginID {
			continue
		}
		if versionFilter != "" && vote.Version != versionFilter {
			continue
		}
		bk := bucketKey{version: vote.Version, spbVersion: vote.SPBVersion}
		b, exists := buckets[bk]
		if !exists {
			b = &CompatBucket{
				PluginID:   pluginID,
				Version:    vote.Version,
				Host:       vote.Host,
				SPBVersion: vote.SPBVersion,
			}
			buckets[bk] = b
		} else if b.Host == "" && vote.Host != "" {
			b.Host = vote.Host
		}
		if vote.Works {
			b.WorksCount++
		} else {
			b.BrokenCount++
		}
		b.TotalVotes++
		if vote.UpdatedAtMs > latestUpdate {
			latestUpdate = vote.UpdatedAtMs
		}
	}

	entries := make([]CompatBucket, 0, len(buckets))
	totalVotes := 0
	totalWorks := 0
	totalBroken := 0
	for _, b := range buckets {
		entries = append(entries, *b)
		totalVotes += b.TotalVotes
		totalWorks += b.WorksCount
		totalBroken += b.BrokenCount
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Version == entries[j].Version {
			return entries[i].SPBVersion < entries[j].SPBVersion
		}
		return entries[i].Version < entries[j].Version
	})

	if latestUpdate == 0 {
		latestUpdate = fallbackUpdatedAtMs
	}

	return CompatSummary{
		PluginID:    pluginID,
		TotalVotes:  totalVotes,
		WorksCount:  totalWorks,
		BrokenCount: totalBroken,
		Entries:     entries,
		UpdatedAtMs: latestUpdate,
	}
}

func (s *Service) buildPluginDetailLocked(pluginID, version string) (PluginVersionDetail, error) {
	var (
		found bool
		entry CatalogPluginEntry
	)
	for _, candidate := range s.bundle.Plugins {
		if candidate.ID == pluginID && candidate.Version == version {
			entry = clonePluginEntry(candidate)
			found = true
			break
		}
	}
	if !found {
		return PluginVersionDetail{}, NewErrorWithCause(
			ErrCodeNotFound,
			"Plugin version not found",
			fmt.Sprintf("%s@%s", pluginID, version),
			ErrNotFound,
		)
	}

	// Use bundle.IssuedAtMs as deterministic fallback when there are no votes yet so ETag is stable.
	compat := s.buildFilteredCompatSummaryLocked(pluginID, version, s.bundle.IssuedAtMs)

	revStatus := PluginRevocationStatus{Revoked: false}
	for i := len(s.bundle.Revocations) - 1; i >= 0; i-- {
		rev := s.bundle.Revocations[i]
		if matchesRevocationTarget(entry, rev.PluginID, rev.Version, rev.PackageDigest) {
			revCopy := rev
			revStatus = PluginRevocationStatus{
				Revoked:    true,
				Reason:     rev.Reason,
				Serial:     rev.Serial,
				IssuedAtMs: rev.IssuedAtMs,
				Entry:      &revCopy,
			}
			break
		}
	}

	return PluginVersionDetail{
		SchemaVersion: s.bundle.SchemaVersion,
		CatalogSerial: s.bundle.Serial,
		IssuedAtMs:    s.bundle.IssuedAtMs,
		ExpiresAtMs:   s.bundle.ExpiresAtMs,
		Plugin:        entry,
		Compat:        compat,
		Revocation:    revStatus,
		Revoked:       revStatus.Revoked,
	}, nil
}

func clonePluginEntry(src CatalogPluginEntry) CatalogPluginEntry {
	out := src
	out.Hosts = append([]string{}, src.Hosts...)
	out.Runtimes = append([]string{}, src.Runtimes...)
	out.RequiresCapabilities = append([]string{}, src.RequiresCapabilities...)
	out.Permissions = PermissionList(append([]string{}, []string(src.Permissions)...))
	out.FallbackURLs = append([]string{}, src.FallbackURLs...)
	out.Tags = append([]string{}, src.Tags...)
	if src.Engines != nil {
		ec := *src.Engines
		out.Engines = &ec
	}
	return out
}

func roundTo4Decimals(val float64) float64 {
	return math.Round(val*10000) / 10000
}

// compareSemver compares two SemVer 2.0.0 version strings (ignoring +build metadata).
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func compareSemver(a, b string) int {
	pa, okA := parseSemverParts(a)
	pb, okB := parseSemverParts(b)
	if !okA || !okB {
		return strings.Compare(a, b)
	}
	for i := 0; i < 3; i++ {
		if pa.core[i] < pb.core[i] {
			return -1
		}
		if pa.core[i] > pb.core[i] {
			return 1
		}
	}
	// Release > prerelease.
	if len(pa.pre) == 0 && len(pb.pre) == 0 {
		return 0
	}
	if len(pa.pre) == 0 {
		return 1
	}
	if len(pb.pre) == 0 {
		return -1
	}
	minLen := len(pa.pre)
	if len(pb.pre) < minLen {
		minLen = len(pb.pre)
	}
	for i := 0; i < minLen; i++ {
		ai, bi := pa.pre[i], pb.pre[i]
		if ai == bi {
			continue
		}
		an, aNum := strconv.Atoi(ai)
		bn, bNum := strconv.Atoi(bi)
		switch {
		case aNum == nil && bNum == nil:
			if an < bn {
				return -1
			}
			return 1
		case aNum == nil && bNum != nil:
			return -1
		case aNum != nil && bNum == nil:
			return 1
		default:
			return strings.Compare(ai, bi)
		}
	}
	if len(pa.pre) < len(pb.pre) {
		return -1
	}
	if len(pa.pre) > len(pb.pre) {
		return 1
	}
	return 0
}

type semverParts struct {
	core [3]int
	pre  []string
}

func parseSemverParts(v string) (semverParts, bool) {
	trimmed := strings.TrimSpace(v)
	if idx := strings.IndexByte(trimmed, '+'); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	var preStr string
	if idx := strings.IndexByte(trimmed, '-'); idx >= 0 {
		preStr = trimmed[idx+1:]
		trimmed = trimmed[:idx]
	}
	nums := strings.Split(trimmed, ".")
	if len(nums) != 3 {
		return semverParts{}, false
	}
	var out semverParts
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(nums[i])
		if err != nil {
			return semverParts{}, false
		}
		out.core[i] = n
	}
	if preStr != "" {
		out.pre = strings.Split(preStr, ".")
	}
	return out, true
}

func (s *Service) updateIndexSignatureLocked(signatureOpt string) error {
	trimmed := strings.TrimSpace(signatureOpt)
	if trimmed == "" {
		// Remove any stale detached signature so we never serve a signature for an older index.json.
		if err := os.Remove(s.indexSignaturePath()); err != nil && !os.IsNotExist(err) {
			return NewError(ErrCodeInternal, "Failed to clear stale index signature", err.Error())
		}
		s.indexMinisig = nil
		return nil
	}
	sigBytes := []byte(trimmed + "\n")
	if err := writeBytesAtomic(s.indexSignaturePath(), sigBytes, 0o644); err != nil {
		return err
	}
	s.indexMinisig = sigBytes
	return nil
}

func (s *Service) persistVotes(votes map[string]storedVoteRecord) error {
	state := votesFileState{
		SchemaVersion: CatalogSchemaVersion,
		Votes:         votes,
	}
	encoded, err := encodeCanonicalJSON(state)
	if err != nil {
		return err
	}
	return writeBytesAtomic(s.votesPath(), encoded, 0o644)
}

func (s *Service) persistReports(reports []AbuseReportRecord) error {
	state := reportsFileState{
		SchemaVersion: CatalogSchemaVersion,
		Reports:       reports,
	}
	encoded, err := encodeCanonicalJSON(state)
	if err != nil {
		return err
	}
	return writeBytesAtomic(s.reportsPath(), encoded, 0o644)
}

func (s *Service) persistDigests(digests map[string]string) error {
	state := digestsFileState{
		SchemaVersion: CatalogSchemaVersion,
		Digests:       digests,
	}
	encoded, err := encodeCanonicalJSON(state)
	if err != nil {
		return err
	}
	return writeBytesAtomic(s.digestsPath(), encoded, 0o644)
}

func (s *Service) safePackagePluginDir(pluginID string) (string, error) {
	if err := validatePluginID(pluginID); err != nil {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Invalid pluginId", err.Error(), ErrInvalidPath)
	}
	return s.ensureWithinPackagesDir(filepath.Join(s.packagesDir(), pluginID))
}

func (s *Service) safePackageVersionDir(pluginID, version string) (string, error) {
	if err := validatePluginID(pluginID); err != nil {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Invalid pluginId", err.Error(), ErrInvalidPath)
	}
	if err := validateVersion(version); err != nil {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Invalid version", err.Error(), ErrInvalidPath)
	}
	return s.ensureWithinPackagesDir(filepath.Join(s.packagesDir(), pluginID, version))
}

func (s *Service) safePackageFilePath(pluginID, version, filename string) (string, error) {
	if err := validatePluginID(pluginID); err != nil {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Invalid pluginId", err.Error(), ErrInvalidPath)
	}
	if err := validateVersion(version); err != nil {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Invalid version", err.Error(), ErrInvalidPath)
	}
	if err := validatePackageFilename(filename); err != nil {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Invalid package filename", err.Error(), ErrInvalidPath)
	}
	return s.ensureWithinPackagesDir(filepath.Join(s.packagesDir(), pluginID, version, filename))
}

func (s *Service) ensureWithinPackagesDir(candidate string) (string, error) {
	absRoot, err := filepath.Abs(s.packagesDir())
	if err != nil {
		return "", NewError(ErrCodeInternal, "Failed to resolve packages root", err.Error())
	}
	absTarget, err := filepath.Abs(candidate)
	if err != nil {
		return "", NewError(ErrCodeInternal, "Failed to resolve package path", err.Error())
	}
	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil || rel == "." || rel == ".." ||
		strings.HasPrefix(rel, ".."+string(os.PathSeparator)) ||
		filepath.IsAbs(rel) {
		return "", NewErrorWithCause(ErrCodeBadRequest, "Path escapes packages directory", "", ErrInvalidPath)
	}
	return absTarget, nil
}

func sanitizeAndValidateEntry(meta CatalogPluginEntry) (CatalogPluginEntry, error) {
	entry := meta
	entry.ID = strings.TrimSpace(entry.ID)
	if err := validatePluginID(entry.ID); err != nil {
		return CatalogPluginEntry{}, err
	}

	entry.Version = strings.TrimSpace(entry.Version)
	if err := validateVersion(entry.Version); err != nil {
		return CatalogPluginEntry{}, err
	}

	entry.Publisher = strings.TrimSpace(entry.Publisher)
	if entry.Publisher == "" {
		if idx := strings.IndexByte(entry.ID, '.'); idx > 0 {
			entry.Publisher = entry.ID[:idx]
		}
	}
	if err := validatePublisher(entry.Publisher); err != nil {
		return CatalogPluginEntry{}, err
	}

	entry.PublisherID = strings.TrimSpace(entry.PublisherID)
	if entry.PublisherID == "" {
		entry.PublisherID = entry.Publisher
	}
	if len(entry.PublisherID) > 128 {
		return CatalogPluginEntry{}, NewError(ErrCodeValidation, "publisherId exceeds 128 characters", "")
	}

	entry.DisplayName.Zh = strings.TrimSpace(entry.DisplayName.Zh)
	entry.DisplayName.En = strings.TrimSpace(entry.DisplayName.En)
	if entry.DisplayName.IsEmpty() {
		return CatalogPluginEntry{}, NewError(ErrCodeValidation, "displayName is required", "")
	}
	entry.Description.Zh = strings.TrimSpace(entry.Description.Zh)
	entry.Description.En = strings.TrimSpace(entry.Description.En)

	entry.Category = strings.TrimSpace(entry.Category)
	if entry.Category == "" {
		entry.Category = "general"
	}
	entry.Slot = strings.TrimSpace(entry.Slot)
	entry.License = strings.TrimSpace(entry.License)
	entry.Repository = strings.TrimSpace(entry.Repository)

	entry.TrustTier = strings.ToLower(strings.TrimSpace(entry.TrustTier))
	if entry.TrustTier == "" {
		entry.TrustTier = "community"
	}
	if _, ok := validTrustTiers[entry.TrustTier]; !ok {
		return CatalogPluginEntry{}, NewError(ErrCodeValidation, "Invalid trustTier", entry.TrustTier)
	}

	entry.RiskLevel = strings.ToLower(strings.TrimSpace(entry.RiskLevel))
	if entry.RiskLevel == "" {
		entry.RiskLevel = "low"
	}
	if _, ok := validRiskLevels[entry.RiskLevel]; !ok {
		return CatalogPluginEntry{}, NewError(ErrCodeValidation, "Invalid riskLevel", entry.RiskLevel)
	}

	entry.Hosts = normalizeUniqueStrings(entry.Hosts)
	for i, h := range entry.Hosts {
		lower := strings.ToLower(h)
		if _, ok := validHosts[lower]; !ok {
			return CatalogPluginEntry{}, NewError(ErrCodeValidation, "Invalid host in hosts", h)
		}
		entry.Hosts[i] = lower
	}
	entry.Runtimes = normalizeUniqueStrings(entry.Runtimes)
	entry.RequiresCapabilities = normalizeUniqueStrings(entry.RequiresCapabilities)
	entry.Permissions = PermissionList(normalizeUniqueStrings([]string(entry.Permissions)))
	entry.FallbackURLs = normalizeUniqueStrings(entry.FallbackURLs)
	entry.Tags = normalizeUniqueStrings(entry.Tags)

	if entry.Engines == nil {
		entry.Engines = &EnginesSpec{
			BoomFlow:  ">=0.3.28",
			PluginAPI: 1,
		}
	} else {
		enginesCopy := *entry.Engines
		enginesCopy.BoomFlow = strings.TrimSpace(enginesCopy.BoomFlow)
		if enginesCopy.BoomFlow == "" {
			enginesCopy.BoomFlow = ">=0.3.28"
		}
		enginesCopy.Allegro = strings.TrimSpace(enginesCopy.Allegro)
		enginesCopy.Capture = strings.TrimSpace(enginesCopy.Capture)
		if enginesCopy.PluginAPI == 0 {
			enginesCopy.PluginAPI = 1
		}
		entry.Engines = &enginesCopy
	}

	entry.DownloadSHA256 = strings.ToLower(strings.TrimSpace(entry.DownloadSHA256))
	if entry.DownloadSHA256 != "" && !sha256HexPattern.MatchString(entry.DownloadSHA256) {
		return CatalogPluginEntry{}, NewError(ErrCodeValidation, "Invalid downloadSha256", entry.DownloadSHA256)
	}

	return entry, nil
}

func validateSafeSegment(value, label string) error {
	if value == "" {
		return NewError(ErrCodeValidation, fmt.Sprintf("%s is required", label), "")
	}
	if value == "." || value == ".." ||
		strings.Contains(value, "..") ||
		strings.ContainsAny(value, `/\:%*?|"<>`+"\x00") ||
		strings.HasPrefix(value, ".") ||
		strings.HasSuffix(value, ".") ||
		strings.HasSuffix(value, " ") {
		return NewError(ErrCodeValidation, fmt.Sprintf("Invalid %s", label), value)
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return NewError(ErrCodeValidation, fmt.Sprintf("Control character in %s", label), value)
		}
	}
	if isWindowsReservedDeviceName(value) {
		return NewError(ErrCodeValidation, fmt.Sprintf("%s matches a reserved device name", label), value)
	}
	return nil
}

func validatePluginID(id string) error {
	if err := validateSafeSegment(id, "pluginId"); err != nil {
		return err
	}
	if !pluginIDPattern.MatchString(id) {
		return NewError(ErrCodeValidation, "Invalid pluginId format (expected publisher.name)", id)
	}
	return nil
}

func validatePublisher(publisher string) error {
	if err := validateSafeSegment(publisher, "publisher"); err != nil {
		return err
	}
	if !publisherPattern.MatchString(publisher) {
		return NewError(ErrCodeValidation, "Invalid publisher format", publisher)
	}
	return nil
}

func validateVersion(version string) error {
	if err := validateSafeSegment(version, "version"); err != nil {
		return err
	}
	if !versionPattern.MatchString(version) {
		return NewError(ErrCodeValidation, "Invalid semver version", version)
	}
	return nil
}

func validatePackageFilename(filename string) error {
	if err := validateSafeSegment(filename, "filename"); err != nil {
		return err
	}
	if !packageFilenamePattern.MatchString(filename) {
		return NewError(ErrCodeValidation, "Invalid .bfpkg filename", filename)
	}
	return nil
}

func isWindowsReservedDeviceName(segment string) bool {
	stem := segment
	if idx := strings.IndexByte(segment, '.'); idx >= 0 {
		stem = segment[:idx]
	}
	_, reserved := windowsReservedDeviceNames[strings.ToUpper(stem)]
	return reserved
}

func matchesRevocationTarget(entry CatalogPluginEntry, pluginID, version, digest string) bool {
	if entry.ID != pluginID {
		return false
	}
	if version != "" && entry.Version != version {
		return false
	}
	if digest != "" && !strings.EqualFold(entry.DownloadSHA256, digest) {
		return false
	}
	return true
}

func extractFilenameFromDownloadURL(downloadURL string) string {
	trimmed := strings.TrimSpace(downloadURL)
	if trimmed == "" {
		return ""
	}
	parts := strings.Split(trimmed, "/")
	if len(parts) == 0 {
		return ""
	}
	last := parts[len(parts)-1]
	if validatePackageFilename(last) != nil {
		return ""
	}
	return last
}

func cleanupEmptyParents(dir, stopAt string) {
	absStop, err := filepath.Abs(stopAt)
	if err != nil {
		return
	}
	cur, err := filepath.Abs(dir)
	if err != nil {
		return
	}
	for cur != absStop && strings.HasPrefix(cur, absStop+string(os.PathSeparator)) {
		entries, err := os.ReadDir(cur)
		if err != nil || len(entries) > 0 {
			return
		}
		if err := os.Remove(cur); err != nil {
			return
		}
		cur = filepath.Dir(cur)
	}
}

func normalizeBundle(bundle *CatalogBundle) {
	if bundle.SchemaVersion == 0 {
		bundle.SchemaVersion = CatalogSchemaVersion
	}
	if bundle.Plugins == nil {
		bundle.Plugins = []CatalogPluginEntry{}
	}
	for i := range bundle.Plugins {
		if bundle.Plugins[i].Hosts == nil {
			bundle.Plugins[i].Hosts = []string{}
		}
		if bundle.Plugins[i].Runtimes == nil {
			bundle.Plugins[i].Runtimes = []string{}
		}
		if bundle.Plugins[i].RequiresCapabilities == nil {
			bundle.Plugins[i].RequiresCapabilities = []string{}
		}
		if bundle.Plugins[i].Permissions == nil {
			bundle.Plugins[i].Permissions = PermissionList{}
		}
		if bundle.Plugins[i].FallbackURLs == nil {
			bundle.Plugins[i].FallbackURLs = []string{}
		}
		if bundle.Plugins[i].Tags == nil {
			bundle.Plugins[i].Tags = []string{}
		}
	}
	if bundle.Revocations == nil {
		bundle.Revocations = []RevocationEntry{}
	}
}

func cloneBundle(src CatalogBundle) CatalogBundle {
	out := CatalogBundle{
		SchemaVersion: src.SchemaVersion,
		Serial:        src.Serial,
		IssuedAtMs:    src.IssuedAtMs,
		ExpiresAtMs:   src.ExpiresAtMs,
		Plugins:       make([]CatalogPluginEntry, len(src.Plugins)),
		Revocations:   make([]RevocationEntry, len(src.Revocations)),
	}
	copy(out.Plugins, src.Plugins)
	copy(out.Revocations, src.Revocations)
	return out
}

func sortCatalogEntries(entries []CatalogPluginEntry) {
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].ID == entries[j].ID {
			return entries[i].Version < entries[j].Version
		}
		return entries[i].ID < entries[j].ID
	})
}

func versionKey(pluginID, version string) string {
	return pluginID + "@" + version
}

func computeStrongETag(data []byte) string {
	sum := sha256.Sum256(data)
	return fmt.Sprintf("\"sha256-%s\"", hex.EncodeToString(sum[:]))
}

func computeFileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func generateRecordID(prefix string) (string, error) {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return prefix + "_" + hex.EncodeToString(buf), nil
}

func encodeCanonicalJSON(value any) ([]byte, error) {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return nil, NewError(ErrCodeInternal, "Failed to encode JSON", err.Error())
	}
	return append(raw, '\n'), nil
}

func readJSONFile(path string, target any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return NewError(ErrCodeInternal, "Failed to read persisted JSON file", err.Error())
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, target); err != nil {
		return NewError(ErrCodeInternal, "Failed to decode persisted JSON file", err.Error())
	}
	return nil
}

func writeBytesAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return NewError(ErrCodeInternal, "Failed to create directory", err.Error())
	}
	tmpFile, err := os.CreateTemp(dir, filepath.Base(path)+".tmp-*")
	if err != nil {
		return NewError(ErrCodeInternal, "Failed to create temp file", err.Error())
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return NewError(ErrCodeInternal, "Failed to write temp file", err.Error())
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return NewError(ErrCodeInternal, "Failed to sync temp file", err.Error())
	}
	if err := tmpFile.Close(); err != nil {
		return NewError(ErrCodeInternal, "Failed to close temp file", err.Error())
	}
	_ = os.Chmod(tmpPath, perm)
	if err := os.Rename(tmpPath, path); err != nil {
		return NewError(ErrCodeInternal, "Failed to atomically replace file", err.Error())
	}
	cleanup = false
	return nil
}
