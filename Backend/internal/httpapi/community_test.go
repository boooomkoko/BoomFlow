package httpapi

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"boomflow/backend/internal/config"
	"boomflow/backend/internal/ota"
)

func newCommunityTestRouter(t *testing.T) http.Handler {
	t.Helper()
	service, err := ota.NewService(ota.ServiceConfig{
		DataDir:       filepath.Join(t.TempDir(), "ota"),
		PublicBaseURL: "https://ota.flow.boooom.cn",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewService failed: %v", err)
	}
	return NewRouter(config.Config{
		HTTPAddr:      ":8080",
		PublicBaseURL: "https://ota.flow.boooom.cn",
		DataDir:       filepath.Join(t.TempDir(), "unused"),
		AdminToken:    "test-token",
		ChunkSize:     4 * 1024 * 1024,
		MaxUploadSize: 2 * 1024 * 1024 * 1024,
	}, service)
}

func TestCommunityWeChatGroupQREndpoints(t *testing.T) {
	router := newCommunityTestRouter(t)
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52}

	// 1. Admin endpoint requires auth
	unauthRec := httptest.NewRecorder()
	router.ServeHTTP(unauthRec, httptest.NewRequest(http.MethodGet, "/api/admin/community/wechat-group", nil))
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthRec.Code)
	}

	// 2. Public metadata before upload returns configured=false with no-store
	pubReq := httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group", nil)
	pubReq.Header.Set("Origin", "http://tauri.localhost")
	pubRec := httptest.NewRecorder()
	router.ServeHTTP(pubRec, pubReq)
	if pubRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for unconfigured public metadata, got %d", pubRec.Code)
	}
	if got := pubRec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("expected no-store Cache-Control, got %q", got)
	}
	if got := pubRec.Header().Get("Access-Control-Allow-Origin"); got != "http://tauri.localhost" {
		t.Fatalf("expected Tauri origin CORS header, got %q", got)
	}
	var emptyStatus ota.WeChatGroupQRStatus
	if err := json.Unmarshal(pubRec.Body.Bytes(), &emptyStatus); err != nil {
		t.Fatalf("decode public status: %v", err)
	}
	if emptyStatus.Configured {
		t.Fatalf("expected configured=false before upload")
	}

	// 3. Public image before upload returns 404
	img404Rec := httptest.NewRecorder()
	router.ServeHTTP(img404Rec, httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group/image", nil))
	if img404Rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unconfigured image, got %d", img404Rec.Code)
	}

	// 4. Reject SVG disguised as PNG
	{
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		part, _ := w.CreateFormFile("file", "evil.png")
		_, _ = part.Write([]byte("<svg></svg>"))
		_ = w.Close()

		req := httptest.NewRequest(http.MethodPost, "/api/admin/community/wechat-group", &buf)
		req.Header.Set("Authorization", "Bearer test-token")
		req.Header.Set("Content-Type", w.FormDataContentType())
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for SVG upload, got %d: %s", rec.Code, rec.Body.String())
		}
	}

	// 5. Upload valid PNG via multipart form
	var uploaded ota.WeChatGroupQRStatus
	{
		var buf bytes.Buffer
		w := multipart.NewWriter(&buf)
		part, _ := w.CreateFormFile("file", "wechat-qr.png")
		_, _ = part.Write(pngBytes)
		_ = w.WriteField("validDays", "7")
		_ = w.WriteField("note", "扫码加入 BoomFlow 微信交流群")
		_ = w.Close()

		req := httptest.NewRequest(http.MethodPost, "/api/admin/community/wechat-group", &buf)
		req.Header.Set("Authorization", "Bearer test-token")
		req.Header.Set("Content-Type", w.FormDataContentType())
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on upload, got %d: %s", rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &uploaded); err != nil {
			t.Fatalf("decode upload response: %v", err)
		}
		if !uploaded.Configured || uploaded.Expired || uploaded.ContentType != "image/png" || uploaded.Note != "扫码加入 BoomFlow 微信交流群" {
			t.Fatalf("unexpected upload status: %+v", uploaded)
		}
	}

	// 6. Fetch image with version query param -> immutable cache header + exact bytes
	{
		req := httptest.NewRequest(http.MethodGet, uploaded.ImagePath, nil)
		req.Header.Set("Origin", "https://flow.boooom.cn")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for versioned image, got %d", rec.Code)
		}
		if !bytes.Equal(rec.Body.Bytes(), pngBytes) {
			t.Fatalf("returned image bytes mismatch")
		}
		if got := rec.Header().Get("Content-Type"); got != "image/png" {
			t.Fatalf("expected image/png Content-Type, got %q", got)
		}
		if got := rec.Header().Get("Cache-Control"); got != "public, max-age=604800, immutable" {
			t.Fatalf("unexpected versioned Cache-Control: %q", got)
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("expected nosniff header, got %q", got)
		}
		if got := rec.Header().Get("Cross-Origin-Resource-Policy"); got != "cross-origin" {
			t.Fatalf("expected cross-origin CORP header, got %q", got)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://flow.boooom.cn" {
			t.Fatalf("expected flow.boooom.cn CORS header, got %q", got)
		}
	}

	// 7. Fetch image without ?v= -> no-cache + ETag + 304 on If-None-Match
	{
		req := httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group/image", nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for unversioned image, got %d", rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Fatalf("expected no-cache for unversioned image, got %q", got)
		}
		etag := rec.Header().Get("ETag")
		if etag == "" {
			t.Fatalf("expected ETag header")
		}

		req304 := httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group/image", nil)
		req304.Header.Set("If-None-Match", etag)
		rec304 := httptest.NewRecorder()
		router.ServeHTTP(rec304, req304)
		if rec304.Code != http.StatusNotModified {
			t.Fatalf("expected 304 for matching ETag, got %d", rec304.Code)
		}
	}

	// 8. HEAD request succeeds with empty body
	{
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, "/api/public/community/wechat-group/image", nil))
		if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
			t.Fatalf("expected 200 empty HEAD response, got %d len=%d", rec.Code, rec.Body.Len())
		}
	}

	// 9. Conditional version check (?tag=<metaTag>) returns 204 No Content when unchanged
	{
		if uploaded.MetaTag == "" {
			t.Fatalf("expected non-empty metaTag on uploaded status")
		}
		req := httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group?tag="+uploaded.MetaTag, nil)
		req.Header.Set("Origin", "https://flow.boooom.cn")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent || rec.Body.Len() != 0 {
			t.Fatalf("expected 204 empty response for matching metaTag, got %d body=%q", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "https://flow.boooom.cn" {
			t.Fatalf("expected CORS header on 204 response, got %q", got)
		}
	}

	// 10. PATCH metadata updates note & rotates metaTag while keeping sha256 identical
	var patched ota.WeChatGroupQRStatus
	{
		req := httptest.NewRequest(http.MethodPatch, "/api/admin/community/wechat-group", strings.NewReader(`{"note":"已切到 2 群","validDays":6}`))
		req.Header.Set("Authorization", "Bearer test-token")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on PATCH, got %d: %s", rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &patched); err != nil {
			t.Fatalf("decode PATCH response: %v", err)
		}
		if patched.Note != "已切到 2 群" {
			t.Fatalf("expected updated note, got %q", patched.Note)
		}
		if patched.SHA256 != uploaded.SHA256 {
			t.Fatalf("expected sha256 unchanged on metadata PATCH")
		}
		if patched.MetaTag == "" || patched.MetaTag == uploaded.MetaTag {
			t.Fatalf("expected metaTag to rotate on metadata PATCH: old=%q new=%q", uploaded.MetaTag, patched.MetaTag)
		}
	}

	// 11. Old metaTag now returns 200 OK with updated metadata; new metaTag returns 204
	{
		oldRec := httptest.NewRecorder()
		router.ServeHTTP(oldRec, httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group?tag="+uploaded.MetaTag, nil))
		if oldRec.Code != http.StatusOK {
			t.Fatalf("expected 200 for stale metaTag, got %d", oldRec.Code)
		}
		newRec := httptest.NewRecorder()
		router.ServeHTTP(newRec, httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group?tag="+patched.MetaTag, nil))
		if newRec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 for current metaTag, got %d", newRec.Code)
		}
	}

	// 12. DELETE removes QR code and stale tag returns 200 configured=false (never 204)
	{
		req := httptest.NewRequest(http.MethodDelete, "/api/admin/community/wechat-group", nil)
		req.Header.Set("Authorization", "Bearer test-token")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 on DELETE, got %d", rec.Code)
		}
		afterRec := httptest.NewRecorder()
		router.ServeHTTP(afterRec, httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group?tag="+patched.MetaTag, nil))
		if afterRec.Code != http.StatusOK {
			t.Fatalf("expected 200 after DELETE even with old tag, got %d", afterRec.Code)
		}
		var after ota.WeChatGroupQRStatus
		_ = json.Unmarshal(afterRec.Body.Bytes(), &after)
		if after.Configured {
			t.Fatalf("expected configured=false after DELETE")
		}
	}
}

func TestPublicCORSOrigins(t *testing.T) {
	router := newCommunityTestRouter(t)

	allowed := []string{
		"https://flow.boooom.cn",
		"http://tauri.localhost",
		"https://tauri.localhost",
		"tauri://localhost",
		"http://localhost:3000",
		"http://127.0.0.1:5173",
	}
	for _, origin := range allowed {
		req := httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group", nil)
		req.Header.Set("Origin", origin)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
			t.Fatalf("expected origin %q to be allowed, got %q", origin, got)
		}
	}

	denied := []string{
		"https://evil.example.com",
		"https://flow.boooom.cn.evil.com",
	}
	for _, origin := range denied {
		req := httptest.NewRequest(http.MethodGet, "/api/public/community/wechat-group", nil)
		req.Header.Set("Origin", origin)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
			t.Fatalf("expected origin %q to be denied, got %q", origin, got)
		}
	}
}

func TestAdminDashboardIncludesCommunityView(t *testing.T) {
	router := newCommunityTestRouter(t)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/admin", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for /admin, got %d", rec.Code)
	}
	body := rec.Body.String()
	for _, expected := range []string{"view-community", "data-nav=\"community\"", "/api/admin/community/wechat-group"} {
		if !strings.Contains(body, expected) {
			t.Fatalf("expected /admin HTML to contain %q", expected)
		}
	}
}
