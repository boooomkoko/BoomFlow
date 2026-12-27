package plugins

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sampleEntry(id, version string) CatalogPluginEntry {
	return CatalogPluginEntry{
		ID:          id,
		Publisher:   strings.SplitN(id, ".", 2)[0],
		PublisherID: "github:123456",
		Version:     version,
		DisplayName: LocalizedText{Zh: "测试插件", En: "Demo Plugin"},
		Description: LocalizedText{Zh: "测试说明", En: "Demo description"},
		Category:    "asset",
		Slot:        "fabPreset",
		Hosts:       []string{"allegro"},
		Runtimes:    []string{"none"},
		TrustTier:   "community",
		RiskLevel:   "low",
		IsOpaque:    false,
		License:     "MIT",
		Repository:  "https://github.com/acme/demo-plugin",
		Engines: &EnginesSpec{
			BoomFlow:  ">=0.4.0",
			PluginAPI: 1,
			Allegro:   ">=16.6",
		},
		RequiresCapabilities: []string{"asset.fabPreset"},
		Permissions:          PermissionList{"allegro.read"},
		FallbackURLs:         []string{"https://cdn.example.com/demo.bfpkg"},
		QualityScore:         92.5,
		Tags:                 []string{"gerber", "fab"},
	}
}

func TestServicePersistenceAndVersionConflictAcrossRestart(t *testing.T) {
	dataDir := t.TempDir()
	fixedNow := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

	svc, err := NewService(ServiceConfig{
		DataDir: dataDir,
		NowFunc: func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	pkgV1 := []byte("PK\x03\x04fake-bfpkg-v1-content")
	sumV1 := sha256.Sum256(pkgV1)
	expectedSHA := hex.EncodeToString(sumV1[:])

	pubRes, err := svc.PublishPlugin(sampleEntry("acme.fab-preset", "1.0.0"), pkgV1, "acme.fab-preset-1.0.0.bfpkg", "untrusted comment: test\nRWtestSig==")
	if err != nil {
		t.Fatalf("PublishPlugin failed: %v", err)
	}
	if pubRes.Serial != 1 {
		t.Fatalf("expected serial 1, got %d", pubRes.Serial)
	}
	if pubRes.Plugin.DownloadSHA256 != expectedSHA {
		t.Fatalf("expected sha256 %s, got %s", expectedSHA, pubRes.Plugin.DownloadSHA256)
	}
	if pubRes.Plugin.SizeBytes != int64(len(pkgV1)) {
		t.Fatalf("expected sizeBytes %d, got %d", len(pkgV1), pubRes.Plugin.SizeBytes)
	}
	if pubRes.Plugin.DownloadURL != "/plugins/packages/acme.fab-preset/1.0.0/acme.fab-preset-1.0.0.bfpkg" {
		t.Fatalf("unexpected downloadUrl: %s", pubRes.Plugin.DownloadURL)
	}

	// Verify +30d expiresAtMs
	raw, etag := svc.GetIndexJSON()
	if !strings.HasPrefix(etag, "\"sha256-") || !strings.HasSuffix(etag, "\"") {
		t.Fatalf("expected strong sha256 ETag, got %q", etag)
	}
	var bundle CatalogBundle
	if err := json.Unmarshal(raw, &bundle); err != nil {
		t.Fatalf("unmarshal index.json: %v", err)
	}
	if bundle.ExpiresAtMs-bundle.IssuedAtMs != (30 * 24 * time.Hour).Milliseconds() {
		t.Fatalf("expected 30d TTL, got diff=%dms", bundle.ExpiresAtMs-bundle.IssuedAtMs)
	}

	// Vote and report before simulated restart
	voteRes, err := svc.RecordCompatVote(CompatVoteRequest{
		InstallID:  "inst-abc-123",
		DeviceHash: "dev-hash-1",
		PluginID:   "acme.fab-preset",
		Version:    "1.0.0",
		Host:       "allegro",
		SPBVersion: "17.2",
		Works:      true,
	})
	if err != nil {
		t.Fatalf("RecordCompatVote failed: %v", err)
	}
	if voteRes.Updated || voteRes.Summary.WorksCount != 1 {
		t.Fatalf("unexpected initial vote response: %+v", voteRes)
	}

	// Ensure votes.json does NOT store raw installId or deviceHash in plaintext
	rawVotes, err := os.ReadFile(filepath.Join(dataDir, "plugins", "votes.json"))
	if err != nil {
		t.Fatalf("read votes.json: %v", err)
	}
	if strings.Contains(string(rawVotes), "inst-abc-123") || strings.Contains(string(rawVotes), "dev-hash-1") {
		t.Fatalf("votes.json leaked raw installId/deviceHash")
	}

	if _, err := svc.SubmitReport(AbuseReportRequest{
		PluginID:        "acme.fab-preset",
		Version:         "1.0.0",
		Category:        ReportCategoryCopyright,
		Reason:          "Contains proprietary reference material",
		ReporterContact: "legal@example.com",
	}); err != nil {
		t.Fatalf("SubmitReport failed: %v", err)
	}

	// Simulate server restart against the same dataDir
	reloaded, err := NewService(ServiceConfig{
		DataDir: dataDir,
		NowFunc: func() time.Time { return fixedNow.Add(time.Minute) },
	})
	if err != nil {
		t.Fatalf("reload NewService failed: %v", err)
	}

	// Same device voting again after restart MUST still deduplicate (persisted .hmac_secret)
	voteRes2, err := reloaded.RecordCompatVote(CompatVoteRequest{
		InstallID:  "inst-abc-123",
		DeviceHash: "dev-hash-1",
		PluginID:   "acme.fab-preset",
		Version:    "1.0.0",
		Host:       "allegro",
		SPBVersion: "17.2",
		Works:      false,
	})
	if err != nil {
		t.Fatalf("reloaded RecordCompatVote failed: %v", err)
	}
	if !voteRes2.Updated || voteRes2.Summary.WorksCount != 0 || voteRes2.Summary.BrokenCount != 1 || voteRes2.Summary.TotalVotes != 1 {
		t.Fatalf("expected persisted HMAC dedup across restart, got %+v", voteRes2)
	}

	// Verify reports persisted
	if reports := reloaded.ListReports(); len(reports) != 1 || reports[0].Category != ReportCategoryCopyright {
		t.Fatalf("expected 1 persisted copyright report, got %+v", reports)
	}

	// Verify detached signature persisted
	if sig, ok := reloaded.GetIndexSignature(); !ok || !strings.Contains(string(sig), "RWtestSig==") {
		t.Fatalf("expected persisted minisig, got ok=%v sig=%q", ok, string(sig))
	}

	// Reject overwriting same (id, version) with different bytes
	_, err = reloaded.PublishPlugin(sampleEntry("acme.fab-preset", "1.0.0"), []byte("PK\x03\x04tampered-bytes"), "acme.fab-preset-1.0.0.bfpkg", "")
	if !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict, got %v", err)
	}

	// Revoke with deleteMirror=true, then verify republishing same (id, version) with different digest is STILL blocked!
	revRes, err := reloaded.RevokePlugin("acme.fab-preset", "1.0.0", expectedSHA, "DMCA takedown", true)
	if err != nil {
		t.Fatalf("RevokePlugin failed: %v", err)
	}
	if revRes.Serial != 2 || revRes.RemovedCount != 1 || len(revRes.DeletedMirrors) != 1 {
		t.Fatalf("unexpected revoke result: %+v", revRes)
	}
	_, err = reloaded.PublishPlugin(sampleEntry("acme.fab-preset", "1.0.0"), []byte("PK\x03\x04tampered-after-revoke"), "acme.fab-preset-1.0.0.bfpkg", "")
	if !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("expected ErrVersionConflict even after revocation, got %v", err)
	}
}

