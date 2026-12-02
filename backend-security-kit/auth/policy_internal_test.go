package auth

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/internal/fakeapi"
)

// I-11: NewPolicySource reads the policy before returning, so a backend's first
// requests already get the admin's override. A failed read is retried briefly; if it
// keeps failing, NewPolicySource logs an error and returns, and Run catches up later.
func TestNewPolicySourceReadsBeforeReturning(t *testing.T) {
	oldTimeout, oldRetry := firstReadTimeout, firstReadRetry
	firstReadTimeout, firstReadRetry = 300*time.Millisecond, 10*time.Millisecond
	t.Cleanup(func() { firstReadTimeout, firstReadRetry = oldTimeout, oldRetry })

	for _, c := range []struct {
		name     string
		failures int
		want     Mode // "" means no override yet
	}{
		{"read at once", 0, Enforce},
		{"retried after failures", 3, Enforce},
		{"API server unreachable throughout", 1 << 20, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			api, client := fakeapi.New(t)
			p := "backends:\n  oct-test:\n    authMode: enforce\n"
			api.SetPolicy(&p)
			api.FailPolicyReads(c.failures)
			logs := &bytes.Buffer{}
			start := time.Now()
			policy := NewPolicySource(client, 0, slog.New(slog.NewTextHandler(logs, nil)))
			if d := time.Since(start); d > 2*time.Second {
				t.Fatalf("NewPolicySource took %s", d)
			}
			if m, _ := policy.Mode("oct-test"); m != c.want {
				t.Fatalf("right after NewPolicySource: got %q, want %q", m, c.want)
			}
			if c.want != "" {
				return
			}
			if !strings.Contains(logs.String(), "could not read the cluster policy at startup") {
				t.Fatalf("a failed first read must be logged as an error:\n%s", logs.String())
			}
			api.FailPolicyReads(0)
			if err := policy.Refresh(context.Background()); err != nil {
				t.Fatal(err)
			}
			if m, _ := policy.Mode("oct-test"); m != Enforce {
				t.Fatalf("after the API server is back: got %q", m)
			}
		})
	}
}

// Review finding K5: the first read retries only what can pass on a retry (the API
// server unreachable, 5xx, 429), not a 403.
func TestFirstReadRetriesOnlyTransientErrors(t *testing.T) {
	oldTimeout, oldRetry := firstReadTimeout, firstReadRetry
	firstReadTimeout, firstReadRetry = 2*time.Second, 10*time.Millisecond
	t.Cleanup(func() { firstReadTimeout, firstReadRetry = oldTimeout, oldRetry })
	for _, c := range []struct {
		code      int
		want      Mode // "" means no override: it gave up after the first read
		wantReads int64
	}{
		{500, Enforce, 4},
		{503, Enforce, 4},
		{429, Enforce, 4},
		{403, "", 1},
		{401, "", 1},
	} {
		t.Run(fmt.Sprint(c.code), func(t *testing.T) {
			api, client := fakeapi.New(t)
			p := "backends:\n  oct-test:\n    authMode: enforce\n"
			api.SetPolicy(&p)
			api.FailPolicyReadsWith(3, c.code)
			policy := NewPolicySource(client, 0, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)))
			if m, _ := policy.Mode("oct-test"); m != c.want {
				t.Fatalf("got %q, want %q", m, c.want)
			}
			if n := api.PolicyReads.Load(); n != c.wantReads {
				t.Fatalf("%d reads, want %d", n, c.wantReads)
			}
		})
	}
}

// K5: a cancelled context (SIGTERM) ends the first read's retries at once.
func TestFirstReadStopsWithItsContext(t *testing.T) {
	oldTimeout, oldRetry := firstReadTimeout, firstReadRetry
	firstReadTimeout, firstReadRetry = time.Minute, 10*time.Millisecond
	t.Cleanup(func() { firstReadTimeout, firstReadRetry = oldTimeout, oldRetry })
	api, client := fakeapi.New(t)
	api.FailPolicyReads(1 << 20)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)
	start := time.Now()
	NewPolicySourceContext(ctx, client, 0, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)))
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("NewPolicySourceContext took %s after its context was cancelled", d)
	}
}

// K5: Run polls one interval after it starts (the constructor has just read), and a
// source without a client does nothing.
func TestRunWaitsAnIntervalAndNilClient(t *testing.T) {
	api, client := fakeapi.New(t)
	policy := NewPolicySource(client, time.Hour, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { policy.Run(ctx); close(done) }()
	time.Sleep(50 * time.Millisecond)
	cancel()
	<-done
	if n := api.PolicyReads.Load(); n != 1 {
		t.Fatalf("%d policy reads, want 1 (the constructor's)", n)
	}

	empty := NewPolicySource(nil, 0, nil)
	if err := empty.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh without a client: %v", err)
	}
}
