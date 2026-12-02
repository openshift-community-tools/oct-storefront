package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/kubeclient"
)

// The cluster policy written by cluster admins (see oct-storefront docs/security-model.md).
const (
	PolicyNamespace = "oct-storefront"
	PolicyConfigMap = "community-tools-policy"
	PolicyKey       = "policy.yaml"
)

// PolicySource polls the cluster policy for runtime auth-mode overrides:
//
//	backends:
//	  oct-baremetal:
//	    authMode: audit
//
// Only audit and enforce are accepted; an override can never turn checks off. The
// mode applies to reads only: writes and Sensitive routes are enforced either way.
// Note that audit serves reads that fail their check (it only logs), so who may edit
// the policy ConfigMap matters: cluster admins, and anyone bound to the admin or edit
// role in the oct-storefront namespace. Keep those bindings to people who may change
// security settings.
// Every authenticated user may read the policy ConfigMap, so the backend's
// ServiceAccount needs no extra RBAC.
type PolicySource struct {
	client   *kubeclient.Client
	interval time.Duration
	log      *slog.Logger

	mu       sync.RWMutex
	modes    map[string]Mode
	lastWarn string
}

// The first read in NewPolicySource is retried every firstReadRetry for up to
// firstReadTimeout.
var (
	firstReadTimeout = 5 * time.Second
	firstReadRetry   = time.Second
)

// NewPolicySource creates a source that polls every interval (60s when zero) once Run
// is started. It reads the policy once before returning, retrying for a few seconds
// when the API server can't be reached (or answers 5xx or 429), so a backend's first
// requests already get the admin's override. If that read fails it logs an error and
// Run keeps trying.
func NewPolicySource(client *kubeclient.Client, interval time.Duration, log *slog.Logger) *PolicySource {
	return NewPolicySourceContext(context.Background(), client, interval, log)
}

// NewPolicySourceContext is NewPolicySource with a context that can cancel the first
// read (for example on SIGTERM).
func NewPolicySourceContext(ctx context.Context, client *kubeclient.Client, interval time.Duration, log *slog.Logger) *PolicySource {
	if interval <= 0 {
		interval = 60 * time.Second
	}
	if log == nil {
		log = slog.Default()
	}
	p := &PolicySource{client: client, interval: interval, log: log, modes: map[string]Mode{}}
	if client != nil {
		p.firstRead(ctx)
	}
	return p
}

func (p *PolicySource) firstRead(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, firstReadTimeout)
	defer cancel()
	for {
		err := p.Refresh(ctx)
		if err == nil {
			return
		}
		if retryable(err) {
			select {
			case <-ctx.Done():
			case <-time.After(firstReadRetry):
				continue
			}
		}
		p.log.Error("could not read the cluster policy at startup: admin auth-mode overrides (backends.<extension>.authMode) apply once it can be read; until then reads follow AUTH_MODE (writes are always checked)",
			"error", err)
		return
	}
}

// retryable: the API server couldn't be reached, or answered 5xx or 429. Other
// answers (403, for example) won't change by asking again within seconds.
func retryable(err error) bool {
	var se *kubeclient.StatusError
	if errors.As(err, &se) {
		return se.Code >= 500 || se.Code == http.StatusTooManyRequests
	}
	return true
}

// Mode returns the override for an extension, if the policy sets one.
func (p *PolicySource) Mode(extension string) (Mode, bool) {
	if p == nil {
		return "", false
	}
	p.mu.RLock()
	defer p.mu.RUnlock()
	m, ok := p.modes[extension]
	return m, ok
}

// Set replaces the overrides (used by Refresh and tests).
func (p *PolicySource) Set(modes map[string]Mode) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.modes = modes
}

// Refresh reads the policy once. A missing policy (404) means no overrides. When
// the policy can't be read (Refresh returns the error), or policy.yaml can't be
// parsed (invalid YAML, or backends isn't a mapping), the last good overrides stay
// and the problem is logged. An invalid entry is ignored on its own, with a warning;
// one whose authMode is invalid keeps its last good value. Without a client it does
// nothing.
func (p *PolicySource) Refresh(ctx context.Context) error {
	if p.client == nil {
		return nil
	}
	data, err := p.client.GetConfigMap(ctx, PolicyNamespace, PolicyConfigMap)
	if kubeclient.IsStatus(err, 404) {
		p.update(map[string]Mode{}, nil, nil, true)
		return nil
	}
	if err != nil {
		return err
	}
	modes, warns, badMode, usable := parseOverrides(data[PolicyKey])
	p.update(modes, warns, badMode, usable)
	return nil
}