func TestCompatVoteSlidingWindowRateGuard(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	svc, err := NewService(ServiceConfig{
		DataDir:        t.TempDir(),
		VoteRateMax:    3,
		VoteRateWindow: time.Minute,
		NowFunc:        func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	req := CompatVoteRequest{
		InstallID:  "inst-rate-1",
		DeviceHash: "dev-rate-1",
		PluginID:   "acme.rate-test",
		Version:    "1.0.0",
		Host:       "allegro",
		SPBVersion: "24.1",
		Works:      true,
	}

	for i := 0; i < 3; i++ {
		if _, err := svc.RecordCompatVote(req); err != nil {
			t.Fatalf("vote #%d should succeed, got %v", i+1, err)
		}
	}

	if _, err := svc.RecordCompatVote(req); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("4th vote within window should fail with ErrRateLimited, got %v", err)
	}

	// Advancing past sliding window should allow votes again
	now = now.Add(61 * time.Second)
	if _, err := svc.RecordCompatVote(req); err != nil {
		t.Fatalf("vote after sliding window expiry should succeed, got %v", err)
	}
}

func TestPermissionListAndLocalizedTextFlexibleJSON(t *testing.T) {
	raw := `{
		"id": "acme.flex",
		"publisher": "acme",
		"version": "0.1.0",
		"displayName": "Plain Title",
		"description": {"zh": "中文", "en": "English"},
		"permissions": {
			"allegro.read": "Read board",
			"fs.write": {"reason": "Export report", "scope": ["$designDir"]},
			"network": false
		}
	}`
	var entry CatalogPluginEntry
	if err := json.Unmarshal([]byte(raw), &entry); err != nil {
		t.Fatalf("unmarshal flexible entry: %v", err)
	}
	if entry.DisplayName.En != "Plain Title" || entry.DisplayName.Zh != "Plain Title" {
		t.Fatalf("unexpected displayName: %+v", entry.DisplayName)
	}
	if len(entry.Permissions) != 2 || entry.Permissions[0] != "allegro.read" || entry.Permissions[1] != "fs.write" {
		t.Fatalf("expected granted permissions [allegro.read fs.write], got %+v", entry.Permissions)
	}
}

func TestPathTraversalAndReservedDeviceNamesBlocked(t *testing.T) {
	svc, err := NewService(ServiceConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	badCalls := [][3]string{
		{"../etc", "1.0.0", "a.bfpkg"},
		{"acme.demo", "../1.0.0", "a.bfpkg"},
		{"acme.demo", "1.0.0", "../index.json"},
		{"acme.demo", "1.0.0", "..\\index.json"},
		{"acme.demo", "1.0.0", "a.zip"},
		{"con.demo", "1.0.0", "a.bfpkg"},
		{"acme.demo", "1.0.0", "NUL.bfpkg"},
		{"acme.demo", "1.0.0", "foo:bar.bfpkg"},
	}
	for _, tc := range badCalls {
		if _, _, err := svc.ResolvePackage(tc[0], tc[1], tc[2]); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("ResolvePackage(%q, %q, %q) expected ErrInvalidPath, got %v", tc[0], tc[1], tc[2], err)
		}
	}
}

func TestPluginDetailMetadataCompatRevocationAndETag(t *testing.T) {
	now := time.Date(2026, 12, 27, 14, 0, 0, 0, time.UTC)
	svc, err := NewService(ServiceConfig{
		DataDir: t.TempDir(),
		NowFunc: func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	// Not found before publish
	if _, err := svc.GetPluginDetail("acme.detail", "1.0.0"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unpublished plugin, got %v", err)
	}

	// Invalid path segments rejected
	for _, bad := range [][2]string{
		{"../etc", "1.0.0"},
		{"con.demo", "1.0.0"},
		{"acme.detail", "../1.0.0"},
		{"acme.detail", "not-a-semver"},
	} {
		if _, err := svc.GetPluginDetail(bad[0], bad[1]); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("GetPluginDetail(%q, %q) expected ErrInvalidPath, got %v", bad[0], bad[1], err)
		}
	}

	// Publish v1.0.0 and v1.1.0
	if _, err := svc.PublishPlugin(sampleEntry("acme.detail", "1.0.0"), []byte("PK\x03\x04v100"), "acme.detail-1.0.0.bfpkg", ""); err != nil {
		t.Fatalf("publish v1.0.0 failed: %v", err)
	}
	if _, err := svc.PublishPlugin(sampleEntry("acme.detail", "1.1.0"), []byte("PK\x03\x04v110"), "acme.detail-1.1.0.bfpkg", ""); err != nil {
		t.Fatalf("publish v1.1.0 failed: %v", err)
	}

	// ETag MUST remain stable across clock ticks when data hasn't changed (even with 0 votes)
	raw1, etag1, err := svc.GetPluginDetailJSON("acme.detail", "1.0.0")
	if err != nil {
		t.Fatalf("GetPluginDetailJSON v1.0.0 failed: %v", err)
	}
	now = now.Add(5 * time.Minute)
	raw2, etag2, err := svc.GetPluginDetailJSON("acme.detail", "1.0.0")
	if err != nil {
		t.Fatalf("GetPluginDetailJSON v1.0.0 second call failed: %v", err)
	}
	if etag1 != etag2 || string(raw1) != string(raw2) {
		t.Fatalf("expected deterministic detail ETag across time ticks: %q vs %q", etag1, etag2)
	}

	var detailV1 PluginVersionDetail
	if err := json.Unmarshal(raw1, &detailV1); err != nil {
		t.Fatalf("unmarshal detail: %v", err)
	}
	if detailV1.Plugin.ID != "acme.detail" || detailV1.Plugin.Version != "1.0.0" || detailV1.Revoked || detailV1.Revocation.Revoked {
		t.Fatalf("unexpected initial detail: %+v", detailV1)
	}

	// Record vote on v1.0.0 -> rotates v1.0.0 ETag, does NOT leak into v1.1.0 compat
	_, etagV11Before, err := svc.GetPluginDetailJSON("acme.detail", "1.1.0")
	if err != nil {
		t.Fatalf("GetPluginDetailJSON v1.1.0 failed: %v", err)
	}
	if _, err := svc.RecordCompatVote(CompatVoteRequest{
		InstallID: "inst-d1", DeviceHash: "dev-d1", PluginID: "acme.detail", Version: "1.0.0", Host: "allegro", SPBVersion: "17.2", Works: true,
	}); err != nil {
		t.Fatalf("RecordCompatVote failed: %v", err)
	}
	rawAfterVote, etagAfterVote, err := svc.GetPluginDetailJSON("acme.detail", "1.0.0")
	if err != nil {
		t.Fatalf("GetPluginDetailJSON after vote failed: %v", err)
	}
	if etagAfterVote == etag1 {
		t.Fatalf("expected v1.0.0 ETag to rotate after vote")
	}
	if err := json.Unmarshal(rawAfterVote, &detailV1); err != nil {
		t.Fatalf("unmarshal detail after vote: %v", err)
	}
	if detailV1.Compat.TotalVotes != 1 || detailV1.Compat.WorksCount != 1 {
		t.Fatalf("expected 1 works vote in v1.0.0 detail, got %+v", detailV1.Compat)
	}

	_, etagV11After, err := svc.GetPluginDetailJSON("acme.detail", "1.1.0")
	if err != nil {
		t.Fatalf("GetPluginDetailJSON v1.1.0 after v1.0.0 vote failed: %v", err)
	}
	if etagV11After != etagV11Before {
		t.Fatalf("v1.0.0 vote unexpectedly mutated v1.1.0 ETag")
	}

	// Revoke v1.0.0 with RemoveFromCatalog=false -> still retrievable with revoked=true and rotated ETag
	keepInCatalog := false
	if _, err := svc.Revoke(RevokePluginRequest{
		PluginID:          "acme.detail",
		Version:           "1.0.0",
		Reason:            "Security advisory CVE-2026-0001",
		RemoveFromCatalog: &keepInCatalog,
	}); err != nil {
		t.Fatalf("Revoke keepInCatalog=false failed: %v", err)
	}
	revDetail, err := svc.GetPluginDetail("acme.detail", "1.0.0")
	if err != nil {
		t.Fatalf("GetPluginDetail for revoked-in-catalog v1.0.0 failed: %v", err)
	}
	if !revDetail.Revoked || !revDetail.Revocation.Revoked || revDetail.Revocation.Reason != "Security advisory CVE-2026-0001" || revDetail.Revocation.Entry == nil {
		t.Fatalf("expected revoked status on v1.0.0, got %+v", revDetail.Revocation)
	}

	// v1.1.0 remains unrevoked
	v11Detail, err := svc.GetPluginDetail("acme.detail", "1.1.0")
	if err != nil {
		t.Fatalf("GetPluginDetail v1.1.0 failed: %v", err)
	}
	if v11Detail.Revoked || v11Detail.Revocation.Revoked {
		t.Fatalf("expected v1.1.0 unrevoked, got %+v", v11Detail.Revocation)
	}

	// Revoke v1.1.0 with RemoveFromCatalog=true -> returns ErrNotFound
	if _, err := svc.RevokePlugin("acme.detail", "1.1.0", "", "Removed from catalog", true); err != nil {
		t.Fatalf("RevokePlugin v1.1.0 failed: %v", err)
	}
	if _, err := svc.GetPluginDetail("acme.detail", "1.1.0"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after RemoveFromCatalog=true, got %v", err)
	}
}

func TestPluginQualityBreakdownAndThresholds(t *testing.T) {
	svc, err := NewService(ServiceConfig{
		DataDir:     t.TempDir(),
		VoteRateMax: 100,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}

	if _, err := svc.GetPluginQuality("../bad"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for invalid pluginId, got %v", err)
	}

	// Publish multiple versions to verify SemVer latestVersion selection (1.10.0 > 1.10.0-beta.1 > 1.2.0)
	for _, ver := range []string{"1.2.0", "1.10.0-beta.1", "1.10.0"} {
		entry := sampleEntry("acme.qual", ver)
		entry.QualityScore = 88.5
		if _, err := svc.PublishPlugin(entry, []byte("PK\x03\x04pkg-"+ver), "acme.qual-"+ver+".bfpkg", ""); err != nil {
			t.Fatalf("publish %s failed: %v", ver, err)
		}
	}

	// 1. Zero samples -> sampleSufficient=false, reviewTriggered=false
	q0, err := svc.GetPluginQuality("acme.qual")
	if err != nil {
		t.Fatalf("GetPluginQuality failed: %v", err)
	}
	if q0.LatestVersion != "1.10.0" || q0.QualityScore != 88.5 || q0.SampleCount != 0 || q0.SampleSufficient || q0.ReviewTriggered || len(q0.Buckets) != 0 {
		t.Fatalf("unexpected zero-sample quality breakdown: %+v", q0)
	}

	vote := func(pluginID, ver, spb string, idx int, works bool) {
		t.Helper()
		if _, err := svc.RecordCompatVote(CompatVoteRequest{
			InstallID:  fmt.Sprintf("inst-%d", idx),
			DeviceHash: fmt.Sprintf("dev-%d", idx),
			PluginID:   pluginID,
			Version:    ver,
			Host:       "allegro",
			SPBVersion: spb,
			Works:      works,
		}); err != nil {
			t.Fatalf("RecordCompatVote(%d) failed: %v", idx, err)
		}
	}

	// 2. 9 samples with 5 broken (55.56% failure, but sampleCount < 10) -> sampleSufficient=false, reviewTriggered=false
	for i := 0; i < 4; i++ {
		vote("acme.qual", "1.10.0", "17.2", i, true)
	}
	for i := 4; i < 9; i++ {
		vote("acme.qual", "1.10.0", "17.2", i, false)
	}
	q9, err := svc.GetPluginQuality("acme.qual")
	if err != nil {
		t.Fatalf("GetPluginQuality(9) failed: %v", err)
	}
	if q9.SampleCount != 9 || q9.CompatWorks != 4 || q9.CompatBroken != 5 || q9.SampleSufficient || q9.ReviewTriggered {
		t.Fatalf("expected sampleSufficient=false & reviewTriggered=false at 9 samples, got %+v", q9)
	}

	// 3. Add 10th sample (works=true -> 5/10 = 0.50 > 0.15) -> sampleSufficient=true, reviewTriggered=true
	vote("acme.qual", "1.10.0", "24.1", 9, true)
	q10, err := svc.GetPluginQuality("acme.qual")
	if err != nil {
		t.Fatalf("GetPluginQuality(10) failed: %v", err)
	}
	if q10.SampleCount != 10 || q10.CompatWorks != 5 || q10.CompatBroken != 5 || q10.ConfirmedFailureRate != 0.5 || !q10.SampleSufficient || !q10.ReviewTriggered || len(q10.Buckets) != 2 {
		t.Fatalf("expected reviewTriggered=true at 10 samples / 50%% failure, got %+v", q10)
	}

	// 4. Exact 15% boundary test on separate plugin (20 samples, 3 broken -> 0.15 is NOT > 0.15)
	for i := 0; i < 17; i++ {
		vote("acme.boundary", "1.0.0", "25.1", i, true)
	}
	for i := 17; i < 20; i++ {
		vote("acme.boundary", "1.0.0", "25.1", i, false)
	}
	qBoundary, err := svc.GetPluginQuality("acme.boundary")
	if err != nil {
		t.Fatalf("GetPluginQuality(boundary) failed: %v", err)
	}
	if qBoundary.SampleCount != 20 || qBoundary.ConfirmedFailureRate != 0.15 || !qBoundary.SampleSufficient || qBoundary.ReviewTriggered {
		t.Fatalf("expected reviewTriggered=false at exact 0.15 failure rate, got %+v", qBoundary)
	}
	// Derived qualityScore when not in catalog (1 - 0.15) * 100 = 85.0
	if qBoundary.QualityScore != 85.0 {
		t.Fatalf("expected derived qualityScore 85.0, got %v", qBoundary.QualityScore)
	}

	// Flip 1 more vote to broken -> 4/20 = 0.20 > 0.15 -> reviewTriggered=true!
	vote("acme.boundary", "1.0.0", "25.1", 0, false)
	qOver, err := svc.GetPluginQuality("acme.boundary")
	if err != nil {
		t.Fatalf("GetPluginQuality(over) failed: %v", err)
	}
	if qOver.SampleCount != 20 || qOver.CompatBroken != 4 || qOver.ConfirmedFailureRate != 0.2 || !qOver.ReviewTriggered {
		t.Fatalf("expected deduped 20 samples with reviewTriggered=true at 0.20 failure rate, got %+v", qOver)
	}
}
