package ota

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUploadChunkResumeAndOrdering(t *testing.T) {
	service := newTestService(t)
	content := []byte("hello-world")
	fileSHA := shaHex(content)

	initResponse, err := service.InitUpload(InitUploadRequest{
		Channel:  "stable",
		Platform: "win32",
		Arch:     "x64",
		Version:  "0.1.0",
		Filename: "app.exe",
		Size:     int64(len(content)),
		SHA256:   fileSHA,
	})
	if err != nil {
		t.Fatalf("InitUpload failed: %v", err)
	}

	firstChunk := content[:5]
	firstResponse, err := service.UploadChunk(UploadChunkRequest{
		UploadID:    initResponse.UploadID,
		Start:       0,
		End:         int64(len(firstChunk) - 1),
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(firstChunk),
		Data:        firstChunk,
	})
	if err != nil {
		t.Fatalf("UploadChunk first chunk failed: %v", err)
	}
	if firstResponse.Offset != 5 {
		t.Fatalf("unexpected offset after first chunk: %d", firstResponse.Offset)
	}

	_, err = service.UploadChunk(UploadChunkRequest{
		UploadID:    initResponse.UploadID,
		Start:       4,
		End:         7,
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(content[4:8]),
		Data:        content[4:8],
	})
	if err == nil {
		t.Fatalf("expected offset mismatch error")
	}
	apiError, ok := err.(*Error)
	if !ok || apiError.Code != ErrCodeOffsetMismatch {
		t.Fatalf("expected ErrCodeOffsetMismatch, got %v", err)
	}

	secondChunk := content[5:]
	secondResponse, err := service.UploadChunk(UploadChunkRequest{
		UploadID:    initResponse.UploadID,
		Start:       5,
		End:         int64(len(content) - 1),
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(secondChunk),
		Data:        secondChunk,
	})
	if err != nil {
		t.Fatalf("UploadChunk second chunk failed: %v", err)
	}
	if secondResponse.Offset != int64(len(content)) {
		t.Fatalf("unexpected offset after second chunk: %d", secondResponse.Offset)
	}

	if _, err := service.CompleteUpload(initResponse.UploadID); err != nil {
		t.Fatalf("CompleteUpload failed: %v", err)
	}
}

func TestCompleteUploadChecksumMismatch(t *testing.T) {
	service := newTestService(t)
	content := []byte("bad-checksum")

	initResponse, err := service.InitUpload(InitUploadRequest{
		Channel:  "stable",
		Platform: "win32",
		Arch:     "x64",
		Version:  "0.1.0",
		Filename: "app.exe",
		Size:     int64(len(content)),
		SHA256:   strings.Repeat("a", 64),
	})
	if err != nil {
		t.Fatalf("InitUpload failed: %v", err)
	}

	if _, err := service.UploadChunk(UploadChunkRequest{
		UploadID:    initResponse.UploadID,
		Start:       0,
		End:         int64(len(content) - 1),
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(content),
		Data:        content,
	}); err != nil {
		t.Fatalf("UploadChunk failed: %v", err)
	}

	_, err = service.CompleteUpload(initResponse.UploadID)
	if err == nil {
		t.Fatalf("expected checksum mismatch")
	}
	apiError, ok := err.(*Error)
	if !ok || apiError.Code != ErrCodeChecksumFailed {
		t.Fatalf("expected ErrCodeChecksumFailed, got %v", err)
	}
}

func TestPublishReleaseValidatesLatestDependencies(t *testing.T) {
	service := newTestService(t)

	latestYML := []byte("version: 0.1.0\npath: app.exe\nfiles:\n  - url: app.exe\n  - url: app.exe.blockmap\n")
	latestID := uploadAndComplete(t, service, "latest.yml", latestYML)
	appID := uploadAndComplete(t, service, "app.exe", []byte("binary-content"))

	_, err := service.PublishRelease(PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "win32",
		Arch:      "x64",
		Version:   "0.1.0",
		UploadIDs: []string{latestID, appID},
	})
	if err == nil {
		t.Fatalf("expected missing dependency error")
	}
	apiError, ok := err.(*Error)
	if !ok || apiError.Code != ErrCodeValidation {
		t.Fatalf("expected validation error, got %v", err)
	}
}

