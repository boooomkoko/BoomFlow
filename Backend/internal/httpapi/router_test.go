package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"boomflow/backend/internal/config"
	"boomflow/backend/internal/ota"
)

func TestPublicArtifactRangeRequest(t *testing.T) {
	otaService := setupPublishedService(t, "0.1.0", "0123456789abcdef")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodGet, "/ota/stable/win32/x64/app.exe", nil)
	request.Header.Set("Range", "bytes=0-3")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusPartialContent {
		t.Fatalf("expected 206, got %d", recorder.Code)
	}
	if recorder.Body.String() != "0123" {
		t.Fatalf("unexpected range body: %q", recorder.Body.String())
	}
	if got := recorder.Header().Get("Cache-Control"); got != "public, max-age=86400" {
		t.Fatalf("unexpected artifact Cache-Control: %q", got)
	}
}

func TestPublicLatestRelease(t *testing.T) {
	otaService := setupPublishedService(t, "0.2.0", "app-v2")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodGet, "/api/public/releases/latest?channel=stable&platform=win32&arch=x64", nil)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recorder.Code)
	}
	response := ota.LatestReleaseResponse{}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	if response.Version != "0.2.0" {
		t.Fatalf("expected version 0.2.0, got %s", response.Version)
	}
}

func TestPublicLatestReleaseAllowsFlowOrigin(t *testing.T) {
	otaService := setupPublishedService(t, "0.2.0", "app-v2")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodGet, "/api/public/releases/latest?channel=stable&platform=win32&arch=x64", nil)
	request.Header.Set("Origin", "https://flow.boooom.cn")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recorder.Code)
	}
	if recorder.Header().Get("Access-Control-Allow-Origin") != "https://flow.boooom.cn" {
		t.Fatalf("expected flow origin to be allowed, got %q", recorder.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestPublicLatestReleaseCORSPreflight(t *testing.T) {
	otaService := setupPublishedService(t, "0.2.0", "app-v2")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodOptions, "/api/public/releases/latest?channel=stable&platform=win32&arch=x64", nil)
	request.Header.Set("Origin", "https://flow.boooom.cn")
	request.Header.Set("Access-Control-Request-Method", http.MethodGet)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", recorder.Code)
	}
	if recorder.Header().Get("Access-Control-Allow-Origin") != "https://flow.boooom.cn" {
		t.Fatalf("expected flow origin to be allowed, got %q", recorder.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestPublicTauriUpdaterRouteReturnsJSON(t *testing.T) {
	otaService := setupPublishedAppService(t, "0.2.0")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/0.1.0", nil)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recorder.Code)
	}
	response := ota.TauriUpdateResponse{}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("failed to decode updater response: %v", err)
	}
	if response.Version != "0.2.0" {
		t.Fatalf("expected version 0.2.0, got %s", response.Version)
	}
	if response.URL == "" || response.Signature == "" {
		t.Fatalf("expected URL and signature in updater response")
	}
	if got := recorder.Header().Get("Cache-Control"); got != "public, max-age=60" {
		t.Fatalf("unexpected updater Cache-Control: %q", got)
	}
}

func TestPublicTauriUpdaterRouteEncodesArtifactURL(t *testing.T) {
	service, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://updates.example.com",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	artifactName := "BoomFlow Desktop_0.2.0_x64-setup.exe"
	signature := []byte("untrusted comment: boomflow\nRWQexample-signature\ntrusted comment: timestamp:1710000000\n")
	uploadIDs := []string{
		uploadWithTarget(t, service, "stable", "windows", "x86_64", "0.2.0", artifactName, []byte("bundle-0.2.0")),
		uploadWithTarget(t, service, "stable", "windows", "x86_64", "0.2.0", artifactName+".sig", signature),
	}
	if _, err := service.PublishRelease(ota.PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "windows",
		Arch:      "x86_64",
		Version:   "0.2.0",
		UploadIDs: uploadIDs,
	}); err != nil {
		t.Fatalf("PublishRelease(app with spaces) failed: %v", err)
	}

	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, service)

	request := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/0.1.0", nil)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recorder.Code)
	}
	response := ota.TauriUpdateResponse{}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatalf("failed to decode updater response: %v", err)
	}
	if response.URL == "" || response.Signature == "" {
		t.Fatalf("expected URL and signature in updater response")
	}
	if response.URL != "https://updates.example.com/ota/stable/windows/x86_64/BoomFlow%20Desktop_0.2.0_x64-setup.exe" {
		t.Fatalf("unexpected encoded updater URL: %s", response.URL)
	}
}