// update applies a parsed policy (unless it was unusable) and logs what changed.
// Entries named in badMode (an invalid authMode) keep their current override.
func (p *PolicySource) update(modes map[string]Mode, warns, badMode []string, usable bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if w := strings.Join(warns, "; "); w != p.lastWarn {
		p.lastWarn = w
		switch {
		case !usable:
			p.log.Error("cluster policy: "+w+"; keeping the last good auth-mode overrides", "overrides", p.modes)
		case w != "":
			p.log.Warn("cluster policy: problems in backends", "problems", w)
		}
	}
	if !usable {
		return
	}
	for _, name := range badMode {
		if old, ok := p.modes[name]; ok {
			modes[name] = old
		}
	}
	if !maps.Equal(modes, p.modes) {
		p.log.Info("cluster policy: backend auth-mode overrides", "overrides", modes)
	}
	p.modes = modes
}

// Run polls every interval until ctx is done. The first poll is one interval after
// Run starts: the constructor has just read the policy.
func (p *PolicySource) Run(ctx context.Context) {
	t := time.NewTicker(p.interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if err := p.Refresh(ctx); err != nil && ctx.Err() == nil {
			p.log.Warn("could not read the cluster policy; keeping the last auth-mode overrides", "error", err)
		}
	}
}

// ParseBackendOverrides extracts backends.<name>.authMode from policy.yaml with a
// real YAML parser, so the kit reads the policy exactly as the storefront's policy
// page does. Invalid YAML or invalid entries yield no override for them;
// ParseBackendOverridesWarn also says why. (PolicySource keeps its last good
// overrides when the whole policy can't be parsed.)
func ParseBackendOverrides(policyYAML string) map[string]Mode {
	m, _ := ParseBackendOverridesWarn(policyYAML)
	return m
}

// ParseBackendOverridesWarn is ParseBackendOverrides plus the problems found.
func ParseBackendOverridesWarn(policyYAML string) (map[string]Mode, []string) {
	m, warns, _, _ := parseOverrides(policyYAML)
	return m, warns
}

// parseOverrides also names the entries whose authMode is invalid, and reports whether
// the policy could be used at all: false for invalid YAML or a backends value that
// isn't a mapping.
func parseOverrides(policyYAML string) (out map[string]Mode, warns, badMode []string, usable bool) {
	out = map[string]Mode{}
	text := strings.TrimPrefix(policyYAML, "\ufeff")
	if strings.TrimSpace(text) == "" {
		return out, nil, nil, true
	}
	var doc map[string]any
	if err := yaml.Unmarshal([]byte(text), &doc); err != nil {
		return out, []string{"policy.yaml is not valid YAML (" + err.Error() + ")"}, nil, false
	}
	raw, ok := doc["backends"]
	if !ok || raw == nil {
		return out, nil, nil, true
	}
	backends, ok := raw.(map[string]any)
	if !ok {
		return out, []string{"backends must be a mapping of extension names"}, nil, false
	}
	for name, v := range backends {
		entry, ok := v.(map[string]any)
		if !ok {
			warns = append(warns, "backends."+name+" must be a mapping with authMode; ignored")
			continue
		}
		am, ok := entry["authMode"]
		if !ok {
			warns = append(warns, "backends."+name+" has no authMode; ignored")
			continue
		}
		str, _ := am.(string)
		mode, ok := asOverride(str)
		if !ok {
			warns = append(warns, fmt.Sprintf("backends.%s.authMode %q is not audit or enforce; ignored (its last good value stays)", name, am))
			badMode = append(badMode, name)
			continue
		}
		out[name] = mode
	}
	sort.Strings(warns)
	return out, warns, badMode, true
}

func asOverride(v string) (Mode, bool) {
	switch Mode(strings.ToLower(strings.TrimSpace(v))) {
	case Audit:
		return Audit, true
	case Enforce:
		return Enforce, true
	}
	return "", false
}
