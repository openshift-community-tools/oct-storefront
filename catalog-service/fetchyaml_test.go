package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

// Storefront 1.8 checks a module bundle's deploySHA256 against the text fetch-yaml returns
// (TextEncoder over the decoded JSON string). That equals sha256sum of the file only if
// nothing between the file and the JSON string changes a byte. This drives handleFetchYAML
// itself, over https on an allowed host and the default port, against a server that
// compresses as raw.githubusercontent.com does: valid UTF-8 must come back byte for byte;
// invalid UTF-8 comes back altered (so the browser's check fails closed).
func TestFetchYAMLKeepsTheFileBytes(t *testing.T) {
	sb, err := os.ReadFile("../src/utils/__tests__/fixtures/oct-storage-bench-0.2.1-bundle.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if got := sum(sb); got != "3fa4d343a49625a6cc2eb202a24ad581e2746784b56a9a55dbe4201edf4d2a96" {
		t.Fatalf("fixture is not the Storage Bench 0.2.1 bundle: sha256 %s", got)
	}
	invalid := []byte("kind: Namespace # \xff\xfe\n")
	files := map[string][]byte{
		"/sb.yaml":   sb,
		"/crlf.yaml": []byte("kind: Namespace\r\nmetadata:\r\n  name: x\r\n"),
		"/bom.yaml":  []byte("\xef\xbb\xbfkind: Namespace\n"),
		"/html.yaml": []byte("# <script> & \"quotes\" 'x' \\ \t tab\nkind: Namespace\n"),
		"/utf8.yaml": []byte("# caf\xc3\xa9 \xe2\x80\xa8 \xe2\x80\xa9 \xf0\x9f\x93\xa6 \x7f\nkind: Namespace\n"),
		"/nolf.yaml": []byte("kind: Namespace"),
	}
	var gzipped atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, ok := files[r.URL.Path]
		if r.URL.Path == "/invalid.yaml" {
			body, ok = invalid, true
		}
		if !ok {
			http.NotFound(w, r)
			return
		}
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			gzipped.Add(1)
			w.Header().Set("Content-Encoding", "gzip")
			zw := gzip.NewWriter(w)
			_, _ = zw.Write(body)
			_ = zw.Close()
			return
		}
		_, _ = w.Write(body)
	}))
	defer srv.Close()

	// fetch-yaml only fetches https on the default port from an allowed host. The test
	// server's certificate names example.com: allow that host, and have the transport
	// fetch-yaml uses (the default one) trust the certificate and dial the test server.
	t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", "")
	t.Setenv("CATALOG_URL", "")
	t.Setenv("FETCH_YAML_ALLOWED_HOSTS", "example.com")
	tr := srv.Client().Transport.(*http.Transport).Clone()
	tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
	}
	saved := http.DefaultTransport
	http.DefaultTransport = tr
	defer func() { http.DefaultTransport = saved }()

	// The JSON handleFetchYAML sends for https://example.com<path>, decoded as the browser decodes it.
	served := func(path string) string {
		t.Helper()
		rec := httptest.NewRecorder()
		handleFetchYAML(rec, httptest.NewRequest(http.MethodGet, "/api/v1/fetch-yaml?url="+url.QueryEscape("https://example.com"+path), nil))
		var out struct {
			OK     bool   `json:"ok"`
			YAML   string `json:"yaml"`
			Reason string `json:"reason"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || !out.OK {
			t.Fatalf("%s: response %q: %v", path, rec.Body.String(), err)
		}
		return out.YAML
	}
	for path, want := range files {
		got := []byte(served(path))
		if !bytes.Equal(got, want) || sum(got) != sum(want) {
			t.Errorf("%s: fetch-yaml changed the bytes: got %q, want %q", path, got, want)
		}
	}
	if got := served("/invalid.yaml"); sum([]byte(got)) == sum(invalid) || !strings.Contains(got, "\uFFFD") {
		t.Errorf("invalid UTF-8 should come back replaced (so a pinned sha256 can't match), got %q", got)
	}
	if gzipped.Load() == 0 {
		t.Error("the transport never asked for gzip: the compressed path wasn't tested")
	}
}

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}
