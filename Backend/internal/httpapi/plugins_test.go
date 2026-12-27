package httpapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"boomflow/backend/internal/config"
	"boomflow/backend/internal/ota"
	"boomflow/backend/internal/plugins"
)

func newPluginTestRouter(t *testing.T, voteRateMax int) (http.Handler, *plugins.Service) {
	t.Helper()
	dataDir := t.TempDir()

	otaService, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(dataDir, "ota"),
		PublicBaseURL: "https://ota.flow.boooom.cn",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("ota.NewService failed: %v", err)
	}

	pluginCfg := plugins.ServiceConfig{
		DataDir:        dataDir,
		VoteRateMax:    voteRateMax,
		VoteRateWindow: time.Minute,
	}
	pluginService, err := plugins.NewService(pluginCfg)
	if err != nil {
		t.Fatalf("plugins.NewService failed: %v", err)
	}

	router := NewRouterWithPlugins(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://ota.flow.boooom.cn",
		DataDir:       dataDir,
		AdminToken:    "plugin-admin-secret",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, otaService, pluginService)
	return router, pluginService
}

func makeTestPluginMeta(id, version string) plugins.CatalogPluginEntry {
	return plugins.CatalogPluginEntry{
		ID:          id,
		Publisher:   strings.SplitN(id, ".", 2)[0],
		PublisherID: "github:424242",
		Version:     version,
		DisplayName: plugins.LocalizedText{Zh: "板厂预设", En: "Fab Preset"},
		Description: plugins.LocalizedText{Zh: "一键应用嘉立创工艺参数", En: "One-click JLCPCB fab preset"},
		Category:    "asset",
		Slot:        "fabPreset",
		Hosts:       []string{"allegro"},
		Runtimes:    []string{"none"},
		TrustTier:   "official",
		RiskLevel:   "low",
		IsOpaque:    false,
		License:     "MIT",
		Repository:  "https://github.com/boooomkoko/boomflow-plugins",
		Engines: &plugins.EnginesSpec{
			BoomFlow:  ">=0.4.0",
			PluginAPI: 1,
			Allegro:   ">=16.6",
		},
		RequiresCapabilities: []string{"asset.fabPreset"},
		Permissions:          plugins.PermissionList{"allegro.read"},
		FallbackURLs:         []string{"https://cdn.jsdelivr.net/gh/boooomkoko/boomflow-plugins@main/jlc.bfpkg"},
		QualityScore:         98.0,
		Tags:                 []string{"jlc", "gerber"},
	}
}

