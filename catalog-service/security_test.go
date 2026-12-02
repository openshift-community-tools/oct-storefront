package main

import (
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/kubeclient"
)

// fakeAPI answers access reviews: the token "admin" may do everything, any other
// token is rejected (401). Everything else (the policy ConfigMap) is not found.
func fakeAPI(t *testing.T) *kubeclient.Client {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" {
			http.Error(w, `{"message":"not found"}`, http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer admin" {
			http.Error(w, `{"message":"Unauthorized"}`, http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": map[string]any{"allowed": true}})
	}))
	t.Cleanup(srv.Close)
	tokenFile := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenFile, []byte("sa"), 0o600); err != nil {
		t.Fatal(err)
	}
	kc, err := kubeclient.New(srv.URL, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), tokenFile)
	if err != nil {
		t.Fatal(err)
	}
	return kc
}

// The permission table is served with Handler(): its patterns decide both the check
// and what runs, so nothing outside the table is reachable.
func TestAPIServedThroughThePermissionTable(t *testing.T) {
	t.Setenv("AUTH_MODE", "enforce")
	t.Setenv("COMMUNITY_TOOLS_CATALOG_URL", "")
	authz, err := newAuthorizer(fakeAPI(t), apiRoutes())
	if err != nil {
		t.Fatal(err)
	}
	h := authz.Handler()
	for _, c := range []struct {
		method, path, token string
		want                int
	}{
		{"GET", "/healthz", "", http.StatusOK},
		{"GET", "/api/v1/public-catalog", "admin", http.StatusOK},
		{"GET", "/api/v1/public-catalog", "", http.StatusUnauthorized},
		{"GET", "/api/v1/public-catalog", "bogus", http.StatusUnauthorized},
		{"POST", "/api/v1/stats/download", "", http.StatusUnauthorized},
		{"GET", "/api/v1/other", "admin", http.StatusForbidden},
		{"POST", "/api/v1/public-catalog", "admin", http.StatusForbidden},
	} {
		r := httptest.NewRequest(c.method, c.path, nil)
		if c.token != "" {
			r.Header.Set("Authorization", "Bearer "+c.token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != c.want {
			t.Errorf("%s %s (token %q): got %d, want %d (%s)", c.method, c.path, c.token, w.Code, c.want, w.Body.String())
		}
	}
}
