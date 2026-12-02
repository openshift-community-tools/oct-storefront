package validate_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/validate"
)

func TestNames(t *testing.T) {
	for _, ok := range []string{"a", "team-a", "x1"} {
		if validate.DNS1123Label(ok) != nil {
			t.Errorf("%q should be valid", ok)
		}
	}
	for _, bad := range []string{"", "-a", "a-", "A", "a_b", "a.b", strings.Repeat("a", 64), "a;rm -rf /", "../x"} {
		if validate.DNS1123Label(bad) == nil {
			t.Errorf("%q should be invalid", bad)
		}
	}
	if validate.DNS1123Subdomain("a.b-c.d") != nil || validate.DNS1123Subdomain("a..b") == nil {
		t.Error("subdomain checks")
	}
}

func TestPathSegment(t *testing.T) {
	for _, c := range []struct {
		name string
		ok   bool
	}{
		{"host-1.example", true},
		{"system:auth-delegator", true},
		{"kube:admin", true},
		{"Bad_Name", true},
		{"...", true},
		{"", false},
		{".", false},
		{"..", false},
		{"a/b", false},
		{"a%2Fb", false},
		{"a\nb", false},
		{"a\x00b", false},
		{"a\x7fb", false},
		{"a?watch=true", false},
		{"a#frag", false},
		{"a\\b", false},
	} {
		if err := validate.PathSegment(c.name); (err == nil) != c.ok {
			t.Errorf("%q: got %v, want ok=%v", c.name, err, c.ok)
		}
	}
}

func TestNamespace(t *testing.T) {
	for _, p := range []string{"default", "kube-system", "openshift-config", "openshift", "oct-storefront",
		"open-cluster-management", "open-cluster-management-agent", "open-cluster-management-hub",
		"multicluster-engine", "hypershift", "local-cluster"} {
		if validate.Namespace(p) == nil {
			t.Errorf("%q must be protected", p)
		}
	}
	for _, p := range []string{"team-a", "open-cluster", "local-cluster-2", "hypershift-demo", "my-multicluster-engine"} {
		if err := validate.Namespace(p); err != nil {
			t.Errorf("%q should be allowed: %v", p, err)
		}
	}
	if validate.Namespace("team-a", "sos-*") == nil || validate.Namespace("sos-c1", "sos-*") != nil {
		t.Error("allow-list globs")
	}
}

func TestSafeJoin(t *testing.T) {
	if p, err := validate.SafeJoin("/cache", "img/rhcos.iso"); err != nil || p != "/cache/img/rhcos.iso" {
		t.Fatalf("p=%q err=%v", p, err)
	}
	for _, bad := range []string{"", "/etc/passwd", "../etc/passwd", "a/../../x", "a\x00b", "\\x"} {
		if _, err := validate.SafeJoin("/cache", bad); err == nil {
			t.Errorf("%q should be rejected", bad)
		}
	}
}

func TestSafeArg(t *testing.T) {
	if validate.SafeArg("pool1") != nil {
		t.Error("plain arg")
	}
	for _, bad := range []string{"", "-rf", "--config=/x", "a\nb"} {
		if validate.SafeArg(bad) == nil {
			t.Errorf("%q should be rejected", bad)
		}
	}
}

func TestRunRefusesShellC(t *testing.T) {
	for _, args := range [][]string{{"sh", "-c", "id"}, {"/bin/bash", "-lc", "id"}} {
		if _, err := validate.Run(context.Background(), 0, args[0], args[1:]...); !errors.Is(err, validate.ErrShell) {
			t.Errorf("%v: got %v", args, err)
		}
	}
	out, err := validate.Run(context.Background(), 0, "echo", "a; id")
	if err != nil || strings.TrimSpace(string(out)) != "a; id" {
		t.Fatalf("arguments must not be shell-interpreted: %q %v", out, err)
	}
}

func FuzzSafeJoin(f *testing.F) {
	f.Add("a/b")
	f.Add("../x")
	f.Fuzz(func(t *testing.T, rel string) {
		p, err := validate.SafeJoin("/base", rel)
		if err == nil && p != "/base" && !strings.HasPrefix(p, "/base/") {
			t.Fatalf("%q escaped to %q", rel, p)
		}
	})
}

