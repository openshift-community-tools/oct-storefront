package auth_test

import (
	"bytes"
	"context"
	"log/slog"
	"reflect"
	"strings"
	"testing"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/auth"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/internal/fakeapi"
)

func TestParseBackendOverrides(t *testing.T) {
	cases := map[string]map[string]auth.Mode{
		"":                           {},
		"mode: warn\nbackends: {}\n": {},
		"backends:\n  oct-a:\n    authMode: audit\n  oct-b:\n    authMode: \"enforce\"\nperTool: {}\n":    {"oct-a": auth.Audit, "oct-b": auth.Enforce},
		"backends:\n  oct-a: { authMode: audit }  # temporary\n":                                          {"oct-a": auth.Audit},
		"backends: { oct-a: { authMode: audit }, oct-b: { authMode: enforce } }\n":                        {"oct-a": auth.Audit, "oct-b": auth.Enforce},
		"backends:\n  oct-a:\n    authMode: off\n":                                                        {},
		"backends: {}\n#   oct-a:\n#     authMode: audit\n":                                               {},
		"telemetry: full\nbackends:\n    oct-a:\n        other: 1\n        authMode: audit\nmode: warn\n": {"oct-a": auth.Audit},
		// Invalid YAML (bad indentation) gives no overrides, as in the storefront.
		"backends:\n  oct-a:\n    authMode: audit\nmode: warn\n  oct-z:\n    authMode: audit\n": {},
		// Review findings: real YAML forms the old line parser missed or misread.
		"\"backends\":\n  oct-a:\n    authMode: enforce\n":          {"oct-a": auth.Enforce},
		"backends :\n  oct-a:\n    authMode: enforce\n":             {"oct-a": auth.Enforce},
		"\ufeffbackends:\n  oct-a:\n    authMode: enforce\n":        {"oct-a": auth.Enforce},
		"backends:\n  oct-a:\n    authMode: !!str enforce\n":        {"oct-a": auth.Enforce},
		"backends:\n  oct-a: {x: {y: 1}, authMode: enforce}\n":      {"oct-a": auth.Enforce},
		"backends:\n  oct-a:\n    notes:\n      authMode: audit\n":  {},
		"nested:\n  backends:\n    oct-a:\n      authMode: audit\n": {},
	}
	for in, want := range cases {
		if got := auth.ParseBackendOverrides(in); !reflect.DeepEqual(got, want) {
			t.Errorf("input:\n%s\ngot %v want %v", in, got, want)
		}
	}
}

// The shipped example policy (oct-storefront deploy/policy) has only commented overrides.
func TestParseShippedExampleShape(t *testing.T) {
	in := "mode: warn\nbackends: {}\n#   oct-baremetal:\n#     authMode: audit\nperTool: {}\n"
	if got := auth.ParseBackendOverrides(in); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}

// I-11: an admin's override survives a policy that can't be read or parsed; only a
// valid policy, or a deleted one (404), changes it.
func TestPolicySourceKeepsTheLastGoodOverrides(t *testing.T) {
	api, client := fakeapi.New(t)
	logs := &bytes.Buffer{}
	policy := auth.NewPolicySource(client, 0, slog.New(slog.NewTextHandler(logs, nil)))
	str := func(s string) *string { return &s }
	steps := []struct {
		name     string
		policy   *string
		failRead bool
		wantErr  bool
		want     auth.Mode // "" means no override
	}{
		{name: "enforce set", policy: str("backends:\n  oct-test:\n    authMode: enforce\n"), want: auth.Enforce},
		{name: "invalid YAML keeps it", policy: str("backends:\n  oct-test:\n    authMode: audit\nmode: warn\n  oct-z: {\n"), want: auth.Enforce},
		{name: "backends not a mapping keeps it", policy: str("backends: [oct-test]\n"), want: auth.Enforce},
		{name: "a failed read keeps it", policy: str("backends: {}\n"), failRead: true, wantErr: true, want: auth.Enforce},
		{name: "a valid change applies", policy: str("backends:\n  oct-test:\n    authMode: audit\n"), want: auth.Audit},
		{name: "an invalid authMode keeps the entry's last good value", policy: str("backends:\n  oct-test:\n    authMode: enforcee\n"), want: auth.Audit},
		{name: "enforce again", policy: str("backends: { oct-test: { authMode: enforce } }\n"), want: auth.Enforce},
		{name: "a broken entry is ignored on its own", policy: str("backends:\n  oct-test: [enforce]\n"), want: ""},
		{name: "enforce after that", policy: str("backends: { oct-test: { authMode: enforce } }\n"), want: auth.Enforce},
		{name: "valid policy without backends clears it", policy: str("mode: warn\n"), want: ""},
		{name: "enforce once more", policy: str("backends: { oct-test: { authMode: enforce } }\n"), want: auth.Enforce},
		{name: "a deleted policy (404) clears it", policy: nil, want: ""},
	}
	for _, s := range steps {
		api.SetPolicy(s.policy)
		if s.failRead {
			api.FailPolicyReads(1)
		}
		err := policy.Refresh(context.Background())
		if (err != nil) != s.wantErr {
			t.Fatalf("%s: Refresh error %v, want error %v", s.name, err, s.wantErr)
		}
		got, ok := policy.Mode("oct-test")
		if got != s.want || ok != (s.want != "") {
			t.Fatalf("%s: got %q (%v), want %q", s.name, got, ok, s.want)
		}
	}
	for _, want := range []string{"is not valid YAML", "keeping the last good auth-mode overrides", "backends must be a mapping"} {
		if !strings.Contains(logs.String(), want) {
			t.Errorf("log lacks %q:\n%s", want, logs.String())
		}
	}
}

func FuzzParseBackendOverrides(f *testing.F) {
	f.Add("backends:\n  oct-a:\n    authMode: audit\n")
	f.Add("backends: { a: { authMode: enforce } }")
	f.Add("backends: {a:{")
	f.Fuzz(func(t *testing.T, s string) {
		for _, m := range auth.ParseBackendOverrides(s) {
			if m != auth.Audit && m != auth.Enforce {
				t.Fatalf("invalid mode %q", m)
			}
		}
	})
}
