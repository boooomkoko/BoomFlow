package plugins

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
)

const (
	CatalogSchemaVersion   = 1
	DefaultBundleTTL       = 30 * 24 * time.Hour
	DefaultMaxPackageBytes = 50 * 1024 * 1024 // 50 MiB (aligned with SafeUnpackLimits)
	DefaultVoteRateMax     = 10
	DefaultVoteRateWindow  = time.Minute

	MinQualitySampleCount         = 10
	QualityFailureReviewThreshold = 0.15

	ReportCategoryCopyright = "copyright"
	ReportCategoryMalicious = "malicious"
	ReportCategoryBroken    = "broken"
	ReportCategoryOther     = "other"

	ReportStatusOpen = "open"
)

// LocalizedText stores bilingual Chinese/English catalog strings.
// Unmarshaling also accepts a plain JSON string for publisher convenience.
type LocalizedText struct {
	Zh string `json:"zh,omitempty"`
	En string `json:"en,omitempty"`
}

func (t *LocalizedText) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*t = LocalizedText{}
		return nil
	}
	if trimmed[0] == '"' {
		var plain string
		if err := json.Unmarshal(trimmed, &plain); err != nil {
			return err
		}
		plain = strings.TrimSpace(plain)
		t.Zh = plain
		t.En = plain
		return nil
	}
	type alias LocalizedText
	var decoded alias
	if err := json.Unmarshal(trimmed, &decoded); err != nil {
		return err
	}
	t.Zh = strings.TrimSpace(decoded.Zh)
	t.En = strings.TrimSpace(decoded.En)
	return nil
}

func (t LocalizedText) IsEmpty() bool {
	return strings.TrimSpace(t.Zh) == "" && strings.TrimSpace(t.En) == ""
}

// EnginesSpec declares host/API compatibility bounds matching Manifest v1.
type EnginesSpec struct {
	BoomFlow  string `json:"boomflow,omitempty"`
	PluginAPI int    `json:"pluginApi,omitempty"`
	Allegro   string `json:"allegro,omitempty"`
	Capture   string `json:"capture,omitempty"`
}

// PermissionList marshals as a canonical non-null JSON string array.
// Unmarshaling accepts either a string array (e.g. ["allegro.read"]) or a Manifest v1
// permission object (e.g. {"allegro.read": "Read board", "network": false}).
type PermissionList []string

func (p PermissionList) MarshalJSON() ([]byte, error) {
	if p == nil {
		return []byte("[]"), nil
	}
	return json.Marshal([]string(p))
}

func (p *PermissionList) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*p = []string{}
		return nil
	}
	switch trimmed[0] {
	case '[':
		var list []string
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return err
		}
		*p = normalizeUniqueStrings(list)
		return nil
	case '{':
		var raw map[string]any
		if err := json.Unmarshal(trimmed, &raw); err != nil {
			return err
		}
		granted := make([]string, 0, len(raw))
		for key, val := range raw {
			name := strings.TrimSpace(key)
			if name == "" {
				continue
			}
			switch v := val.(type) {
			case bool:
				if v {
					granted = append(granted, name)
				}
			case string:
				if strings.TrimSpace(v) != "" {
					granted = append(granted, name)
				}
			case map[string]any:
				granted = append(granted, name)
			}
		}
		sort.Strings(granted)
		*p = normalizeUniqueStrings(granted)
		return nil
	default:
		return fmt.Errorf("permissions must be a JSON array or object")
	}
}

// CatalogBundle is the signed atomic v1 catalog snapshot served at /plugins/index.json.
type CatalogBundle struct {
	SchemaVersion int                  `json:"schemaVersion"`
	Serial        uint64               `json:"serial"`
	IssuedAtMs    int64                `json:"issuedAtMs"`
	ExpiresAtMs   int64                `json:"expiresAtMs"`
	Plugins       []CatalogPluginEntry `json:"plugins"`
	Revocations   []RevocationEntry    `json:"revocations"`
}