func TestPluginCatalogFullLifecycle(t *testing.T) {
	router, _ := newPluginTestRouter(t, 10)

	// 1. Admin routes MUST require valid Bearer token
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/admin/plugins/publish"},
		{http.MethodPost, "/api/admin/plugins/revoke"},
		{http.MethodGet, "/api/admin/plugins/reports"},
	} {
		// No Authorization header
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s expected 401 without token, got %d", tc.method, tc.path, rec.Code)
		}
		// Wrong Authorization token
		reqBad := httptest.NewRequest(tc.method, tc.path, nil)
		reqBad.Header.Set("Authorization", "Bearer wrong-token")
		recBad := httptest.NewRecorder()
		router.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s expected 401 with wrong token, got %d", tc.method, tc.path, recBad.Code)
		}
	}

	// 2. Detached signature returns 404 before configured
	{
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/plugins/index.json.minisig", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for unconfigured index.json.minisig, got %d", rec.Code)
		}
	}

	// 3. Initial empty GET /plugins/index.json has valid v1 envelope + strong ETag
	var initialETag string
	{
		req := httptest.NewRequest(http.MethodGet, "/plugins/index.json", nil)
		req.Header.Set("Origin", "http://tauri.localhost")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for initial index.json, got %d", rec.Code)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Fatalf("expected application/json Content-Type, got %q", ct)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "http://tauri.localhost" {
			t.Fatalf("expected CORS header for Tauri origin, got %q", got)
		}
		initialETag = rec.Header().Get("ETag")
		if !strings.HasPrefix(initialETag, "\"sha256-") || !strings.HasSuffix(initialETag, "\"") {
			t.Fatalf("expected strong sha256 ETag, got %q", initialETag)
		}
		var bundle plugins.CatalogBundle
		if err := json.Unmarshal(rec.Body.Bytes(), &bundle); err != nil {
			t.Fatalf("decode empty catalog: %v", err)
		}
		if bundle.SchemaVersion != 1 || bundle.Serial != 0 || len(bundle.Plugins) != 0 || len(bundle.Revocations) != 0 {
			t.Fatalf("unexpected initial bundle: %+v", bundle)
		}
	}

	// 4. Publish plugin via multipart form (meta + package + detached signature)
	bfpkgV1 := []byte("PK\x03\x04boomflow-jlc-fab-preset-v1.0.0-payload")
	sumV1 := sha256.Sum256(bfpkgV1)
	shaV1 := hex.EncodeToString(sumV1[:])
	minisigText := "untrusted comment: boomflow plugin catalog v1\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3"

	var published plugins.PublishResult
	{
		metaBytes, err := json.Marshal(makeTestPluginMeta("boomflow.jlc-fab", "1.0.0"))
		if err != nil {
			t.Fatalf("marshal meta: %v", err)
		}
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		_ = w.WriteField("meta", string(metaBytes))
		_ = w.WriteField("signature", minisigText)
		part, err := w.CreateFormFile("package", "boomflow.jlc-fab-1.0.0.bfpkg")
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		_, _ = part.Write(bfpkgV1)
		_ = w.Close()

		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/publish", &buf)
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", w.FormDataContentType())
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on multipart publish, got %d: %s", rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &published); err != nil {
			t.Fatalf("decode publish result: %v", err)
		}
		if !published.OK || published.Serial != 1 || published.Plugin.DownloadSHA256 != shaV1 || published.Plugin.SizeBytes != int64(len(bfpkgV1)) {
			t.Fatalf("unexpected publish result: %+v", published)
		}
		if published.Plugin.DownloadURL != "/plugins/packages/boomflow.jlc-fab/1.0.0/boomflow.jlc-fab-1.0.0.bfpkg" {
			t.Fatalf("unexpected downloadUrl: %q", published.Plugin.DownloadURL)
		}
	}

	// 5. GET /plugins/index.json returns updated catalog + ETag, and If-None-Match -> 304 Not Modified
	var v1ETag string
	{
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/plugins/index.json", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for index.json, got %d", rec.Code)
		}
		v1ETag = rec.Header().Get("ETag")
		if v1ETag == "" || v1ETag == initialETag {
			t.Fatalf("expected ETag to rotate after publish: old=%q new=%q", initialETag, v1ETag)
		}
		var bundle plugins.CatalogBundle
		if err := json.Unmarshal(rec.Body.Bytes(), &bundle); err != nil {
			t.Fatalf("decode index.json: %v", err)
		}
		if bundle.Serial != 1 || len(bundle.Plugins) != 1 || bundle.Plugins[0].DownloadSHA256 != shaV1 {
			t.Fatalf("unexpected catalog after publish: %+v", bundle)
		}

		req304 := httptest.NewRequest(http.MethodGet, "/plugins/index.json", nil)
		req304.Header.Set("If-None-Match", v1ETag)
		rec304 := httptest.NewRecorder()
		router.ServeHTTP(rec304, req304)
		if rec304.Code != http.StatusNotModified {
			t.Fatalf("expected 304 Not Modified for matching ETag, got %d", rec304.Code)
		}
		if rec304.Body.Len() != 0 {
			t.Fatalf("expected empty body on 304, got %d bytes", rec304.Body.Len())
		}
		if got := rec304.Header().Get("ETag"); got != v1ETag {
			t.Fatalf("expected ETag echoed on 304, got %q", got)
		}
	}

	// 6. GET /plugins/index.json.minisig now returns configured signature
	{
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/plugins/index.json.minisig", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for index.json.minisig, got %d", rec.Code)
		}
		if strings.TrimSpace(rec.Body.String()) != minisigText {
			t.Fatalf("unexpected signature body: %q", rec.Body.String())
		}
	}

	// 7. Download archived .bfpkg with nosniff + X-Checksum-Sha256 + exact bytes
	{
		req := httptest.NewRequest(http.MethodGet, published.Plugin.DownloadURL, nil)
		req.Header.Set("Origin", "https://flow.boooom.cn")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 downloading .bfpkg, got %d: %s", rec.Code, rec.Body.String())
		}
		if !bytes.Equal(rec.Body.Bytes(), bfpkgV1) {
			t.Fatalf("downloaded .bfpkg bytes mismatch")
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("expected X-Content-Type-Options: nosniff, got %q", got)
		}
		if got := rec.Header().Get("X-Checksum-Sha256"); got != shaV1 {
			t.Fatalf("expected X-Checksum-Sha256 %s, got %q", shaV1, got)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://flow.boooom.cn" {
			t.Fatalf("expected CORS origin header on package download, got %q", got)
		}
	}

	// 8. Same (id, version) with DIFFERENT digest MUST fail with 409 Conflict (base64 JSON payload test)
	{
		conflictPayload := map[string]any{
			"meta":          makeTestPluginMeta("boomflow.jlc-fab", "1.0.0"),
			"packageBase64": base64.StdEncoding.EncodeToString([]byte("PK\x03\x04different-tampered-v1.0.0")),
			"filename":      "boomflow.jlc-fab-1.0.0.bfpkg",
		}
		raw, _ := json.Marshal(conflictPayload)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/publish", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 Conflict for different SHA-256 on same (id, version), got %d: %s", rec.Code, rec.Body.String())
		}
	}

	// 9. Publish newer version 1.1.0 via base64 JSON payload succeeds & bumps serial to 2
	bfpkgV2 := []byte("PK\x03\x04boomflow-jlc-fab-preset-v1.1.0-payload")
	{
		payload := map[string]any{
			"meta":          makeTestPluginMeta("boomflow.jlc-fab", "1.1.0"),
			"packageBase64": base64.StdEncoding.EncodeToString(bfpkgV2),
			"filename":      "boomflow.jlc-fab-1.1.0.bfpkg",
		}
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/publish", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on base64 JSON publish v1.1.0, got %d: %s", rec.Code, rec.Body.String())
		}
		var res plugins.PublishResult
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
			t.Fatalf("decode v1.1.0 publish result: %v", err)
		}
		if res.Serial != 2 {
			t.Fatalf("expected serial 2 for v1.1.0, got %d", res.Serial)
		}
	}

	// 10. Compat votes: idempotent deduplication without inflating counts
	sendVote := func(vote plugins.CompatVoteRequest) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(vote)
		req := httptest.NewRequest(http.MethodPost, "/api/public/plugins/compat-vote", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Origin", "http://tauri.localhost")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// Device A votes works=true twice -> still 1 works, 0 broken
	recA1 := sendVote(plugins.CompatVoteRequest{
		InstallID: "inst-a", DeviceHash: "hash-a", PluginID: "boomflow.jlc-fab", Version: "1.0.0", Host: "allegro", SPBVersion: "17.2", Works: true,
	})
	if recA1.Code != http.StatusOK {
		t.Fatalf("expected 200 on first vote, got %d: %s", recA1.Code, recA1.Body.String())
	}
	recA2 := sendVote(plugins.CompatVoteRequest{
		InstallID: "inst-a", DeviceHash: "hash-a", PluginID: "boomflow.jlc-fab", Version: "1.0.0", Host: "allegro", SPBVersion: "17.2", Works: true,
	})
	if recA2.Code != http.StatusOK {
		t.Fatalf("expected 200 on duplicate vote, got %d", recA2.Code)
	}
	var respA2 plugins.CompatVoteResponse
	_ = json.Unmarshal(recA2.Body.Bytes(), &respA2)
	if !respA2.Updated || respA2.Summary.WorksCount != 1 || respA2.Summary.BrokenCount != 0 || respA2.Summary.TotalVotes != 1 {
		t.Fatalf("duplicate vote inflated count: %+v", respA2)
	}

	// Device A changes vote to works=false -> 0 works, 1 broken, still total 1
	recA3 := sendVote(plugins.CompatVoteRequest{
		InstallID: "inst-a", DeviceHash: "hash-a", PluginID: "boomflow.jlc-fab", Version: "1.0.0", Host: "allegro", SPBVersion: "17.2", Works: false,
	})
	if recA3.Code != http.StatusOK {
		t.Fatalf("expected 200 on vote toggle, got %d", recA3.Code)
	}
	var respA3 plugins.CompatVoteResponse
	_ = json.Unmarshal(recA3.Body.Bytes(), &respA3)
	if !respA3.Updated || respA3.Summary.WorksCount != 0 || respA3.Summary.BrokenCount != 1 || respA3.Summary.TotalVotes != 1 {
		t.Fatalf("vote toggle failed dedup: %+v", respA3)
	}

	// Device B votes works=true on same SPB -> 1 works, 1 broken, total 2
	recB := sendVote(plugins.CompatVoteRequest{
		InstallID: "inst-b", DeviceHash: "hash-b", PluginID: "boomflow.jlc-fab", Version: "1.0.0", Host: "allegro", SPBVersion: "17.2", Works: true,
	})
	if recB.Code != http.StatusOK {
		t.Fatalf("expected 200 on Device B vote, got %d", recB.Code)
	}

	// GET /api/public/plugins/compat/{pluginId} returns deduplicated summary
	{
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/public/plugins/compat/boomflow.jlc-fab", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for compat summary, got %d", rec.Code)
		}
		var summary plugins.CompatSummary
		if err := json.Unmarshal(rec.Body.Bytes(), &summary); err != nil {
			t.Fatalf("decode compat summary: %v", err)
		}
		if summary.TotalVotes != 2 || summary.WorksCount != 1 || summary.BrokenCount != 1 || len(summary.Entries) != 1 {
			t.Fatalf("unexpected compat summary: %+v", summary)
		}
		if summary.Entries[0].SPBVersion != "17.2" || summary.Entries[0].WorksCount != 1 || summary.Entries[0].BrokenCount != 1 {
			t.Fatalf("unexpected compat bucket: %+v", summary.Entries[0])
		}
	}

	// 11. Copyright / DMCA abuse report submission & admin listing
	{
		reportReq := plugins.AbuseReportRequest{
			PluginID:        "boomflow.jlc-fab",
			Version:         "1.0.0",
			Category:        plugins.ReportCategoryCopyright,
			Reason:          "Unauthorized copy of third-party assets",
			ReporterContact: "dmca@rightsholder.example",
		}
		raw, _ := json.Marshal(reportReq)
		req := httptest.NewRequest(http.MethodPost, "/api/public/plugins/report", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("expected 201 Created for report, got %d: %s", rec.Code, rec.Body.String())
		}

		// List via admin endpoint
		adminReq := httptest.NewRequest(http.MethodGet, "/api/admin/plugins/reports", nil)
		adminReq.Header.Set("Authorization", "Bearer plugin-admin-secret")
		adminRec := httptest.NewRecorder()
		router.ServeHTTP(adminRec, adminReq)
		if adminRec.Code != http.StatusOK {
			t.Fatalf("expected 200 listing reports, got %d", adminRec.Code)
		}
		var listResp struct {
			OK      bool                        `json:"ok"`
			Reports []plugins.AbuseReportRecord `json:"reports"`
		}
		if err := json.Unmarshal(adminRec.Body.Bytes(), &listResp); err != nil {
			t.Fatalf("decode reports list: %v", err)
		}
		if !listResp.OK || len(listResp.Reports) != 1 || listResp.Reports[0].Category != "copyright" || listResp.Reports[0].Status != "open" {
			t.Fatalf("unexpected reports list: %+v", listResp)
		}
	}

	// 12. Admin revoke v1.0.0 with deleteMirror=true bumps serial to 3, removes v1.0.0, deletes mirror, keeps v1.1.0
	{
		revokeBody := map[string]any{
			"pluginId":      "boomflow.jlc-fab",
			"version":       "1.0.0",
			"packageDigest": shaV1,
			"reason":        "DMCA takedown notice #42",
			"deleteMirror":  true,
		}
		raw, _ := json.Marshal(revokeBody)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/revoke", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on revoke, got %d: %s", rec.Code, rec.Body.String())
		}
		var revRes plugins.RevokeResult
		if err := json.Unmarshal(rec.Body.Bytes(), &revRes); err != nil {
			t.Fatalf("decode revoke result: %v", err)
		}
		if !revRes.OK || revRes.Serial != 3 || revRes.RemovedCount != 1 || len(revRes.DeletedMirrors) != 1 {
			t.Fatalf("unexpected revoke result: %+v", revRes)
		}
		if revRes.Revocation.Serial != 3 || revRes.Revocation.PluginID != "boomflow.jlc-fab" || revRes.Revocation.PackageDigest != shaV1 {
			t.Fatalf("unexpected revocation entry: %+v", revRes.Revocation)
		}

		// Verify index.json now has serial 3, only v1.1.0 active, and 1 revocation entry
		idxRec := httptest.NewRecorder()
		router.ServeHTTP(idxRec, httptest.NewRequest(http.MethodGet, "/plugins/index.json", nil))
		if idxRec.Code != http.StatusOK {
			t.Fatalf("expected 200 for index.json after revoke, got %d", idxRec.Code)
		}
		var bundle plugins.CatalogBundle
		_ = json.Unmarshal(idxRec.Body.Bytes(), &bundle)
		if bundle.Serial != 3 || len(bundle.Plugins) != 1 || bundle.Plugins[0].Version != "1.1.0" || len(bundle.Revocations) != 1 {
			t.Fatalf("unexpected catalog after revoke: %+v", bundle)
		}

		// Verify deleted v1.0.0 mirror now returns 404
		dlRec := httptest.NewRecorder()
		router.ServeHTTP(dlRec, httptest.NewRequest(http.MethodGet, published.Plugin.DownloadURL, nil))
		if dlRec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for deleted v1.0.0 mirror, got %d", dlRec.Code)
		}

		// Verify stale index.json.minisig was cleared when index changed without a new signature
		sigRec := httptest.NewRecorder()
		router.ServeHTTP(sigRec, httptest.NewRequest(http.MethodGet, "/plugins/index.json.minisig", nil))
		if sigRec.Code != http.StatusNotFound {
			t.Fatalf("expected stale minisig cleared (404), got %d", sigRec.Code)
		}
	}
}