func TestPublicTauriUpdaterRouteReturnsNoContentWhenUpToDate(t *testing.T) {
	otaService := setupPublishedAppService(t, "0.2.0")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/0.2.0", nil)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNoContent {
		t.Fatalf("expected 204, got %d", recorder.Code)
	}
}

func TestPublicTauriUpdaterArtifactStillServesFile(t *testing.T) {
	otaService := setupPublishedAppService(t, "0.2.0")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	request := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/boomflow_0.2.0_x64.nsis.zip", nil)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", recorder.Code)
	}
	if recorder.Body.String() != "bundle-0.2.0" {
		t.Fatalf("unexpected artifact body: %q", recorder.Body.String())
	}
}

func TestPublicStartupTelemetryAndAdminSummary(t *testing.T) {
	service, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://updates.example.com",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, service)

	body := []byte(`{"schemaVersion":2,"installationId":"client-test-001","machineIdHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","appVersion":"0.1.5","channel":"stable","platform":"windows","arch":"x86_64","osName":"windows","osVersion":"Windows 11 23H2 22631","locale":"zh-CN","cadenceVersion":"SPB_17.2","allegroPresent":true,"futureField":"accepted-for-forward-compatibility"}`)
	request := httptest.NewRequest(http.MethodPost, "/api/public/telemetry/startup", bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", recorder.Code, recorder.Body.String())
	}

	adminRequest := httptest.NewRequest(http.MethodGet, "/api/admin/telemetry/summary", nil)
	adminRequest.Header.Set("Authorization", "Bearer test-token")
	adminRecorder := httptest.NewRecorder()
	router.ServeHTTP(adminRecorder, adminRequest)
	if adminRecorder.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", adminRecorder.Code, adminRecorder.Body.String())
	}
	summary := ota.TelemetrySummary{}
	if err := json.Unmarshal(adminRecorder.Body.Bytes(), &summary); err != nil {
		t.Fatalf("failed to decode telemetry summary: %v", err)
	}
	if summary.TotalInstallations != 1 || summary.StartupCount != 1 {
		t.Fatalf("unexpected telemetry summary: %+v", summary)
	}
	if summary.TotalMachines != 1 {
		t.Fatalf("expected 1 machine, got %d", summary.TotalMachines)
	}
}

func TestAdminTelemetrySummaryRequiresToken(t *testing.T) {
	service, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://updates.example.com",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://updates.example.com",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, service)

	request := httptest.NewRequest(http.MethodGet, "/api/admin/telemetry/summary", nil)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", recorder.Code)
	}
}

func setupPublishedService(t *testing.T, version, appContent string) *ota.Service {
	t.Helper()
	service, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://updates.example.com",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	latestYML := []byte("version: " + version + "\npath: app.exe\nfiles:\n  - url: app.exe\n  - url: app.exe.blockmap\n")
	uploadIDs := []string{
		upload(t, service, version, "latest.yml", latestYML),
		upload(t, service, version, "app.exe", []byte(appContent)),
		upload(t, service, version, "app.exe.blockmap", []byte("blockmap-"+version)),
	}
	if _, err := service.PublishRelease(ota.PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "win32",
		Arch:      "x64",
		Version:   version,
		UploadIDs: uploadIDs,
	}); err != nil {
		t.Fatalf("PublishRelease failed: %v", err)
	}
	return service
}

func setupPublishedAppService(t *testing.T, version string) *ota.Service {
	t.Helper()
	service, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://updates.example.com",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	artifactName := "boomflow_" + version + "_x64.nsis.zip"
	signature := []byte("untrusted comment: boomflow\nRWQexample-signature\ntrusted comment: timestamp:1710000000\n")
	uploadIDs := []string{
		uploadWithTarget(t, service, "stable", "windows", "x86_64", version, artifactName, []byte("bundle-"+version)),
		uploadWithTarget(t, service, "stable", "windows", "x86_64", version, artifactName+".sig", signature),
	}
	if _, err := service.PublishRelease(ota.PublishReleaseRequest{
		Channel:   "stable",
		Platform:  "windows",
		Arch:      "x86_64",
		Version:   version,
		Notes:     "Desktop app release",
		UploadIDs: uploadIDs,
	}); err != nil {
		t.Fatalf("PublishRelease(app) failed: %v", err)
	}
	return service
}

