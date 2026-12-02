package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCheckFetchURL(t *testing.T) {
	t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", "https://api.octools.net")
	t.Setenv("FETCH_YAML_ALLOWED_HOSTS", "git.example.com, Mirror.Example.org")
	allowed := allowedFetchHosts()
	ok := []string{
		"https://raw.githubusercontent.com/openshift-community-tools/oct-storefront/main/deploy/upgrade.yaml",
		"https://gitlab.com/x/y/-/raw/main/deploy.yaml",
		"https://api.octools.net/v1/whatever",
		"https://git.example.com/a.yaml",
		"https://mirror.example.org:443/a.yaml",
	}
	bad := []string{
		"http://raw.githubusercontent.com/a.yaml",       // plain http
		"https://kubernetes.default.svc/api",            // in-cluster
		"https://169.254.169.254/latest/meta-data",      // metadata
		"https://10.0.0.1/a.yaml",                       // private IP
		"https://raw.githubusercontent.com:8443/a.yaml", // odd port
		"https://user:pw@raw.githubusercontent.com/a",   // credentials
		"https://raw.githubusercontent.com.evil.io/a",   // suffix trick
		"file:///etc/passwd",
		"",
	}
	for _, u := range ok {
		if err := checkFetchURL(u, allowed); err != nil {
			t.Errorf("should allow %q: %v", u, err)
		}
	}
	for _, u := range bad {
		if err := checkFetchURL(u, allowed); err == nil {
			t.Errorf("should reject %q", u)
		}
	}
}

// A redirect from an allowed host to a disallowed one must not be followed.
func TestFetchAllowedBlocksRedirectOffList(t *testing.T) {
	internal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("secret"))
	}))
	defer internal.Close()
	redirector := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, internal.URL, http.StatusFound)
	}))
	defer redirector.Close()
	host := strings.TrimPrefix(redirector.URL, "https://")
	hostname := host[:strings.LastIndex(host, ":")]
	allowed := map[string]bool{hostname: true}
	// the test server listens on a random port; check the redirect hook only
	client := redirector.Client()
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		return checkFetchURL(req.URL.String(), allowed)
	}
	_, err := fetchWith(context.Background(), client, redirector.URL, 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), "only https") {
		t.Fatalf("redirect to %s should be refused, got %v", internal.URL, err)
	}
}

func TestParseTelemetry(t *testing.T) {
	cases := map[string]string{"": "full", "mode: warn\n": "full", "telemetry: off\n": "off", "telemetry: ratings-only\n": "ratings-only", "telemetry: sometimes\n": "off"}
	for in, want := range cases {
		if got, err := parseTelemetry(in); err != nil || got != want {
			t.Errorf("%q: got %q (%v), want %q", in, got, err, want)
		}
	}
	if _, err := parseTelemetry("telemetry: [unclosed"); err == nil {
		t.Error("invalid YAML must be an error (sends nothing)")
	}
}

func publicCatalog(t *testing.T) map[string]any {
	t.Helper()
	rec := httptest.NewRecorder()
	handlePublicCatalog(rec, httptest.NewRequest(http.MethodGet, "/api/v1/public-catalog", nil))
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("response is not JSON: %v", err)
	}
	return out
}

// The public-catalog fetch follows redirects only to https on the catalog host.
func TestPublicCatalogRedirects(t *testing.T) {
	internal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"secret":true}`))
	}))
	defer internal.Close()
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/to-internal":
			http.Redirect(w, r, internal.URL, http.StatusFound)
		case "/to-other-host":
			http.Redirect(w, r, "https://other.example.com/catalog", http.StatusFound)
		default:
			_, _ = w.Write([]byte(`{"tools":[]}`))
		}
	}))
	defer catalog.Close()

	t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", catalog.URL+"/catalog")
	if out := publicCatalog(t); out["ok"] != true {
		t.Fatalf("plain catalog fetch should work: %v", out)
	}
	for path, want := range map[string]string{"/to-internal": "only https", "/to-other-host": "not allowed"} {
		t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", catalog.URL+path)
		out := publicCatalog(t)
		if reason, _ := out["reason"].(string); out["ok"] != false || !strings.Contains(reason, want) {
			t.Errorf("%s: redirect should be refused with %q, got %v", path, want, out)
		}
	}
}

// A response over the limit is an error, never a truncated body.
func TestFetchRejectsOversizedResponse(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := maxBody
		if r.URL.Path == "/big" {
			n++
		}
		_, _ = w.Write(bytes.Repeat([]byte("a"), n))
	}))
	defer srv.Close()
	body, err := fetchWith(context.Background(), srv.Client(), srv.URL+"/exact", 5*time.Second)
	if err != nil || len(body) != maxBody {
		t.Fatalf("a response of exactly the limit should be returned whole: len %d, %v", len(body), err)
	}
	body, err = fetchWith(context.Background(), srv.Client(), srv.URL+"/big", 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), "larger than") || body != nil {
		t.Fatalf("an oversized response should be an error, got len %d, %v", len(body), err)
	}
}

// Stats posts follow redirects only to https on the catalog host, like the catalog fetch.
func TestPublicStatRedirects(t *testing.T) {
	hit := make(chan struct{}, 1)
	internal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit <- struct{}{}
	}))
	defer internal.Close()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/redirect/") {
			http.Redirect(w, r, internal.URL, http.StatusTemporaryRedirect)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer api.Close()

	post := func() map[string]any {
		rec := httptest.NewRecorder()
		handlePublicStat("download")(rec, httptest.NewRequest(http.MethodPost, "/api/v1/stats/download", strings.NewReader(`{"id":"x"}`)))
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("response is not JSON: %v", err)
		}
		return out
	}
	t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", api.URL)
	if out := post(); out["ok"] != true {
		t.Fatalf("a plain stats post should work: %v", out)
	}
	t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", api.URL+"/redirect")
	out := post()
	if reason, _ := out["reason"].(string); out["ok"] != false || !strings.Contains(reason, "only https") {
		t.Errorf("redirect to %s should be refused, got %v", internal.URL, out)
	}
	select {
	case <-hit:
		t.Error("the redirect target was contacted")
	default:
	}
}