func TestPluginPathTraversalAndRateLimit(t *testing.T) {
	router, _ := newPluginTestRouter(t, 2)

	// Path traversal attempts MUST be blocked with 400 Bad Request
	traversalPaths := []string{
		"/plugins/packages/..%2F..%2Fetc/1.0.0/evil.bfpkg",
		"/plugins/packages/acme.demo/..%2f../evil.bfpkg",
		"/plugins/packages/acme.demo/1.0.0/..%5C..%5Cindex.json",
		"/plugins/packages/acme.demo/1.0.0/evil.txt",
		"/plugins/packages/con.demo/1.0.0/con.bfpkg",
	}
	for _, p := range traversalPaths {
		req := httptest.NewRequest(http.MethodGet, p, nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 Bad Request for %q, got %d: %s", p, rec.Code, rec.Body.String())
		}
	}

	// Publish with traversal filename MUST be rejected with 400
	{
		payload := map[string]any{
			"meta":          makeTestPluginMeta("acme.safe", "1.0.0"),
			"packageBase64": base64.StdEncoding.EncodeToString([]byte("PK\x03\x04hello")),
			"filename":      "../../escape.bfpkg",
		}
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/publish", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for traversal publish filename, got %d: %s", rec.Code, rec.Body.String())
		}
	}

	// Compat vote sliding-window rate guard returns 429 Too Many Requests
	voteRaw, _ := json.Marshal(plugins.CompatVoteRequest{
		InstallID:  "inst-spam",
		DeviceHash: "dev-spam",
		PluginID:   "acme.safe",
		Version:    "1.0.0",
		Host:       "allegro",
		SPBVersion: "25.1",
		Works:      true,
	})
	for i := 0; i < 2; i++ {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/public/plugins/compat-vote", bytes.NewReader(voteRaw)))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on vote #%d, got %d", i+1, rec.Code)
		}
	}
	recLimited := httptest.NewRecorder()
	router.ServeHTTP(recLimited, httptest.NewRequest(http.MethodPost, "/api/public/plugins/compat-vote", bytes.NewReader(voteRaw)))
	if recLimited.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 Too Many Requests on 3rd rapid vote, got %d: %s", recLimited.Code, recLimited.Body.String())
	}
}

