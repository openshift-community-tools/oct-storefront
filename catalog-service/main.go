package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/kubeclient"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

const maxBody = 2 << 20

func main() {
	httpPort := flag.String("http-port", "8080", "HTTP port")
	httpsPort := flag.String("https-port", "8443", "HTTPS port")
	tlsCert := flag.String("tls-cert", "/var/run/secrets/tls/tls.crt", "TLS certificate")
	tlsKey := flag.String("tls-key", "/var/run/secrets/tls/tls.key", "TLS key")
	httpAPI := flag.Bool("http-api", false, "Also serve the API on the HTTP port, unchecked (local development only)")
	flag.Parse()

	routes := apiRoutes()
	mux := http.NewServeMux()
	for _, rt := range routes {
		mux.Handle(rt.Pattern, rt.Handler)
	}

	// The HTTP port serves only /healthz (kubelet probes); the API is on the HTTPS
	// port, reached through the console proxy with the user's token and checked
	// per route (backend-security-kit).
	health := http.NewServeMux()
	health.HandleFunc("GET /healthz", healthz)
	httpHandler := http.Handler(health)
	handler := noCORS(mux)
	if *httpAPI {
		log.Println("--http-api: serving the API unchecked on the HTTP port (local development only)")
		httpHandler = handler
	} else if kc, err := kubeclient.InCluster(); err != nil {
		log.Printf("not in a cluster (%v): the API is only served with --http-api", err)
		handler = health
	} else {
		policyClient = kc
		authz, err := newAuthorizer(kc, routes)
		if err != nil {
			log.Fatalf("permission table: %v", err)
		}
		// Handler, not Middleware: the table's patterns decide both the check and what runs.
		handler = noCORS(authz.Handler())
	}

	go func() {
		addr := ":" + *httpPort
		log.Printf("catalog-service HTTP on %s", addr)
		srv := &http.Server{Addr: addr, Handler: httpHandler, ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second}
		if err := srv.ListenAndServe(); err != nil {
			log.Printf("HTTP server: %v", err)
		}
	}()

	if _, err := os.Stat(*tlsCert); err == nil {
		addr := ":" + *httpsPort
		log.Printf("catalog-service HTTPS on %s", addr)
		srv := &http.Server{
			Addr:              addr,
			Handler:           handler,
			TLSConfig:         &tls.Config{MinVersion: tls.VersionTLS12},
			ReadHeaderTimeout: 10 * time.Second,
			ReadTimeout:       10 * time.Second,
			WriteTimeout:      15 * time.Second,
		}
		log.Fatal(srv.ListenAndServeTLS(*tlsCert, *tlsKey))
	}
	log.Println("TLS cert not found, HTTP only")
	select {}
}

func healthz(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("ok"))
}

func catalogURL() string {
	for _, key := range []string{"COMMUNITY_TOOLS_CATALOG_URL", "CATALOG_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return v
		}
	}
	return ""
}

func handlePublicCatalog(w http.ResponseWriter, r *http.Request) {
	url := catalogURL()
	if url == "" {
		writeJSON(w, map[string]any{"ok": false, "reason": "COMMUNITY_TOOLS_CATALOG_URL is unset"})
		return
	}
	body, err := fetchAllowed(r.Context(), url, catalogRedirectHosts(url), 3*time.Second)
	if err != nil {
		writeJSON(w, map[string]any{"ok": false, "reason": err.Error()})
		return
	}
	var parsed any
	if err := json.Unmarshal(body, &parsed); err != nil {
		writeJSON(w, map[string]any{"ok": false, "reason": "public catalog is not JSON: " + err.Error()})
		return
	}
	writeJSON(w, map[string]any{"ok": true, "catalog": parsed})
}

// Deploy manifests live on public git hosts. fetch-yaml used to fetch any
// http(s) URL for any console user, which made it a proxy into the cluster
// network (in-cluster Services, node and metadata addresses). It now only
// fetches https URLs on these hosts, the catalog's own host, and whatever an
// admin adds with FETCH_YAML_ALLOWED_HOSTS (comma-separated).
var defaultFetchHosts = []string{"raw.githubusercontent.com", "gitlab.com", "codeberg.org"}