func TestPublishReleaseValidatesLatestPackageDependencies(t *testing.T) {
	service := newTestService(t)

	latestYML := []byte(
		"version: 0.1.0\npath: app.exe\nfiles:\n  - url: app.exe\npackages:\n  x64:\n    path: app-package.nsis.7z\n",
	)
	latestID := uploadAndComplete(t, service, "latest.yml", latestYML)
	appID := uploadAndComplete(t, service, "app.exe", []byte("binary-content"))

	_, err := service.PublishRelease(PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "win32",
		Arch:      "x64",
		Version:   "0.1.0",
		UploadIDs: []string{latestID, appID},
	})
	if err == nil {
		t.Fatalf("expected missing package dependency error")
	}
	apiError, ok := err.(*Error)
	if !ok || apiError.Code != ErrCodeValidation {
		t.Fatalf("expected validation error, got %v", err)
	}
}

func TestPublishReleaseReplacesLiveDirectory(t *testing.T) {
	service := newTestService(t)

	releaseOne := publishReleaseFixture(t, service, "0.1.0", "app-v1")
	if releaseOne.Version != "0.1.0" {
		t.Fatalf("unexpected version: %s", releaseOne.Version)
	}

	targetDir := filepath.Join(service.liveRoot(), "stable", "win32", "x64")
	if _, err := os.Stat(filepath.Join(targetDir, "app.exe")); err != nil {
		t.Fatalf("expected app.exe in live directory: %v", err)
	}

	releaseTwo := publishReleaseFixture(t, service, "0.1.1", "app-v2")
	if releaseTwo.Version != "0.1.1" {
		t.Fatalf("unexpected version: %s", releaseTwo.Version)
	}
	bytes, err := os.ReadFile(filepath.Join(targetDir, "app.exe"))
	if err != nil {
		t.Fatalf("failed to read live app.exe: %v", err)
	}
	if string(bytes) != "app-v2" {
		t.Fatalf("expected latest app content, got %q", string(bytes))
	}
}

func TestPublishReleaseAcceptsSignedUpdaterArtifacts(t *testing.T) {
	service := newTestService(t)

	artifactName := "boomflow_0.2.0_x64.nsis.zip"
	signature := []byte("untrusted comment: boomflow\nRWQexample-signature\ntrusted comment: timestamp:1710000000\n")
	artifactID := uploadAndCompleteWithTarget(
		t,
		service,
		"stable",
		"windows",
		"x86_64",
		"0.2.0",
		artifactName,
		[]byte("updater-bundle"),
	)
	signatureID := uploadAndCompleteWithTarget(
		t,
		service,
		"stable",
		"windows",
		"x86_64",
		"0.2.0",
		artifactName+".sig",
		signature,
	)

	release, err := service.PublishRelease(PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "windows",
		Arch:      "x86_64",
		Version:   "0.2.0",
		Notes:     "Bug fixes and OTA support",
		UploadIDs: []string{artifactID, signatureID},
	})
	if err != nil {
		t.Fatalf("PublishRelease failed: %v", err)
	}
	if release.Kind != ReleaseKindApp {
		t.Fatalf("expected app release kind, got %s", release.Kind)
	}
	if release.UpdaterArtifact != artifactName {
		t.Fatalf("expected updater artifact %s, got %s", artifactName, release.UpdaterArtifact)
	}
	if strings.TrimSpace(release.UpdaterSignature) == "" {
		t.Fatalf("expected updater signature to be recorded")
	}
	if len(release.Files) != 2 {
		t.Fatalf("expected 2 staged files, got %d", len(release.Files))
	}
}