func TestAdminDashboardAndRootRedirect(t *testing.T) {
	otaService := setupPublishedAppService(t, "0.2.0")
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://ota.flow.boooom.cn",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	rootReq := httptest.NewRequest(http.MethodGet, "/", nil)
	rootRec := httptest.NewRecorder()
	router.ServeHTTP(rootRec, rootReq)
	if rootRec.Code != http.StatusFound || rootRec.Header().Get("Location") != "/admin" {
		t.Fatalf("expected 302 redirect to /admin, got %d (%q)", rootRec.Code, rootRec.Header().Get("Location"))
	}

	req := httptest.NewRequest(http.MethodGet, "/admin", nil)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /admin, got %d", rec.Code)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("expected Cache-Control no-store on /admin, got %q", got)
	}
	body := rec.Body.Bytes()
	if bytes.Contains(body, []byte("/*__ADMIN_CSS__*/")) || bytes.Contains(body, []byte("/*__ADMIN_JS__*/")) {
		t.Fatalf("expected embedded CSS and JS placeholders to be replaced")
	}
	if !bytes.Contains(body, []byte("BoomFlow OTA")) {
		t.Fatalf("expected rendered admin HTML title")
	}
}

func TestAdminInfoAndUpdateReleaseNotes(t *testing.T) {
	otaService := setupPublishedAppService(t, "0.3.8")
	router := NewRouter(config.Config{
		HTTPAddr:        ":8080",
		PublicBaseURL:   "https://ota.flow.boooom.cn",
		DownloadBaseURL: "https://ota.flow.boooom.cn",
		DataDir:         filepath.Join(t.TempDir(), "unused"),
		AdminToken:      "test-token",
		ChunkSize:       4 * 1024 * 1024,
		MaxUploadSize:   2 * 1024 * 1024 * 1024,
	}, otaService)

	infoReq := httptest.NewRequest(http.MethodGet, "/api/admin/info", nil)
	infoReq.Header.Set("Authorization", "Bearer test-token")
	infoRec := httptest.NewRecorder()
	router.ServeHTTP(infoRec, infoReq)
	if infoRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /api/admin/info, got %d: %s", infoRec.Code, infoRec.Body.String())
	}
	var info struct {
		PublicBaseURL      string `json:"publicBaseUrl"`
		ReleaseCount       int    `json:"releaseCount"`
		TotalArtifactBytes int64  `json:"totalArtifactBytes"`
	}
	if err := json.Unmarshal(infoRec.Body.Bytes(), &info); err != nil {
		t.Fatalf("decode /api/admin/info: %v", err)
	}
	if info.PublicBaseURL != "https://ota.flow.boooom.cn" || info.ReleaseCount != 1 || info.TotalArtifactBytes <= 0 {
		t.Fatalf("unexpected admin info payload: %+v", info)
	}

	patchBody := bytes.NewBufferString(`{"channel":"stable","platform":"windows","arch":"x86_64","notes":"## Fixed\n- Faster updates"}`)
	patchReq := httptest.NewRequest(http.MethodPatch, "/api/admin/releases/notes", patchBody)
	patchReq.Header.Set("Authorization", "Bearer test-token")
	patchReq.Header.Set("Content-Type", "application/json")
	patchRec := httptest.NewRecorder()
	router.ServeHTTP(patchRec, patchReq)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for PATCH notes, got %d: %s", patchRec.Code, patchRec.Body.String())
	}

	checkReq := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/0.3.7", nil)
	checkRec := httptest.NewRecorder()
	router.ServeHTTP(checkRec, checkReq)
	if checkRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from updater route, got %d", checkRec.Code)
	}
	var update ota.TauriUpdateResponse
	if err := json.Unmarshal(checkRec.Body.Bytes(), &update); err != nil {
		t.Fatalf("decode updater response: %v", err)
	}
	if update.Notes != "## Fixed\n- Faster updates" {
		t.Fatalf("unexpected updated notes: %q", update.Notes)
	}
}

