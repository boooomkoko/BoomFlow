package ota

import "time"

const (
	ReleaseKindResource = "resource"
	ReleaseKindApp      = "app"
)

type ServiceConfig struct {
	DataDir         string
	PublicBaseURL   string
	DownloadBaseURL string
	ChunkSize       int64
	MaxUploadSize   int64
}

type InitUploadRequest struct {
	Channel  string `json:"channel"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	Version  string `json:"version"`
	Filename string `json:"filename"`
	Size     int64  `json:"size"`
	SHA256   string `json:"sha256"`
}

type InitUploadResponse struct {
	UploadID  string `json:"uploadId"`
	ChunkSize int64  `json:"chunkSize"`
	Offset    int64  `json:"offset"`
}

type UploadChunkRequest struct {
	UploadID    string
	Start       int64
	End         int64
	Total       int64
	ChunkSHA256 string
	Data        []byte
}

type UploadChunkResponse struct {
	Offset int64 `json:"offset"`
}

type CompleteUploadResponse struct {
	UploadID string `json:"uploadId"`
	Offset   int64  `json:"offset"`
	Complete bool   `json:"complete"`
}

type ExternalArtifact struct {
	Filename string `json:"filename"`
	Size     int64  `json:"size,omitempty"`
	SHA256   string `json:"sha256,omitempty"`
}

type PublishReleaseRequest struct {
	Channel           string             `json:"channel"`
	Platform          string             `json:"platform"`
	Arch              string             `json:"arch"`
	Version           string             `json:"version"`
	Notes             string             `json:"notes,omitempty"`
	UploadIDs         []string           `json:"uploadIds,omitempty"`
	ExternalArtifacts []ExternalArtifact `json:"externalArtifacts,omitempty"`
	DownloadBaseURL   string             `json:"downloadBaseUrl,omitempty"`
	UpdaterArtifact   string             `json:"updaterArtifact,omitempty"`
	UpdaterSignature  string             `json:"updaterSignature,omitempty"`
}

type ReleaseRecord struct {
	Kind             string           `json:"kind"`
	Channel          string           `json:"channel"`
	Platform         string           `json:"platform"`
	Arch             string           `json:"arch"`
	Version          string           `json:"version"`
	Files            []string         `json:"files"`
	FileSizes        map[string]int64 `json:"fileSizes,omitempty"`
	DownloadBaseURL  string           `json:"downloadBaseUrl,omitempty"`
	Notes            string           `json:"notes,omitempty"`
	UpdaterArtifact  string           `json:"updaterArtifact,omitempty"`
	UpdaterSignature string           `json:"updaterSignature,omitempty"`
	PublishedAt      time.Time        `json:"publishedAt"`
}

type UploadRecord struct {
	ID          string     `json:"id"`
	Channel     string     `json:"channel"`
	Platform    string     `json:"platform"`
	Arch        string     `json:"arch"`
	Version     string     `json:"version"`
	Filename    string     `json:"filename"`
	Size        int64      `json:"size"`
	SHA256      string     `json:"sha256"`
	Offset      int64      `json:"offset"`
	TempPath    string     `json:"tempPath"`
	CreatedAt   time.Time  `json:"createdAt"`
	UpdatedAt   time.Time  `json:"updatedAt"`
	CompletedAt *time.Time `json:"completedAt,omitempty"`
}

type LatestReleaseResponse struct {
	Kind            string    `json:"kind"`
	Channel         string    `json:"channel"`
	Platform        string    `json:"platform"`
	Arch            string    `json:"arch"`
	Version         string    `json:"version"`
	PublishedAt     time.Time `json:"publishedAt"`
	LatestYmlURL    string    `json:"latestYmlUrl,omitempty"`
	FeedURLTemplate string    `json:"feedUrlTemplate,omitempty"`
	Files           []string  `json:"files"`
}

type TauriUpdateResponse struct {
	Version   string `json:"version"`
	URL       string `json:"url"`
	Signature string `json:"signature"`
	Notes     string `json:"notes,omitempty"`
	PubDate   string `json:"pub_date,omitempty"`
}

type StartupTelemetryRequest struct {
	SchemaVersion  int    `json:"schemaVersion,omitempty"`
	InstallationID string `json:"installationId"`
	MachineIDHash  string `json:"machineIdHash,omitempty"`
	AppVersion     string `json:"appVersion"`
	Channel        string `json:"channel,omitempty"`
	Platform       string `json:"platform,omitempty"`
	Arch           string `json:"arch,omitempty"`
	TauriTarget    string `json:"tauriTarget,omitempty"`
	OSName         string `json:"osName,omitempty"`
	OSVersion      string `json:"osVersion,omitempty"`
	OSArch         string `json:"osArch,omitempty"`
	Locale         string `json:"locale,omitempty"`
	Timezone       string `json:"timezone,omitempty"`
	CadenceVersion string `json:"cadenceVersion,omitempty"`
	AllegroVersion string `json:"allegroVersion,omitempty"`
	CaptureVersion string `json:"captureVersion,omitempty"`
	AllegroPresent bool   `json:"allegroPresent,omitempty"`
	CapturePresent bool   `json:"capturePresent,omitempty"`
	AllegroRunning bool   `json:"allegroRunning,omitempty"`
	CaptureRunning bool   `json:"captureRunning,omitempty"`
	DevMode        bool   `json:"devMode,omitempty"`
}

type StartupTelemetryResponse struct {
	OK bool `json:"ok"`
}

type TelemetryClientRecord struct {
	IDHash         string    `json:"idHash"`
	MachineHash    string    `json:"machineHash,omitempty"`
	FirstSeenAt    time.Time `json:"firstSeenAt"`
	LastSeenAt     time.Time `json:"lastSeenAt"`
	LaunchCount    int64     `json:"launchCount"`
	AppVersion     string    `json:"appVersion"`
	Channel        string    `json:"channel"`
	Platform       string    `json:"platform"`
	Arch           string    `json:"arch"`
	TauriTarget    string    `json:"tauriTarget"`
	OSName         string    `json:"osName"`
	OSVersion      string    `json:"osVersion"`
	OSArch         string    `json:"osArch"`
	Locale         string    `json:"locale"`
	Timezone       string    `json:"timezone"`
	CadenceVersion string    `json:"cadenceVersion"`
	AllegroVersion string    `json:"allegroVersion"`
	CaptureVersion string    `json:"captureVersion"`
	AllegroPresent bool      `json:"allegroPresent"`
	CapturePresent bool      `json:"capturePresent"`
	AllegroRunning bool      `json:"allegroRunning"`
	CaptureRunning bool      `json:"captureRunning"`
	BuildMode      string    `json:"buildMode"`
}

type TelemetryBucket struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

type TelemetryDailyPoint struct {
	Date     string `json:"date"`
	NewCount int    `json:"newCount"`
}

type TelemetryClientSummary struct {
	IDShort        string    `json:"idShort"`
	MachineShort   string    `json:"machineShort,omitempty"`
	FirstSeenAt    time.Time `json:"firstSeenAt"`
	LastSeenAt     time.Time `json:"lastSeenAt"`
	LaunchCount    int64     `json:"launchCount"`
	AppVersion     string    `json:"appVersion"`
	Channel        string    `json:"channel"`
	Platform       string    `json:"platform"`
	Arch           string    `json:"arch"`
	OSName         string    `json:"osName"`
	OSVersion      string    `json:"osVersion"`
	OSShort        string    `json:"osShort"`
	OSArch         string    `json:"osArch"`
	Locale         string    `json:"locale"`
	Timezone       string    `json:"timezone"`
	CadenceVersion string    `json:"cadenceVersion"`
	AllegroVersion string    `json:"allegroVersion"`
	CaptureVersion string    `json:"captureVersion"`
	AllegroPresent bool      `json:"allegroPresent"`
	CapturePresent bool      `json:"capturePresent"`
	AllegroRunning bool      `json:"allegroRunning"`
	CaptureRunning bool      `json:"captureRunning"`
	BuildMode      string    `json:"buildMode"`
}

type TelemetrySummary struct {
	TotalInstallations int                      `json:"totalInstallations"`
	TotalMachines      int                      `json:"totalMachines"`
	ActiveToday        int                      `json:"activeToday"`
	Active7Days        int                      `json:"active7Days"`
	Active30Days       int                      `json:"active30Days"`
	NewToday           int                      `json:"newToday"`
	New7Days           int                      `json:"new7Days"`
	CadenceIdentified  int                      `json:"cadenceIdentified"`
	CadenceMismatch    int                      `json:"cadenceMismatch"`
	StartupCount       int64                    `json:"startupCount"`
	LastStartupAt      *time.Time               `json:"lastStartupAt,omitempty"`
	ByAppVersion       []TelemetryBucket        `json:"byAppVersion"`
	ByChannel          []TelemetryBucket        `json:"byChannel"`
	ByPlatform         []TelemetryBucket        `json:"byPlatform"`
	ByArch             []TelemetryBucket        `json:"byArch"`
	ByOS               []TelemetryBucket        `json:"byOs"`
	ByOSFamily         []TelemetryBucket        `json:"byOsFamily"`
	ByOSVersion        []TelemetryBucket        `json:"byOsVersion"`
	ByOSArch           []TelemetryBucket        `json:"byOsArch"`
	ByLocale           []TelemetryBucket        `json:"byLocale"`
	ByTimezone         []TelemetryBucket        `json:"byTimezone"`
	ByCadenceVersion   []TelemetryBucket        `json:"byCadenceVersion"`
	ByCadenceSuite     []TelemetryBucket        `json:"byCadenceSuite"`
	ByAllegroVersion   []TelemetryBucket        `json:"byAllegroVersion"`
	ByCaptureVersion   []TelemetryBucket        `json:"byCaptureVersion"`
	ByBuildMode        []TelemetryBucket        `json:"byBuildMode"`
	ByLaunchTier       []TelemetryBucket        `json:"byLaunchTier"`
	DailyNew           []TelemetryDailyPoint    `json:"dailyNew"`
	RecentClients      []TelemetryClientSummary `json:"recentClients"`
}

const (
	MaxCommunityQRBytes         = 10 * 1024 * 1024 // 10 MiB
	DefaultWeChatGroupValidDays = 7
	MaxWeChatGroupValidDays     = 30
)

type WeChatGroupQRRecord struct {
	Filename    string    `json:"filename"`
	ContentType string    `json:"contentType"`
	Size        int64     `json:"size"`
	SHA256      string    `json:"sha256"`
	Note        string    `json:"note,omitempty"`
	UploadedAt  time.Time `json:"uploadedAt"`
	ExpiresAt   time.Time `json:"expiresAt"`
}

type WeChatGroupQRStatus struct {
	Configured       bool       `json:"configured"`
	ImageURL         string     `json:"imageUrl,omitempty"`
	ImagePath        string     `json:"imagePath,omitempty"`
	Filename         string     `json:"filename,omitempty"`
	ContentType      string     `json:"contentType,omitempty"`
	Size             int64      `json:"size,omitempty"`
	SHA256           string     `json:"sha256,omitempty"`
	MetaTag          string     `json:"metaTag,omitempty"`
	Note             string     `json:"note,omitempty"`
	UploadedAt       *time.Time `json:"uploadedAt,omitempty"`
	ExpiresAt        *time.Time `json:"expiresAt,omitempty"`
	Expired          bool       `json:"expired"`
	RemainingSeconds int64      `json:"remainingSeconds"`
}

type SaveWeChatGroupQRRequest struct {
	Data      []byte
	ValidDays int
	ExpiresAt *time.Time
	Note      string
}

type UpdateWeChatGroupQRMetaRequest struct {
	ValidDays int
	ExpiresAt *time.Time
	Note      *string
}