func TestPublishExternalCDNReleaseAndUpdaterURL(t *testing.T) {
	service := newTestService(t)
	release, err := service.PublishRelease(PublishReleaseRequest{
		Channel:          "stable",
		Platform:         "windows",
		Arch:             "x86_64",
		Version:          "0.3.14",
		Notes:            "External CDN release",
		DownloadBaseURL:  "https://cdn.flow.boooom.cn",
		UpdaterArtifact:  "BoomFlow_0.3.14_x64-setup.exe",
		UpdaterSignature: "dW50cnVzdGVkIGNvbW1lbnQ6IGJvb21mbG93",
		ExternalArtifacts: []ExternalArtifact{
			{Filename: "BoomFlow_0.3.14_x64-setup.exe", Size: 8589312, SHA256: "abc123"},
			{Filename: "BoomFlow_0.3.14_x64-setup.exe.sig", Size: 512, SHA256: "def456"},
		},
	})
	if err != nil {
		t.Fatalf("PublishRelease(external) failed: %v", err)
	}
	if release.Kind != ReleaseKindApp {
		t.Fatalf("expected app kind, got %s", release.Kind)
	}
	if release.DownloadBaseURL != "https://cdn.flow.boooom.cn" {
		t.Fatalf("unexpected downloadBaseUrl: %q", release.DownloadBaseURL)
	}
	if release.FileSizes["BoomFlow_0.3.14_x64-setup.exe"] != 8589312 {
		t.Fatalf("unexpected file size map: %+v", release.FileSizes)
	}

	update, handled, err := service.TauriUpdaterRelease("stable", "windows", "x86_64", "0.3.13")
	if err != nil || !handled || update == nil {
		t.Fatalf("TauriUpdaterRelease failed: update=%+v handled=%v err=%v", update, handled, err)
	}
	expectedURL := "https://cdn.flow.boooom.cn/ota/stable/windows/x86_64/BoomFlow_0.3.14_x64-setup.exe"
	if update.URL != expectedURL {
		t.Fatalf("expected updater URL %q, got %q", expectedURL, update.URL)
	}

	redirectURL, ok := service.ResolveExternalArtifactURL("stable", "windows", "x86_64", "BoomFlow_0.3.14_x64-setup.exe")
	if !ok || redirectURL != expectedURL {
		t.Fatalf("expected redirect URL %q, got %q (ok=%v)", expectedURL, redirectURL, ok)
	}
}

func publishReleaseFixture(t *testing.T, service *Service, version, appContent string) *ReleaseRecord {
	t.Helper()
	latestYML := []byte("version: " + version + "\npath: app.exe\nfiles:\n  - url: app.exe\n  - url: app.exe.blockmap\n")
	latestID := uploadAndCompleteWithVersion(t, service, version, "latest.yml", latestYML)
	appID := uploadAndCompleteWithVersion(t, service, version, "app.exe", []byte(appContent))
	blockMapID := uploadAndCompleteWithVersion(t, service, version, "app.exe.blockmap", []byte("blockmap-"+version))
	release, err := service.PublishRelease(PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "win32",
		Arch:      "x64",
		Version:   version,
		UploadIDs: []string{latestID, appID, blockMapID},
	})
	if err != nil {
		t.Fatalf("PublishRelease failed: %v", err)
	}
	return release
}

func uploadAndComplete(t *testing.T, service *Service, filename string, content []byte) string {
	t.Helper()
	return uploadAndCompleteWithVersion(t, service, "0.1.0", filename, content)
}

func uploadAndCompleteWithVersion(t *testing.T, service *Service, version, filename string, content []byte) string {
	t.Helper()
	return uploadAndCompleteWithTarget(t, service, "stable", "win32", "x64", version, filename, content)
}