// CatalogPluginEntry describes a single published plugin version inside CatalogBundle.
type CatalogPluginEntry struct {
	ID                   string         `json:"id"`
	Publisher            string         `json:"publisher"`
	PublisherID          string         `json:"publisherId"`
	Version              string         `json:"version"`
	DisplayName          LocalizedText  `json:"displayName"`
	Description          LocalizedText  `json:"description"`
	Category             string         `json:"category"`
	Slot                 string         `json:"slot,omitempty"`
	Hosts                []string       `json:"hosts"`
	Runtimes             []string       `json:"runtimes"`
	TrustTier            string         `json:"trustTier"`
	RiskLevel            string         `json:"riskLevel"`
	IsOpaque             bool           `json:"isOpaque"`
	License              string         `json:"license,omitempty"`
	Repository           string         `json:"repository,omitempty"`
	Engines              *EnginesSpec   `json:"engines,omitempty"`
	RequiresCapabilities []string       `json:"requiresCapabilities"`
	Permissions          PermissionList `json:"permissions"`
	DownloadURL          string         `json:"downloadUrl"`
	FallbackURLs         []string       `json:"fallbackUrls"`
	DownloadSHA256       string         `json:"downloadSha256"`
	SizeBytes            int64          `json:"sizeBytes"`
	QualityScore         float64        `json:"qualityScore"`
	Tags                 []string       `json:"tags"`
}

// RevocationEntry matches the BoomFlow desktop client's RevocationEntry contract.
type RevocationEntry struct {
	PluginID      string `json:"pluginId"`
	PackageDigest string `json:"packageDigest,omitempty"`
	Version       string `json:"version,omitempty"`
	Reason        string `json:"reason"`
	Serial        uint64 `json:"serial"`
	IssuedAtMs    int64  `json:"issuedAtMs"`
}

// CompatVoteRequest records a single device's compatibility feedback for a plugin/SPB pair.
type CompatVoteRequest struct {
	InstallID  string `json:"installId"`
	DeviceHash string `json:"deviceHash"`
	PluginID   string `json:"pluginId"`
	Version    string `json:"version"`
	Host       string `json:"host"`
	SPBVersion string `json:"spbVersion"`
	Works      bool   `json:"works"`
}

// CompatBucket holds deduplicated vote totals for one (pluginId, version, spbVersion) tuple.
type CompatBucket struct {
	PluginID    string `json:"pluginId"`
	Version     string `json:"version"`
	Host        string `json:"host,omitempty"`
	SPBVersion  string `json:"spbVersion"`
	WorksCount  int    `json:"worksCount"`
	BrokenCount int    `json:"brokenCount"`
	TotalVotes  int    `json:"totalVotes"`
}

// CompatSummary aggregates deduplicated compatibility votes for a plugin.
type CompatSummary struct {
	PluginID    string         `json:"pluginId"`
	TotalVotes  int            `json:"totalVotes"`
	WorksCount  int            `json:"worksCount"`
	BrokenCount int            `json:"brokenCount"`
	Entries     []CompatBucket `json:"entries"`
	UpdatedAtMs int64          `json:"updatedAtMs"`
}

// CompatVoteResponse is returned by POST /api/public/plugins/compat-vote.
type CompatVoteResponse struct {
	OK      bool          `json:"ok"`
	Updated bool          `json:"updated"`
	Summary CompatSummary `json:"summary"`
}

// PluginRevocationStatus reports whether a specific plugin version is covered by an active revocation.
type PluginRevocationStatus struct {
	Revoked    bool             `json:"revoked"`
	Reason     string           `json:"reason,omitempty"`
	Serial     uint64           `json:"serial,omitempty"`
	IssuedAtMs int64            `json:"issuedAtMs,omitempty"`
	Entry      *RevocationEntry `json:"entry,omitempty"`
}