func TestPluginDetailAndQualityEndpoints(t *testing.T) {
	router, _ := newPluginTestRouter(t, 100)

	// 1. Detail 404 before publish & 400 on strict path validation
	{
		rec404 := httptest.NewRecorder()
		router.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/plugins/details/boomflow.jlc-fab/1.0.0.json", nil))
		if rec404.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for unknown detail, got %d: %s", rec404.Code, rec404.Body.String())
		}

		recNonJSON := httptest.NewRecorder()
		router.ServeHTTP(recNonJSON, httptest.NewRequest(http.MethodGet, "/plugins/details/boomflow.jlc-fab/1.0.0.txt", nil))
		if recNonJSON.Code != http.StatusNotFound {
			t.Fatalf("expected 404 for non-.json detail suffix, got %d: %s", recNonJSON.Code, recNonJSON.Body.String())
		}

		for _, badPath := range []string{
			"/plugins/details/..%2Fetc/1.0.0.json",
			"/plugins/details/boomflow.jlc-fab/..%5C1.0.0.json",
			"/plugins/details/con.demo/1.0.0.json",
			"/plugins/details/boomflow.jlc-fab/not-semver.json",
			"/plugins/details/boomflow.jlc-fab/.json",
			"/api/public/plugins/quality/..%2Fetc",
			"/api/public/plugins/quality/con.demo",
		} {
			recBad := httptest.NewRecorder()
			router.ServeHTTP(recBad, httptest.NewRequest(http.MethodGet, badPath, nil))
			if recBad.Code != http.StatusBadRequest {
				t.Fatalf("expected 400 Bad Request for %q, got %d: %s", badPath, recBad.Code, recBad.Body.String())
			}
		}
	}

	// Publish 1.2.0-beta.1 and 1.10.0 to exercise semver details + latestVersion ordering
	publishVersion := func(ver string, score float64) {
		t.Helper()
		meta := makeTestPluginMeta("boomflow.jlc-fab", ver)
		meta.QualityScore = score
		payload := map[string]any{
			"meta":          meta,
			"packageBase64": base64.StdEncoding.EncodeToString([]byte("PK\x03\x04bfpkg-" + ver)),
			"filename":      "boomflow.jlc-fab-" + ver + ".bfpkg",
		}
		raw, _ := json.Marshal(payload)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/publish", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("publish %s failed (%d): %s", ver, rec.Code, rec.Body.String())
		}
	}

	publishVersion("1.2.0-beta.1", 91.0)
	publishVersion("1.10.0", 96.5)

	// 2. GET /plugins/details/{pluginId}/{version}.json returns metadata + ETag + CORS + 304 + HEAD
	var detailETag string
	{
		req := httptest.NewRequest(http.MethodGet, "/plugins/details/boomflow.jlc-fab/1.2.0-beta.1.json", nil)
		req.Header.Set("Origin", "http://tauri.localhost")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for prerelease detail, got %d: %s", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "http://tauri.localhost" {
			t.Fatalf("expected CORS header on detail endpoint, got %q", got)
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("expected nosniff header, got %q", got)
		}
		detailETag = rec.Header().Get("ETag")
		if !strings.HasPrefix(detailETag, "\"sha256-") {
			t.Fatalf("expected strong sha256 ETag, got %q", detailETag)
		}

		var detail plugins.PluginVersionDetail
		if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
			t.Fatalf("decode detail response: %v", err)
		}
		if detail.Plugin.ID != "boomflow.jlc-fab" || detail.Plugin.Version != "1.2.0-beta.1" || detail.Revoked || detail.Compat.TotalVotes != 0 {
			t.Fatalf("unexpected detail payload: %+v", detail)
		}

		// If-None-Match -> 304 Not Modified
		req304 := httptest.NewRequest(http.MethodGet, "/plugins/details/boomflow.jlc-fab/1.2.0-beta.1.json", nil)
		req304.Header.Set("If-None-Match", detailETag)
		rec304 := httptest.NewRecorder()
		router.ServeHTTP(rec304, req304)
		if rec304.Code != http.StatusNotModified || rec304.Body.Len() != 0 {
			t.Fatalf("expected 304 empty body, got %d len=%d", rec304.Code, rec304.Body.Len())
		}

		// HEAD returns 200 with empty body
		recHead := httptest.NewRecorder()
		router.ServeHTTP(recHead, httptest.NewRequest(http.MethodHead, "/plugins/details/boomflow.jlc-fab/1.2.0-beta.1.json", nil))
		if recHead.Code != http.StatusOK || recHead.Body.Len() != 0 || recHead.Header().Get("ETag") != detailETag {
			t.Fatalf("unexpected HEAD response: code=%d len=%d etag=%q", recHead.Code, recHead.Body.Len(), recHead.Header().Get("ETag"))
		}

		// OPTIONS CORS preflight returns 204
		reqOpt := httptest.NewRequest(http.MethodOptions, "/plugins/details/boomflow.jlc-fab/1.2.0-beta.1.json", nil)
		reqOpt.Header.Set("Origin", "https://flow.boooom.cn")
		recOpt := httptest.NewRecorder()
		router.ServeHTTP(recOpt, reqOpt)
		if recOpt.Code != http.StatusNoContent || recOpt.Header().Get("Access-Control-Allow-Origin") != "https://flow.boooom.cn" {
			t.Fatalf("unexpected OPTIONS preflight: code=%d cors=%q", recOpt.Code, recOpt.Header().Get("Access-Control-Allow-Origin"))
		}
	}

	// 3. Submit 10 compat votes (8 works, 2 broken -> 20% failure rate -> sampleSufficient=true, reviewTriggered=true)
	for i := 0; i < 10; i++ {
		works := i < 8
		ver := "1.10.0"
		spb := "24.1"
		if i == 0 {
			ver = "1.2.0-beta.1"
			spb = "17.2"
		}
		raw, _ := json.Marshal(plugins.CompatVoteRequest{
			InstallID:  fmt.Sprintf("inst-q-%d", i),
			DeviceHash: fmt.Sprintf("dev-q-%d", i),
			PluginID:   "boomflow.jlc-fab",
			Version:    ver,
			Host:       "allegro",
			SPBVersion: spb,
			Works:      works,
		})
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/public/plugins/compat-vote", bytes.NewReader(raw)))
		if rec.Code != http.StatusOK {
			t.Fatalf("compat vote #%d failed (%d): %s", i, rec.Code, rec.Body.String())
		}
	}

	// Detail ETag rotates after vote + compat summary reflects vote
	{
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/plugins/details/boomflow.jlc-fab/1.2.0-beta.1.json", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 after vote, got %d", rec.Code)
		}
		if rec.Header().Get("ETag") == detailETag {
			t.Fatalf("expected detail ETag to rotate after compat vote")
		}
		var detail plugins.PluginVersionDetail
		_ = json.Unmarshal(rec.Body.Bytes(), &detail)
		if detail.Compat.TotalVotes != 1 || detail.Compat.WorksCount != 1 {
			t.Fatalf("unexpected version-scoped compat in detail: %+v", detail.Compat)
		}
	}

	// 4. Revoke 1.2.0-beta.1 with removeFromCatalog=false -> detail reports revoked=true
	{
		revokeBody := map[string]any{
			"pluginId":          "boomflow.jlc-fab",
			"version":           "1.2.0-beta.1",
			"reason":            "Deprecated prerelease with known crash",
			"removeFromCatalog": false,
		}
		raw, _ := json.Marshal(revokeBody)
		req := httptest.NewRequest(http.MethodPost, "/api/admin/plugins/revoke", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer plugin-admin-secret")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("revoke failed (%d): %s", rec.Code, rec.Body.String())
		}

		detRec := httptest.NewRecorder()
		router.ServeHTTP(detRec, httptest.NewRequest(http.MethodGet, "/plugins/details/boomflow.jlc-fab/1.2.0-beta.1.json", nil))
		if detRec.Code != http.StatusOK {
			t.Fatalf("expected 200 for revoked-in-catalog detail, got %d", detRec.Code)
		}
		var detail plugins.PluginVersionDetail
		_ = json.Unmarshal(detRec.Body.Bytes(), &detail)
		if !detail.Revoked || !detail.Revocation.Revoked || detail.Revocation.Reason != "Deprecated prerelease with known crash" {
			t.Fatalf("expected revoked detail metadata, got %+v", detail.Revocation)
		}
	}

	// 5. GET /api/public/plugins/quality/{pluginId} returns transparent breakdown + CORS
	{
		req := httptest.NewRequest(http.MethodGet, "/api/public/plugins/quality/boomflow.jlc-fab", nil)
		req.Header.Set("Origin", "https://flow.boooom.cn")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for quality endpoint, got %d: %s", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://flow.boooom.cn" {
			t.Fatalf("expected CORS header on quality endpoint, got %q", got)
		}

		// Verify exact JSON field names per contract
		var rawMap map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &rawMap); err != nil {
			t.Fatalf("decode raw quality JSON: %v", err)
		}
		for _, requiredKey := range []string{
			"pluginId", "latestVersion", "qualityScore", "sampleCount",
			"compatWorks", "compatBroken", "confirmedFailureRate",
			"sampleSufficient", "reviewTriggered", "buckets",
		} {
			if _, ok := rawMap[requiredKey]; !ok {
				t.Fatalf("missing required key %q in quality response: %s", requiredKey, rec.Body.String())
			}
		}

		var q plugins.QualityBreakdown
		if err := json.Unmarshal(rec.Body.Bytes(), &q); err != nil {
			t.Fatalf("decode QualityBreakdown: %v", err)
		}
		if q.PluginID != "boomflow.jlc-fab" ||
			q.LatestVersion != "1.10.0" ||
			q.QualityScore != 96.5 ||
			q.SampleCount != 10 ||
			q.CompatWorks != 8 ||
			q.CompatBroken != 2 ||
			q.ConfirmedFailureRate != 0.2 ||
			!q.SampleSufficient ||
			!q.ReviewTriggered ||
			len(q.Buckets) != 2 {
			t.Fatalf("unexpected quality breakdown: %+v", q)
		}
	}
}
