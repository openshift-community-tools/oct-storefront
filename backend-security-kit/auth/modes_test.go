package auth_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/auth"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/internal/fakeapi"
)

// A table with a read, a route for every method, a Sensitive read and a public route.
var nodeCheck = []auth.Check{{Verb: "patch", Resource: "nodes", Name: auth.PathValue("name")}}

var modeRoutes = []auth.Route{
	{Pattern: "GET /api/v1/nodes", Checks: []auth.Check{{Verb: "list", Resource: "nodes"}}},
	// The same check on a read and on writes: GET follows the mode, the writes don't.
	{Pattern: "GET /api/v1/nodes/{name}", Checks: nodeCheck},
	{Pattern: "POST /api/v1/nodes/{name}", Checks: nodeCheck},
	{Pattern: "PUT /api/v1/nodes/{name}", Checks: nodeCheck},
	{Pattern: "PATCH /api/v1/nodes/{name}", Checks: nodeCheck},
	{Pattern: "DELETE /api/v1/nodes/{name}", Checks: nodeCheck},
	{Pattern: "GET /api/v1/kubeconfig", Sensitive: true, Checks: []auth.Check{{Verb: "get", Resource: "secrets", Namespace: auth.Fixed("team-a")}}},
	{Pattern: "GET /images/{file}", Public: true},
}

// quiet is a logger for tests that don't look at the logs.
func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)) }

// okHandler stands in for the app.
var okHandler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })

// TestModes is the contract: writes and Sensitive routes are always enforced, a
// missing or invalid token is always refused (except reads in off mode), and only
// reads follow the mode. An admin, who passes every check, gets 200 everywhere.
func TestModes(t *testing.T) {
	modes := []auth.Mode{auth.Enforce, auth.Audit, auth.Off}
	cases := []struct {
		name, method, path, token string
		apiDown                   bool
		want                      [3]int // enforce, audit, off
	}{
		{"read, admin", "GET", "/api/v1/nodes", "admin", false, [3]int{200, 200, 200}},
		{"read, denied", "GET", "/api/v1/nodes", "dev", false, [3]int{403, 200, 200}},
		{"HEAD is a read", "HEAD", "/api/v1/nodes", "dev", false, [3]int{403, 200, 200}},
		{"read, no token", "GET", "/api/v1/nodes", "", false, [3]int{401, 401, 200}},
		{"read, rejected token", "GET", "/api/v1/nodes", "bogus", false, [3]int{401, 401, 200}},
		{"read, API down", "GET", "/api/v1/nodes", "ops", true, [3]int{503, 200, 200}},
		{"read with a write's check, denied", "GET", "/api/v1/nodes/n1", "dev", false, [3]int{403, 200, 200}},
		{"POST, admin", "POST", "/api/v1/nodes/n1", "admin", false, [3]int{200, 200, 200}},
		{"POST, denied", "POST", "/api/v1/nodes/n1", "dev", false, [3]int{403, 403, 403}},
		{"PUT, denied", "PUT", "/api/v1/nodes/n1", "dev", false, [3]int{403, 403, 403}},
		{"PATCH, denied", "PATCH", "/api/v1/nodes/n1", "dev", false, [3]int{403, 403, 403}},
		{"DELETE, denied", "DELETE", "/api/v1/nodes/n1", "dev", false, [3]int{403, 403, 403}},
		{"write, no token", "DELETE", "/api/v1/nodes/n1", "", false, [3]int{401, 401, 401}},
		{"write, rejected token", "PUT", "/api/v1/nodes/n1", "bogus", false, [3]int{401, 401, 401}},
		{"write, API down", "PATCH", "/api/v1/nodes/n1", "ops", true, [3]int{503, 503, 503}},
		{"write, invalid name", "PATCH", "/api/v1/nodes/a%2Fb", "admin", false, [3]int{400, 400, 400}},
		{"read, invalid name, rejected token", "GET", "/api/v1/nodes/a%2Fb", "bogus", false, [3]int{400, 401, 200}},
		{"sensitive read, admin", "GET", "/api/v1/kubeconfig", "admin", false, [3]int{200, 200, 200}},
		{"sensitive read, denied", "GET", "/api/v1/kubeconfig", "dev", false, [3]int{403, 403, 403}},
		{"sensitive read, no token", "GET", "/api/v1/kubeconfig", "", false, [3]int{401, 401, 401}},
		{"unmapped read", "GET", "/api/v1/other", "admin", false, [3]int{403, 200, 200}},
		{"unmapped read, no token", "GET", "/api/v1/other", "", false, [3]int{401, 401, 200}},
		{"unmapped write", "POST", "/api/v1/other", "admin", false, [3]int{403, 403, 403}},
		{"public route, no token", "GET", "/images/rhcos.iso", "", false, [3]int{200, 200, 200}},
	}
	for i, mode := range modes {
		api, client := fakeapi.New(t)
		api.Allow["admin"] = []string{"*"}
		api.Allow["ops"] = []string{"*"}
		api.Allow["dev"] = []string{}
		a, err := auth.New(auth.Options{Extension: "oct-test", Mode: mode, Client: client, Logger: quiet()}, modeRoutes)
		if err != nil {
			t.Fatal(err)
		}
		h := a.Middleware(okHandler)
		for _, c := range cases {
			t.Run(string(mode)+"/"+c.name, func(t *testing.T) {
				api.Fail = c.apiDown
				defer func() { api.Fail = false }()
				if w := do(h, c.method, c.path, c.token); w.Code != c.want[i] {
					t.Fatalf("got %d, want %d (%s)", w.Code, c.want[i], w.Body.String())
				}
			})
		}
	}
}