func uploadAndCompleteWithTarget(
	t *testing.T,
	service *Service,
	channel, platform, arch, version, filename string,
	content []byte,
) string {
	t.Helper()
	initResponse, err := service.InitUpload(InitUploadRequest{
		Channel:  channel,
		Platform: platform,
		Arch:     arch,
		Version:  version,
		Filename: filename,
		Size:     int64(len(content)),
		SHA256:   shaHex(content),
	})
	if err != nil {
		t.Fatalf("InitUpload(%s) failed: %v", filename, err)
	}
	if _, err := service.UploadChunk(UploadChunkRequest{
		UploadID:    initResponse.UploadID,
		Start:       0,
		End:         int64(len(content) - 1),
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(content),
		Data:        content,
	}); err != nil {
		t.Fatalf("UploadChunk(%s) failed: %v", filename, err)
	}
	if _, err := service.CompleteUpload(initResponse.UploadID); err != nil {
		t.Fatalf("CompleteUpload(%s) failed: %v", filename, err)
	}
	return initResponse.UploadID
}

func TestNewServiceValidation(t *testing.T) {
	tests := []struct {
		name   string
		config ServiceConfig
	}{
		{"empty DataDir", ServiceConfig{DataDir: "", ChunkSize: 1024, MaxUploadSize: 1024}},
		{"zero ChunkSize", ServiceConfig{DataDir: t.TempDir(), ChunkSize: 0, MaxUploadSize: 1024}},
		{"negative MaxUploadSize", ServiceConfig{DataDir: t.TempDir(), ChunkSize: 1024, MaxUploadSize: -1}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := NewService(tc.config)
			if err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
		})
	}
}

func TestLatestReleaseAfterPublish(t *testing.T) {
	service := newTestService(t)
	publishReleaseFixture(t, service, "1.0.0", "binary-v1")

	resp, found := service.LatestRelease("stable", "win32", "x64")
	if !found {
		t.Fatalf("expected release to be found")
	}
	if resp.Version != "1.0.0" {
		t.Fatalf("unexpected version: %s", resp.Version)
	}
	if resp.LatestYmlURL == "" {
		t.Fatalf("expected latestYmlUrl to be set")
	}
}

func TestTauriUpdaterReleaseReturnsUpdateAndNoContent(t *testing.T) {
	service := newTestService(t)
	publishAppReleaseFixture(t, service, "0.2.0")

	response, handled, err := service.TauriUpdaterRelease("stable", "windows", "x86_64", "0.1.0")
	if err != nil {
		t.Fatalf("TauriUpdaterRelease failed: %v", err)
	}
	if !handled {
		t.Fatalf("expected tauri updater route to be handled")
	}
	if response == nil {
		t.Fatalf("expected update response")
	}
	if response.Version != "0.2.0" {
		t.Fatalf("expected version 0.2.0, got %s", response.Version)
	}
	if !strings.Contains(response.URL, "/ota/stable/windows/x86_64/") {
		t.Fatalf("unexpected download URL: %s", response.URL)
	}
	if strings.TrimSpace(response.Signature) == "" {
		t.Fatalf("expected non-empty signature")
	}

	response, handled, err = service.TauriUpdaterRelease("stable", "windows", "x86_64", "0.2.0")
	if err != nil {
		t.Fatalf("TauriUpdaterRelease latest-version failed: %v", err)
	}
	if !handled {
		t.Fatalf("expected tauri updater route to stay handled")
	}
	if response != nil {
		t.Fatalf("expected no update when current version is already latest")
	}
}