// PluginVersionDetail is served by GET /plugins/details/{pluginId}/{version}.json (§8.2).
type PluginVersionDetail struct {
	SchemaVersion int                    `json:"schemaVersion"`
	CatalogSerial uint64                 `json:"catalogSerial"`
	IssuedAtMs    int64                  `json:"issuedAtMs"`
	ExpiresAtMs   int64                  `json:"expiresAtMs"`
	Plugin        CatalogPluginEntry     `json:"plugin"`
	Compat        CompatSummary          `json:"compat"`
	Revocation    PluginRevocationStatus `json:"revocation"`
	Revoked       bool                   `json:"revoked"`
}

// QualityBucket breaks down deduplicated compatibility samples per (version, host, spbVersion).
type QualityBucket struct {
	PluginID    string  `json:"pluginId"`
	Version     string  `json:"version"`
	Host        string  `json:"host,omitempty"`
	SPBVersion  string  `json:"spbVersion"`
	WorksCount  int     `json:"worksCount"`
	BrokenCount int     `json:"brokenCount"`
	TotalVotes  int     `json:"totalVotes"`
	FailureRate float64 `json:"failureRate"`
}

// QualityBreakdown is served by GET /api/public/plugins/quality/{pluginId} (§8.3).
type QualityBreakdown struct {
	PluginID             string          `json:"pluginId"`
	LatestVersion        string          `json:"latestVersion"`
	QualityScore         float64         `json:"qualityScore"`
	SampleCount          int             `json:"sampleCount"`
	CompatWorks          int             `json:"compatWorks"`
	CompatBroken         int             `json:"compatBroken"`
	ConfirmedFailureRate float64         `json:"confirmedFailureRate"`
	SampleSufficient     bool            `json:"sampleSufficient"`
	ReviewTriggered      bool            `json:"reviewTriggered"`
	Buckets              []QualityBucket `json:"buckets"`
	UpdatedAtMs          int64           `json:"updatedAtMs"`
}

// AbuseReportRequest is submitted by users for copyright/DMCA/malicious/broken takedowns.
type AbuseReportRequest struct {
	PluginID        string `json:"pluginId"`
	Version         string `json:"version,omitempty"`
	Category        string `json:"category"`
	Reason          string `json:"reason"`
	ReporterContact string `json:"reporterContact,omitempty"`
}

// AbuseReportRecord is persisted on disk and returned to admins.
type AbuseReportRecord struct {
	ID              string `json:"id"`
	PluginID        string `json:"pluginId"`
	Version         string `json:"version,omitempty"`
	Category        string `json:"category"`
	Reason          string `json:"reason"`
	ReporterContact string `json:"reporterContact,omitempty"`
	CreatedAtMs     int64  `json:"createdAtMs"`
	Status          string `json:"status"`
}

// PublishResult is returned by PublishPlugin / POST /api/admin/plugins/publish.
type PublishResult struct {
	OK     bool               `json:"ok"`
	Serial uint64             `json:"serial"`
	ETag   string             `json:"etag"`
	Plugin CatalogPluginEntry `json:"plugin"`
}

// RevokePluginRequest configures a revocation / DMCA takedown.
type RevokePluginRequest struct {
	PluginID          string `json:"pluginId"`
	Version           string `json:"version,omitempty"`
	PackageDigest     string `json:"packageDigest,omitempty"`
	Reason            string `json:"reason"`
	RemoveFromCatalog *bool  `json:"removeFromCatalog,omitempty"`
	DeleteMirror      bool   `json:"deleteMirror,omitempty"`
	Signature         string `json:"signature,omitempty"`
}

// RevokeResult is returned by RevokePlugin / POST /api/admin/plugins/revoke.
type RevokeResult struct {
	OK             bool            `json:"ok"`
	Serial         uint64          `json:"serial"`
	ETag           string          `json:"etag"`
	RemovedCount   int             `json:"removedCount"`
	DeletedMirrors []string        `json:"deletedMirrors,omitempty"`
	Revocation     RevocationEntry `json:"revocation"`
}

func normalizeUniqueStrings(values []string) []string {
	if len(values) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			continue
		}
		if _, exists := seen[trimmed]; exists {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}