// The policy override sets the mode for reads; writes stay enforced either way.
func TestPolicyOverrideAppliesToReads(t *testing.T) {
	cases := []struct {
		env    auth.Mode
		policy string
		want   [3]int // denied read, read without a token, denied write
	}{
		{auth.Audit, "enforce", [3]int{403, 401, 403}},
		{auth.Off, "enforce", [3]int{403, 401, 403}},
		{auth.Enforce, "audit", [3]int{200, 401, 403}},
		{auth.Off, "audit", [3]int{200, 401, 403}},
	}
	for _, c := range cases {
		t.Run(string(c.env)+"+"+c.policy, func(t *testing.T) {
			api, client := fakeapi.New(t)
			api.Allow["dev"] = []string{}
			p := "backends:\n  oct-test:\n    authMode: " + c.policy + "\n"
			api.SetPolicy(&p)
			// NewPolicySource reads the policy before returning: no Run or Refresh needed.
			policy := auth.NewPolicySource(client, 0, quiet())
			a, err := auth.New(auth.Options{Extension: "oct-test", Mode: c.env, Client: client, Policy: policy,
				Logger: quiet()}, modeRoutes)
			if err != nil {
				t.Fatal(err)
			}
			h := a.Middleware(okHandler)
			got := [3]int{
				do(h, "GET", "/api/v1/nodes", "dev").Code,
				do(h, "GET", "/api/v1/nodes", "").Code,
				do(h, "POST", "/api/v1/nodes/n1", "dev").Code,
			}
			if got != c.want {
				t.Fatalf("got %v, want %v", got, c.want)
			}
		})
	}
}

func TestStartupLogSaysWritesAreAlwaysChecked(t *testing.T) {
	for _, c := range []struct {
		mode auth.Mode
		want []string
	}{
		{auth.Audit, []string{"mode=audit", "reads=\"audit:", "writes=\"always enforced"}},
		{auth.Enforce, []string{"mode=enforce", "reads=enforced", "writes=\"always enforced"}},
		{auth.Off, []string{"reads (GET, HEAD) are NOT checked", "Writes and Sensitive routes are still checked"}},
	} {
		_, client := fakeapi.New(t)
		logs := &bytes.Buffer{}
		if _, err := auth.New(auth.Options{Extension: "oct-test", Mode: c.mode, Client: client, Logger: slog.New(slog.NewTextHandler(logs, nil))}, modeRoutes); err != nil {
			t.Fatal(err)
		}
		for _, w := range c.want {
			if !strings.Contains(logs.String(), w) {
				t.Errorf("%s: start log lacks %q:\n%s", c.mode, w, logs.String())
			}
		}
	}
}

// I-06: a key that differs from the checked field only in case is refused, because
// encoding/json would let a handler's struct field take that key instead.
func TestJSONFieldRefusesCaseFoldedKeys(t *testing.T) {
	// The reason: encoding/json matches struct fields with Unicode case folding.
	var probe struct {
		Namespace string `json:"namespace"`
	}
	if err := json.Unmarshal([]byte("{\"namespace\":\"team-a\",\"name\u017fpace\":\"kube-system\"}"), &probe); err != nil || probe.Namespace != "kube-system" {
		t.Fatalf("encoding/json no longer folds keys (%q, %v): revisit JSONField", probe.Namespace, err)
	}

	cases := []struct {
		name, field, body string
		want              int
	}{
		{"exact key", "namespace", `{"namespace":"team-a","bmcAddress":"x"}`, 200},
		{"default when absent", "namespace", `{"bmcAddress":"x"}`, 200},
		{"similar but not folded", "namespace", `{"namespace":"team-a","namespaces":"kube-system"}`, 200},
		{"duplicate exact keys: last wins in check and handler", "namespace", `{"namespace":"kube-system","namespace":"team-a"}`, 200},
		{"capitalised after", "namespace", `{"namespace":"team-a","Namespace":"kube-system"}`, 400},
		{"capitalised before", "namespace", `{"Namespace":"kube-system","namespace":"team-a"}`, 400},
		{"folded key alone, check would use the default", "namespace", `{"NAMESPACE":"kube-system"}`, 400},
		{"long s U+017F", "namespace", "{\"namespace\":\"team-a\",\"name\u017fpace\":\"kube-system\"}", 400},
		{"Kelvin sign U+212A", "network", "{\"network\":\"team-a\",\"networ\u212a\":\"kube-system\"}", 400},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			api, client := fakeapi.New(t)
			api.Allow["dev"] = []string{"create baremetalhosts team-a"}
			a, err := auth.New(auth.Options{Extension: "oct-test", Mode: auth.Enforce, Client: client, Logger: quiet()}, []auth.Route{
				{Pattern: "POST /discover", Checks: []auth.Check{{Verb: "create", Group: "metal3.io", Resource: "baremetalhosts", Namespace: auth.JSONField(c.field, "team-a")}}},
			})
			if err != nil {
				t.Fatal(err)
			}
			h := a.Middleware(okHandler)
			r := httptest.NewRequest("POST", "/discover", strings.NewReader(c.body))
			r.Header.Set("Authorization", "Bearer dev")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != c.want {
				t.Fatalf("got %d, want %d (%s)", w.Code, c.want, w.Body.String())
			}
		})
	}
}