func TestTauriUpdaterReleaseEncodesArtifactURL(t *testing.T) {
	service := newTestService(t)

	artifactName := "BoomFlow Desktop_0.2.0_x64-setup.exe"
	signature := []byte("untrusted comment: boomflow\nRWQexample-signature\ntrusted comment: timestamp:1710000000\n")
	artifactID := uploadAndCompleteWithTarget(
		t,
		service,
		"stable",
		"windows",
		"x86_64",
		"0.2.0",
		artifactName,
		[]byte("bundle-0.2.0"),
	)
	signatureID := uploadAndCompleteWithTarget(
		t,
		service,
		"stable",
		"windows",
		"x86_64",
		"0.2.0",
		artifactName+".sig",
		signature,
	)
	if _, err := service.PublishRelease(PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "windows",
		Arch:      "x86_64",
		Version:   "0.2.0",
		UploadIDs: []string{artifactID, signatureID},
	}); err != nil {
		t.Fatalf("PublishRelease(app with spaces) failed: %v", err)
	}

	response, handled, err := service.TauriUpdaterRelease("stable", "windows", "x86_64", "0.1.0")
	if err != nil {
		t.Fatalf("TauriUpdaterRelease failed: %v", err)
	}
	if !handled || response == nil {
		t.Fatalf("expected updater response to be handled")
	}
	if strings.Contains(response.URL, " ") {
		t.Fatalf("expected encoded updater URL, got %s", response.URL)
	}
	if !strings.Contains(response.URL, "BoomFlow%20Desktop_0.2.0_x64-setup.exe") {
		t.Fatalf("expected escaped artifact name in updater URL, got %s", response.URL)
	}
}

func TestLatestReleaseNotFound(t *testing.T) {
	service := newTestService(t)
	_, found := service.LatestRelease("stable", "win32", "x64")
	if found {
		t.Fatalf("expected release not found")
	}
}

func TestLatestReleaseEmptyParams(t *testing.T) {
	service := newTestService(t)
	_, found := service.LatestRelease("", "win32", "x64")
	if found {
		t.Fatalf("expected release not found for empty channel")
	}
}

func TestRecordStartupAggregatesTelemetry(t *testing.T) {
	service := newTestService(t)

	for i := 0; i < 2; i++ {
		if _, err := service.RecordStartup(StartupTelemetryRequest{
			InstallationID: "client-test-001",
			MachineIDHash:  strings.Repeat("a", 64),
			AppVersion:     "0.1.5",
			Channel:        "stable",
			Platform:       "windows",
			Arch:           "x86_64",
			OSName:         "windows",
			OSVersion:      "Windows 11 23H2 22631",
			OSArch:         "x86_64",
			Locale:         "zh-CN",
			Timezone:       "Asia/Shanghai",
			CadenceVersion: "SPB_17.2",
			AllegroVersion: "SPB_17.2",
			CaptureVersion: "SPB_17.2",
			AllegroPresent: true,
			CapturePresent: true,
		}); err != nil {
			t.Fatalf("RecordStartup failed: %v", err)
		}
	}
	if _, err := service.RecordStartup(StartupTelemetryRequest{
		InstallationID: "client-test-002",
		MachineIDHash:  strings.Repeat("b", 64),
		AppVersion:     "0.1.6",
		Channel:        "stable",
		Platform:       "windows",
		Arch:           "x86_64",
		OSName:         "windows",
		OSVersion:      "Windows 10 22H2 19045",
		OSArch:         "x86_64",
		Locale:         "en-US",
		Timezone:       "America/New_York",
		CadenceVersion: "SPB_24.1",
		AllegroVersion: "SPB_24.1",
		AllegroPresent: true,
	}); err != nil {
		t.Fatalf("RecordStartup(second client) failed: %v", err)
	}

	summary := service.TelemetrySummary()
	if summary.TotalInstallations != 2 {
		t.Fatalf("expected 2 installations, got %d", summary.TotalInstallations)
	}
	if summary.TotalMachines != 2 {
		t.Fatalf("expected 2 machines, got %d", summary.TotalMachines)
	}
	if summary.StartupCount != 3 {
		t.Fatalf("expected 3 startups, got %d", summary.StartupCount)
	}
	if summary.ActiveToday != 2 {
		t.Fatalf("expected 2 active today, got %d", summary.ActiveToday)
	}
	if len(summary.ByAppVersion) == 0 || summary.ByAppVersion[0].Name != "0.1.5" || summary.ByAppVersion[0].Count != 1 {
		t.Fatalf("unexpected app version buckets: %+v", summary.ByAppVersion)
	}
	if len(summary.ByCadenceVersion) == 0 || summary.ByCadenceVersion[0].Name != "SPB_17.2" || summary.ByCadenceVersion[0].Count != 1 {
		t.Fatalf("unexpected Cadence buckets: %+v", summary.ByCadenceVersion)
	}
	if len(summary.ByOSVersion) == 0 {
		t.Fatalf("expected OS version buckets")
	}
	if len(summary.RecentClients) != 2 {
		t.Fatalf("expected 2 recent clients, got %d", len(summary.RecentClients))
	}
	if summary.RecentClients[0].IDShort == "client-test-001" {
		t.Fatalf("expected client IDs to be hashed")
	}
	if len(summary.RecentClients[0].MachineShort) != 12 {
		t.Fatalf("expected short machine hash, got %q", summary.RecentClients[0].MachineShort)
	}
	if summary.NewToday != 2 || summary.New7Days != 2 {
		t.Fatalf("expected NewToday=2 New7Days=2, got %d / %d", summary.NewToday, summary.New7Days)
	}
	if summary.CadenceIdentified != 2 || summary.CadenceMismatch != 0 {
		t.Fatalf("expected CadenceIdentified=2 CadenceMismatch=0, got %d / %d", summary.CadenceIdentified, summary.CadenceMismatch)
	}
	if len(summary.ByOSFamily) != 2 {
		t.Fatalf("expected 2 OS family buckets, got %+v", summary.ByOSFamily)
	}
	if len(summary.ByCadenceSuite) != 2 {
		t.Fatalf("expected 2 Cadence suite buckets, got %+v", summary.ByCadenceSuite)
	}
	if len(summary.ByLaunchTier) != 2 {
		t.Fatalf("expected 2 launch tier buckets, got %+v", summary.ByLaunchTier)
	}
	if len(summary.DailyNew) != 14 || summary.DailyNew[13].NewCount != 2 {
		t.Fatalf("expected 14-day dailyNew ending with 2, got %+v", summary.DailyNew)
	}
}