func TestExternalCDNPublishAndArtifactRedirect(t *testing.T) {
	otaService, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://ota.flow.boooom.cn",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	router := NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://ota.flow.boooom.cn",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)

	publishBody := bytes.NewBufferString(`{
		"channel": "stable",
		"platform": "windows",
		"arch": "x86_64",
		"version": "0.3.14",
		"notes": "DogeCloud CDN release",
		"downloadBaseUrl": "https://cdn.flow.boooom.cn",
		"updaterArtifact": "BoomFlow_0.3.14_x64-setup.exe",
		"updaterSignature": "sig-payload",
		"externalArtifacts": [
			{"filename": "BoomFlow_0.3.14_x64-setup.exe", "size": 8589312},
			{"filename": "BoomFlow_0.3.14_x64-setup.exe.sig", "size": 512}
		]
	}`)
	pubReq := httptest.NewRequest(http.MethodPost, "/api/admin/releases/publish", publishBody)
	pubReq.Header.Set("Authorization", "Bearer test-token")
	pubReq.Header.Set("Content-Type", "application/json")
	pubRec := httptest.NewRecorder()
	router.ServeHTTP(pubRec, pubReq)
	if pubRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for external publish, got %d: %s", pubRec.Code, pubRec.Body.String())
	}

	// Updater JSON points straight to DogeCloud CDN
	checkReq := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/0.3.13", nil)
	checkRec := httptest.NewRecorder()
	router.ServeHTTP(checkRec, checkReq)
	if checkRec.Code != http.StatusOK {
		t.Fatalf("expected 200 from updater route, got %d: %s", checkRec.Code, checkRec.Body.String())
	}
	var update ota.TauriUpdateResponse
	if err := json.Unmarshal(checkRec.Body.Bytes(), &update); err != nil {
		t.Fatalf("decode updater response: %v", err)
	}
	expectedURL := "https://cdn.flow.boooom.cn/ota/stable/windows/x86_64/BoomFlow_0.3.14_x64-setup.exe"
	if update.URL != expectedURL {
		t.Fatalf("expected CDN URL %q, got %q", expectedURL, update.URL)
	}

	// Direct artifact hit on ota-server redirects 302 to CDN
	dlReq := httptest.NewRequest(http.MethodGet, "/ota/stable/windows/x86_64/BoomFlow_0.3.14_x64-setup.exe", nil)
	dlRec := httptest.NewRecorder()
	router.ServeHTTP(dlRec, dlReq)
	if dlRec.Code != http.StatusFound {
		t.Fatalf("expected 302 redirect for external artifact, got %d", dlRec.Code)
	}
	if loc := dlRec.Header().Get("Location"); loc != expectedURL {
		t.Fatalf("expected redirect Location %q, got %q", expectedURL, loc)
	}
}