// I-16: namespaces taken from the request must be DNS-1123 labels, names one safe path
// segment (names such as system:auth-delegator are valid Kubernetes names).
func TestCheckedNamespacesAndNames(t *testing.T) {
	api, client := fakeapi.New(t)
	api.Allow["admin"] = []string{"*"}
	a, err := auth.New(auth.Options{Extension: "oct-test", Mode: auth.Enforce, Client: client, Logger: quiet()}, []auth.Route{
		{Pattern: "GET /hosts/{ns}", Checks: []auth.Check{{Verb: "list", Group: "metal3.io", Resource: "baremetalhosts", Namespace: auth.PathValue("ns")}}},
		{Pattern: "GET /h", Checks: []auth.Check{{Verb: "get", Group: "metal3.io", Resource: "baremetalhosts", Namespace: auth.Query("ns"), Name: auth.Query("name")}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	h := a.Middleware(okHandler)
	for _, c := range []struct {
		path string
		want int
	}{
		{"/hosts/team-a", 200},
		{"/hosts/Team-A", 400},
		{"/hosts/team-a%2F..%2Fkube-system", 400}, // PathValue unescapes %2F
		{"/hosts/" + strings.Repeat("a", 64), 400},
		{"/h?ns=team-a&name=host-1.example", 200},
		{"/h?ns=team-a", 200}, // no name: every name
		{"/h?ns=team-a&name=system:auth-delegator", 200},
		{"/h?ns=team-a&name=Mixed_Case", 200},
		{"/h?ns=team-a&name=a%2Fb", 400},
		{"/h?ns=team-a&name=..", 400},
		{"/h?ns=team-a&name=a%25b", 400},
		{"/h?ns=team-a&name=a%0Ab", 400},
		{"/h?ns=team.a&name=x", 400}, // a namespace is a label: no dots
	} {
		if w := do(h, "GET", c.path, "admin"); w.Code != c.want {
			t.Errorf("%s: got %d, want %d (%s)", c.path, w.Code, c.want, w.Body.String())
		}
	}
}

// Review finding K2: an audit read that no access review answered (its namespace or
// name was unusable, or the review failed) is served only if the API server accepts
// the token: one cluster-wide review with the route's first check. When the API server
// can't be reached the read is served (reads fail open in audit).
func TestAuditReadsStillNeedAValidToken(t *testing.T) {
	for _, c := range []struct {
		name, path, token string
		apiDown           bool
		want              int
	}{
		{"bad namespace, valid token", "/hosts/Bad_NS", "dev", false, 200},
		{"bad namespace, rejected token", "/hosts/Bad_NS", "bogus", false, 401},
		{"ambiguous namespace, rejected token", "/q?ns=a&ns=b", "bogus", false, 401},
		{"missing namespace, rejected token", "/q", "bogus", false, 401},
		{"denied, valid token", "/hosts/team-a", "dev", false, 200},
		{"API down, rejected token", "/hosts/team-a", "bogus", true, 200},
	} {
		t.Run(c.name, func(t *testing.T) {
			api, client := fakeapi.New(t)
			api.Allow["dev"] = []string{}
			list := auth.Check{Verb: "list", Group: "metal3.io", Resource: "baremetalhosts"}
			byPath, byQuery := list, list
			byPath.Namespace, byQuery.Namespace = auth.PathValue("ns"), auth.Query("ns")
			a, err := auth.New(auth.Options{Extension: "oct-test", Mode: auth.Audit, Client: client, Logger: quiet()}, []auth.Route{
				{Pattern: "GET /hosts/{ns}", Checks: []auth.Check{byPath}},
				{Pattern: "GET /q", Checks: []auth.Check{byQuery}},
			})
			if err != nil {
				t.Fatal(err)
			}
			api.Fail = c.apiDown
			if w := do(a.Middleware(okHandler), "GET", c.path, c.token); w.Code != c.want {
				t.Fatalf("got %d, want %d (%s)", w.Code, c.want, w.Body.String())
			}
		})
	}
}