func TestNormalizeTelemetryOSFamilyFixesWindows11AndMergesEditions(t *testing.T) {
	cases := []struct {
		osName string
		osVer  string
		want   string
		short  string
	}{
		{"windows", "Windows 10 Pro 26H2 26300", "Windows 11 26H2", "Win11 26H2"},
		{"windows", "Windows 10 Home China 26H2 26300", "Windows 11 26H2", "Win11 26H2"},
		{"windows", "Windows 10 Home China 24H2 26100", "Windows 11 24H2", "Win11 24H2"},
		{"windows", "Windows 10 Pro 23H2 22631", "Windows 11 23H2", "Win11 23H2"},
		{"windows", "Windows 10 Pro for Workstations 22H2 19045", "Windows 10 22H2", "Win10 22H2"},
		{"windows", "Windows 10 Pro 22621", "Windows 11 22H2", "Win11 22H2"},
		{"windows", "Windows Server 2022 21H2 20348", "Windows Server 21H2", "WinServer 21H2"},
		{"windows", "unknown", "Windows", "Windows"},
	}
	for _, tc := range cases {
		if got := normalizeTelemetryOSFamily(tc.osName, tc.osVer); got != tc.want {
			t.Fatalf("normalizeTelemetryOSFamily(%q, %q) = %q, want %q", tc.osName, tc.osVer, got, tc.want)
		}
		if got := formatTelemetryOSShort(tc.osName, tc.osVer); got != tc.short {
			t.Fatalf("formatTelemetryOSShort(%q, %q) = %q, want %q", tc.osName, tc.osVer, got, tc.short)
		}
	}
}

func TestRecordStartupRejectsInvalidInstallationID(t *testing.T) {
	service := newTestService(t)
	_, err := service.RecordStartup(StartupTelemetryRequest{
		InstallationID: "bad id with spaces",
		AppVersion:     "0.1.5",
	})
	if err == nil {
		t.Fatalf("expected invalid installation ID error")
	}
	apiError, ok := err.(*Error)
	if !ok || apiError.Code != ErrCodeValidation {
		t.Fatalf("expected validation error, got %v", err)
	}
}