func TestAdminCDNStatusAndProbe(t *testing.T) {
	cdnServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Fatalf("expected HEAD probe, got %s", r.Method)
		}
		switch r.URL.Path {
		case "/ota/stable/windows/x86_64/BoomFlow_0.3.14_x64-setup.exe":
			w.Header().Set("Content-Length", "8589312")
			w.Header().Set("X-Cache-Lookup", "Cache Hit")
			w.Header().Set("Server", "tencent-cos")
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer cdnServer.Close()

	otaService, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://ota.flow.boooom.cn",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	server, router := newServerWithRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://ota.flow.boooom.cn",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService)
	server.cdnClient = cdnServer.Client()

	publishPayload := `{"channel":"stable","platform":"windows","arch":"x86_64","version":"0.3.14","notes":"CDN","downloadBaseUrl":"` + cdnServer.URL + `","updaterArtifact":"BoomFlow_0.3.14_x64-setup.exe","updaterSignature":"sig","externalArtifacts":[{"filename":"BoomFlow_0.3.14_x64-setup.exe","size":8589312},{"filename":"BoomFlow_0.3.14_x64-setup.exe.sig","size":512}]}`
	pubReq := httptest.NewRequest(http.MethodPost, "/api/admin/releases/publish", bytes.NewBufferString(publishPayload))
	pubReq.Header.Set("Authorization", "Bearer test-token")
	pubReq.Header.Set("Content-Type", "application/json")
	pubRec := httptest.NewRecorder()
	router.ServeHTTP(pubRec, pubReq)
	if pubRec.Code != http.StatusOK {
		t.Fatalf("publish failed: %d %s", pubRec.Code, pubRec.Body.String())
	}

	// 1. /api/admin/info includes CDN counts, domains, and split byte totals
	infoReq := httptest.NewRequest(http.MethodGet, "/api/admin/info", nil)
	infoReq.Header.Set("Authorization", "Bearer test-token")
	infoRec := httptest.NewRecorder()
	router.ServeHTTP(infoRec, infoReq)
	if infoRec.Code != http.StatusOK {
		t.Fatalf("info failed: %d %s", infoRec.Code, infoRec.Body.String())
	}
	var infoResp struct {
		CDNReleaseCount    int      `json:"cdnReleaseCount"`
		CDNDomains         []string `json:"cdnDomains"`
		CDNArtifactBytes   int64    `json:"cdnArtifactBytes"`
		LocalArtifactBytes int64    `json:"localArtifactBytes"`
	}
	if err := json.Unmarshal(infoRec.Body.Bytes(), &infoResp); err != nil {
		t.Fatalf("decode info: %v", err)
	}
	if infoResp.CDNReleaseCount != 1 || len(infoResp.CDNDomains) != 1 || infoResp.CDNDomains[0] != cdnServer.URL {
		t.Fatalf("unexpected CDN info: %+v", infoResp)
	}
	if infoResp.CDNArtifactBytes != 8589824 || infoResp.LocalArtifactBytes != 0 {
		t.Fatalf("unexpected split bytes: %+v", infoResp)
	}

	// 2. /api/admin/cdn/check requires auth
	unauthRec := httptest.NewRecorder()
	router.ServeHTTP(unauthRec, httptest.NewRequest(http.MethodGet, "/api/admin/cdn/check", nil))
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthRec.Code)
	}

	// 3. /api/admin/cdn/check probes the CDN artifact and validates size + headers
	chkReq := httptest.NewRequest(http.MethodGet, "/api/admin/cdn/check", nil)
	chkReq.Header.Set("Authorization", "Bearer test-token")
	chkRec := httptest.NewRecorder()
	router.ServeHTTP(chkRec, chkReq)
	if chkRec.Code != http.StatusOK {
		t.Fatalf("cdn check failed: %d %s", chkRec.Code, chkRec.Body.String())
	}
	var chkResp struct {
		Total   int                 `json:"total"`
		Healthy int                 `json:"healthy"`
		Items   []adminCDNCheckItem `json:"items"`
	}
	if err := json.Unmarshal(chkRec.Body.Bytes(), &chkResp); err != nil {
		t.Fatalf("decode cdn check: %v", err)
	}
	if chkResp.Total != 1 || chkResp.Healthy != 1 || len(chkResp.Items) != 1 {
		t.Fatalf("unexpected cdn check summary: %+v", chkResp)
	}
	item := chkResp.Items[0]
	if !item.OK || item.StatusCode != 200 || !item.SizeMatch || item.CacheStatus != "Cache Hit" || item.Server != "tencent-cos" {
		t.Fatalf("unexpected cdn check item: %+v", item)
	}
}

func upload(t *testing.T, service *ota.Service, version, filename string, content []byte) string {
	t.Helper()
	return uploadWithTarget(t, service, "stable", "win32", "x64", version, filename, content)
}

func uploadWithTarget(
	t *testing.T,
	service *ota.Service,
	channel, platform, arch, version, filename string,
	content []byte,
) string {
	t.Helper()
	request := ota.InitUploadRequest{
		Channel:  channel,
		Platform: platform,
		Arch:     arch,
		Version:  version,
		Filename: filename,
		Size:     int64(len(content)),
		SHA256:   shaHex(content),
	}
	initResponse, err := service.InitUpload(request)
	if err != nil {
		t.Fatalf("InitUpload failed: %v", err)
	}
	if _, err := service.UploadChunk(ota.UploadChunkRequest{
		UploadID:    initResponse.UploadID,
		Start:       0,
		End:         int64(len(content) - 1),
		Total:       int64(len(content)),
		ChunkSHA256: shaHex(content),
		Data:        content,
	}); err != nil {
		t.Fatalf("UploadChunk failed: %v", err)
	}
	if _, err := service.CompleteUpload(initResponse.UploadID); err != nil {
		t.Fatalf("CompleteUpload failed: %v", err)
	}
	return initResponse.UploadID
}

func shaHex(input []byte) string {
	hash := sha256.Sum256(input)
	return hex.EncodeToString(hash[:])
}