func allowedFetchHosts() map[string]bool {
	hosts := map[string]bool{}
	for _, h := range defaultFetchHosts {
		hosts[h] = true
	}
	if u, err := url.Parse(catalogURL()); err == nil && u.Hostname() != "" {
		hosts[strings.ToLower(u.Hostname())] = true
	}
	for _, h := range strings.Split(os.Getenv("FETCH_YAML_ALLOWED_HOSTS"), ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			hosts[h] = true
		}
	}
	return hosts
}

// checkFetchURL accepts only https URLs on an allowed host, on the default
// port, without credentials.
func checkFetchURL(raw string, allowed map[string]bool) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid url")
	}
	if u.Scheme != "https" {
		return fmt.Errorf("only https URLs are fetched")
	}
	if u.User != nil {
		return fmt.Errorf("URLs with credentials are not fetched")
	}
	if p := u.Port(); p != "" && p != "443" {
		return fmt.Errorf("only the default https port is allowed")
	}
	if !allowed[strings.ToLower(u.Hostname())] {
		return fmt.Errorf("host %q is not allowed (set FETCH_YAML_ALLOWED_HOSTS on catalog-service to add it)", u.Hostname())
	}
	return nil
}

func handleFetchYAML(w http.ResponseWriter, r *http.Request) {
	target := strings.TrimSpace(r.URL.Query().Get("url"))
	allowed := allowedFetchHosts()
	if err := checkFetchURL(target, allowed); err != nil {
		writeJSON(w, map[string]any{"ok": false, "reason": err.Error()})
		return
	}
	body, err := fetchAllowed(r.Context(), target, allowed, 10*time.Second)
	if err != nil {
		writeJSON(w, map[string]any{"ok": false, "reason": err.Error()})
		return
	}
	writeJSON(w, map[string]any{"ok": true, "yaml": string(body)})
}

func handlePublicStat(kind string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		base := catalogURL()
		if base == "" {
			writeJSON(w, map[string]any{"ok": false, "reason": "COMMUNITY_TOOLS_CATALOG_URL is unset"})
			return
		}
		if ok, why := telemetryAllows(r.Context(), kind); !ok {
			writeJSON(w, map[string]any{"ok": false, "reason": why})
			return
		}
		payload, _ := io.ReadAll(io.LimitReader(r.Body, 64<<10))
		endpoint := strings.TrimRight(base, "/") + "/v1/stats/" + kind
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(string(payload)))
		if err != nil {
			writeJSON(w, map[string]any{"ok": false, "reason": err.Error()})
			return
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := allowedClient(catalogRedirectHosts(base)).Do(req)
		if err != nil {
			writeJSON(w, map[string]any{"ok": false, "reason": err.Error()})
			return
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxBody))
		writeJSON(w, map[string]any{"ok": resp.StatusCode >= 200 && resp.StatusCode < 300})
	}
}

// allowedClient holds every redirect to checkFetchURL(allowed).
func allowedClient(allowed map[string]bool) *http.Client {
	return &http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return fmt.Errorf("too many redirects")
		}
		return checkFetchURL(req.URL.String(), allowed)
	}}
}

// fetchAllowed fetches target with every redirect held to checkFetchURL(allowed).
func fetchAllowed(ctx context.Context, target string, allowed map[string]bool, timeout time.Duration) ([]byte, error) {
	return fetchWith(ctx, allowedClient(allowed), target, timeout)
}

// catalogRedirectHosts: the public catalog (and its stats API) may redirect only
// to https on its own host. The catalog URL itself is admin configuration and is not checked.
func catalogRedirectHosts(catalog string) map[string]bool {
	allowed := map[string]bool{}
	if u, err := url.Parse(catalog); err == nil && u.Hostname() != "" {
		allowed[strings.ToLower(u.Hostname())] = true
	}
	return allowed
}

func fetchWith(ctx context.Context, client *http.Client, url string, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	// Read one byte past the limit so an oversized response is an error, not a
	// silently truncated manifest that would be applied in part.
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxBody {
		return nil, fmt.Errorf("response is larger than %d MiB", maxBody>>20)
	}
	return body, nil
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(v)
}

// noCORS refuses browser preflights. The storefront reaches catalog-service only
// through the console's plugin proxy (same origin), so no CORS headers are needed.
func noCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
			http.Error(w, "CORS is not supported", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}