func TestResolveArtifactPath(t *testing.T) {
	service := newTestService(t)
	publishReleaseFixture(t, service, "1.0.0", "binary-v1")

	artifactPath, err := service.ResolveArtifactPath("stable", "win32", "x64", "app.exe")
	if err != nil {
		t.Fatalf("expected artifact to be found: %v", err)
	}
	if artifactPath == "" {
		t.Fatalf("expected non-empty artifact path")
	}

	content, err := os.ReadFile(artifactPath)
	if err != nil {
		t.Fatalf("failed to read artifact: %v", err)
	}
	if string(content) != "binary-v1" {
		t.Fatalf("unexpected artifact content: %q", string(content))
	}
}

func TestResolveArtifactPathNotFound(t *testing.T) {
	service := newTestService(t)
	_, err := service.ResolveArtifactPath("stable", "win32", "x64", "missing.exe")
	if err == nil {
		t.Fatalf("expected not found error")
	}
}

func TestResolveArtifactPathEmptyParams(t *testing.T) {
	service := newTestService(t)
	_, err := service.ResolveArtifactPath("", "win32", "x64", "app.exe")
	if err == nil {
		t.Fatalf("expected validation error for empty channel")
	}
}

func TestUploadChunkEndExceedsTotal(t *testing.T) {
	service := newTestService(t)
	content := []byte("tiny")
	fileSHA := shaHex(content)

	initResp, err := service.InitUpload(InitUploadRequest{
		Channel: "stable", Platform: "win32", Arch: "x64",
		Version: "0.1.0", Filename: "app.exe",
		Size: int64(len(content)), SHA256: fileSHA,
	})
	if err != nil {
		t.Fatalf("InitUpload failed: %v", err)
	}

	_, err = service.UploadChunk(UploadChunkRequest{
		UploadID:    initResp.UploadID,
		Start:       0,
		End:         int64(len(content)),
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(content),
		Data:        content,
	})
	if err == nil {
		t.Fatalf("expected validation error for End >= Total")
	}
}

func TestCompleteUploadIdempotent(t *testing.T) {
	service := newTestService(t)
	content := []byte("idempotent-test")
	uploadID := uploadAndComplete(t, service, "app.exe", content)

	resp, err := service.CompleteUpload(uploadID)
	if err != nil {
		t.Fatalf("second CompleteUpload should succeed idempotently: %v", err)
	}
	if !resp.Complete {
		t.Fatalf("expected complete=true on second call")
	}
}

func publishAppReleaseFixture(t *testing.T, service *Service, version string) *ReleaseRecord {
	t.Helper()
	artifactName := "boomflow_" + version + "_x64.nsis.zip"
	signature := []byte("untrusted comment: boomflow\nRWQexample-signature\ntrusted comment: timestamp:1710000000\n")
	artifactID := uploadAndCompleteWithTarget(
		t,
		service,
		"stable",
		"windows",
		"x86_64",
		version,
		artifactName,
		[]byte("bundle-"+version),
	)
	signatureID := uploadAndCompleteWithTarget(
		t,
		service,
		"stable",
		"windows",
		"x86_64",
		version,
		artifactName+".sig",
		signature,
	)
	release, err := service.PublishRelease(PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "windows",
		Arch:      "x86_64",
		Version:   version,
		Notes:     "Desktop app release",
		UploadIDs: []string{artifactID, signatureID},
	})
	if err != nil {
		t.Fatalf("PublishRelease(app) failed: %v", err)
	}
	return release
}

func newTestService(t *testing.T) *Service {
	t.Helper()
	tempDir := t.TempDir()
	service, err := NewService(ServiceConfig{
		DataDir:       filepath.Join(tempDir, "ota"),
		PublicBaseURL: "https://updates.example.com",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	return service
}

func shaHex(input []byte) string {
	hash := sha256.Sum256(input)
	return hex.EncodeToString(hash[:])
}