func FuzzDNS1123Label(f *testing.F) {
	f.Add("team-a")
	f.Fuzz(func(t *testing.T, s string) {
		if validate.DNS1123Label(s) == nil && strings.ContainsAny(s, "/.;$ `\\") {
			t.Fatalf("accepted %q", s)
		}
	})
}

// Review findings A6/A7.
func TestSafeJoinRootBaseAndSymlinks(t *testing.T) {
	if p, err := validate.SafeJoin("/", "etc/hosts"); err != nil || p != "/etc/hosts" {
		t.Fatalf("root base: %q %v", p, err)
	}
	base := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(base, "link")); err != nil {
		t.Fatal(err)
	}
	if _, err := validate.SafeJoin(base, "link/secret"); err == nil {
		t.Fatal("a symlink leading outside base must be refused")
	}
	if _, err := validate.SafeJoin(base, "new/file"); err != nil {
		t.Fatalf("a path that doesn't exist yet inside base is fine: %v", err)
	}
}

// I-16: env -S splits one argument into a whole command line. Run refuses env with
// any option before its command; Go callers set exec.Cmd.Env instead.
func TestRunRefusesEnvOptions(t *testing.T) {
	for _, c := range []struct {
		args []string
		want error // nil: runs, and echo prints -S
	}{
		{[]string{"env", "-S", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"/usr/bin/env", "-S", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"env", "-Ssh -c id"}, validate.ErrEnvOption},
		{[]string{"env", "-iS", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"env", "--split-string=sh -c id"}, validate.ErrEnvOption},
		{[]string{"env", "--unset", "HOME", "--split", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"timeout", "5", "env", "-S", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"nice", "env", "-S", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"busybox", "env", "-S", "sh -c id"}, validate.ErrEnvOption},
		{[]string{"env", "-i", "echo", "-S"}, validate.ErrEnvOption},
		{[]string{"env", "-u", "HOME", "echo", "-S"}, validate.ErrEnvOption},
		{[]string{"env", "--", "echo", "-S"}, validate.ErrEnvOption},
		// After a NAME=VALUE pair or the command, a "-S" is the command's.
		{[]string{"env", "LANG=C", "echo", "-S"}, nil},
		{[]string{"env", "echo", "-S"}, nil},
	} {
		out, err := validate.Run(context.Background(), 5*time.Second, c.args[0], c.args[1:]...)
		switch {
		case c.want != nil && !errors.Is(err, c.want):
			t.Errorf("%q: want %v, got %v", c.args, c.want, err)
		case c.want == nil && (err != nil || strings.TrimSpace(string(out)) != "-S"):
			t.Errorf("%q: got %q, %v", c.args, out, err)
		}
	}
}

func TestRunRefusesShellsThroughWrappers(t *testing.T) {
	for _, args := range [][]string{{"env", "sh", "-c", "echo x"}, {"busybox", "sh"}, {"timeout", "5", "bash", "-c", "x"}} {
		if _, err := validate.Run(context.Background(), time.Second, args[0], args[1:]...); err != validate.ErrShell {
			t.Fatalf("%v: want ErrShell, got %v", args, err)
		}
	}
}

// Review finding: more shells, and sudo -s / -i, which start one.
func TestRunRefusesMoreShellsAndSudoShells(t *testing.T) {
	for _, args := range [][]string{
		{"fish", "-c", "id"}, {"mksh", "-c", "id"}, {"csh", "-c", "id"}, {"tcsh", "-c", "id"}, {"hush", "-c", "id"},
		{"env", "fish"}, {"busybox", "hush"}, {"timeout", "5", "tcsh"},
		{"sudo", "-s"}, {"sudo", "-i"}, {"sudo", "-is"}, {"sudo", "-u", "root", "-s"}, {"sudo", "-uroot", "-i"},
		{"sudo", "--shell"}, {"sudo", "--login", "id"}, {"sudo", "--user=root", "--sh"}, {"timeout", "5", "sudo", "-i"},
	} {
		if _, err := validate.Run(context.Background(), time.Second, args[0], args[1:]...); !errors.Is(err, validate.ErrShell) {
			t.Errorf("%q: want ErrShell, got %v", args, err)
		}
	}
}
