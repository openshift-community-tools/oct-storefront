// Package auth checks every request to an extension backend against a per-route
// permission table.
//
// The OpenShift console proxy forwards the logged-in user's token when the
// ConsolePlugin proxy sets `authorization: UserToken`. For each request the
// middleware asks the API server, with that token, whether the user may do what the
// route needs (a SelfSubjectAccessReview). The backend's own ServiceAccount needs no
// extra RBAC for this, and the API server's answer is the source of truth.
//
// What is always enforced, whatever the mode:
//   - writes (every method but GET and HEAD: POST, PUT, PATCH, DELETE…) and routes
//     marked Sensitive: denied → 403, unmapped route → 403, API server unreachable
//     → 503 (fails closed);
//   - a missing or invalid token on a route that isn't Public → 401 (except reads
//     in off mode, which are not checked at all).
//
// The mode decides what happens to reads (GET and HEAD) that fail a check:
//   - enforce: refused, like writes.
//   - audit: served, and what enforce would have done is logged.
//   - off: reads are not checked (local development only; logged loudly at start).
//
// The mode comes from the AUTH_MODE environment variable (default audit; new
// extensions set enforce in their Deployment). A cluster
// admin can override it per extension at runtime in the cluster policy
// (backends.<extension>.authMode: audit | enforce); see PolicySource.
//
// Rules for the routes behind it:
//   - every pattern names its HTTP method ("GET /x", "POST /x"); New refuses one
//     without, because a single check list would then let writes through on a read check;
//   - GET and HEAD handlers must not change anything: in audit, reads that fail their
//     check are served;
//   - mark Sensitive every route that returns secrets or credentials, and websocket,
//     exec or other streaming endpoints (they start with a GET);
//   - Sensitive is only reliable with Handler(): with Middleware, a request that the
//     app's mux routes but whose pattern isn't exactly the table's isn't protected.
package auth

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/kubeclient"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/validate"
)

// Mode is how strictly requests are checked.
type Mode string

const (
	Off     Mode = "off"
	Audit   Mode = "audit"
	Enforce Mode = "enforce"
)

// ModeFromEnv reads AUTH_MODE: enforce, audit or off. The mode applies to reads only;
// writes and Sensitive routes are always enforced and always need a valid token. A read
// without a valid token is refused too, except in off mode; in audit, a read is served
// when the API server can't be reached; Public routes are never checked. Unset or
// invalid values mean audit, so a manifest that forgets
// the variable logs would-be denials of reads instead of refusing them. New extensions
// set AUTH_MODE=enforce in their Deployment (the template does); existing ones ship
// audit until an admin enables enforce in the cluster policy. New logs an invalid
// value with Options.Logger.
func ModeFromEnv() Mode {
	m, _ := modeFromEnv()
	return m
}

// modeFromEnv also reports whether AUTH_MODE is set to something unknown.
func modeFromEnv() (mode Mode, invalid bool) {
	raw := os.Getenv("AUTH_MODE")
	switch m := Mode(strings.ToLower(strings.TrimSpace(raw))); m {
	case Off, Audit, Enforce:
		return m, false
	case "":
		return Audit, false
	}
	return Audit, true
}

// Extractor reads a value (namespace or name) from a request.
type Extractor func(*http.Request) string

// PathValue reads a {wildcard} from the route pattern.
func PathValue(name string) Extractor {
	return func(r *http.Request) string { return r.PathValue(name) }
}

// ambiguous is returned by Query when the value can't be trusted to be the one the
// handler will act on; check() answers 400 for it.
const ambiguous = "\x00ambiguous"

// Query reads a URL query parameter. It fails closed (400) when the parameter is
// repeated, or when the request carries a form body: r.FormValue prefers a body value
// with the same key, so the handler could act on something other than what was
// checked. Handlers must read the value the same way: r.URL.Query().Get(name).
func Query(name string) Extractor {
	return func(r *http.Request) string {
		vals := r.URL.Query()[name]
		if len(vals) == 0 {
			return ""
		}
		ct := strings.ToLower(r.Header.Get("Content-Type"))
		if len(vals) > 1 || strings.HasPrefix(ct, "application/x-www-form-urlencoded") || strings.HasPrefix(ct, "multipart/form-data") {
			return ambiguous
		}
		return vals[0]
	}
}

// JSONField reads a top-level string field of a JSON request body (up to 1 MiB),
// or def when the field is absent or empty. The body is put back unchanged, so the
// handler decodes exactly the bytes that were checked (encoding/json picks the last
// of duplicate keys in both places). A body that isn't a JSON object fails closed
// (400), and so does one with a key that differs from name only in case
// ("Namespace", "NAMESPACE", or Unicode folds such as "nameſpace"): encoding/json
// matches struct fields case-insensitively, so the handler could act on that key
// instead of the one checked.
func JSONField(name, def string) Extractor {
	return func(r *http.Request) string {
		if r.Body == nil {
			return def
		}
		data, err := io.ReadAll(io.LimitReader(r.Body, 1<<20+1))
		_ = r.Body.Close()
		r.Body = io.NopCloser(bytes.NewReader(data))
		if err != nil || len(data) > 1<<20 {
			return ambiguous
		}
		if len(bytes.TrimSpace(data)) == 0 {
			return def
		}
		var obj map[string]json.RawMessage
		if json.Unmarshal(data, &obj) != nil {
			return ambiguous
		}
		for k := range obj {
			// strings.EqualFold folds like encoding/json's field matching (Unicode
			// simple folding: the Kelvin sign U+212A matches k, U+017F ſ matches s).
			if k != name && strings.EqualFold(k, name) {
				return ambiguous
			}
		}
		raw, ok := obj[name]
		if !ok {
			return def
		}
		var v string
		if json.Unmarshal(raw, &v) != nil {
			return ambiguous
		}
		if v == "" {
			return def
		}
		return v
	}
}

// Fixed always returns s.
func Fixed(s string) Extractor { return func(*http.Request) string { return s } }

// Check is one permission the caller must have, in Kubernetes RBAC terms.
type Check struct {
	Verb        string
	Group       string // "" is the core API group
	Resource    string
	Subresource string
	// Namespace and Name are optional. A nil Namespace means a cluster-wide check.
	// The namespace must be a DNS-1123 label and the name one safe path segment
	// (validate.PathSegment: names such as system:auth-delegator are fine); anything
	// else is refused (400).
	Namespace Extractor
	Name      Extractor
}

func (c Check) String() string {
	g := c.Group
	if g == "" {
		g = "core"
	}
	res := c.Resource
	if c.Subresource != "" {
		res += "/" + c.Subresource
	}
	return fmt.Sprintf("%s %s (%s)", c.Verb, res, g)
}

// Route maps a Go 1.22 ServeMux pattern ("GET /api/v1/hosts/{ns}/{name}") to the
// permissions it needs. The pattern must name its method. All checks must pass. Public
// routes are never checked: use them only for things that must work without a user,
// such as an image Ironic fetches; they are GET (which includes HEAD) or HEAD unless
// PublicWrites is set.
//
// Prefer setting Handler and serving Authorizer.Handler(): then one pattern decides
// both what is checked and what runs, and the table can't drift from the app's
// routes. With Middleware the table and the app's mux are separate and must match.
type Route struct {
	Pattern string
	Checks  []Check
	Public  bool
	// Sensitive routes are enforced in every mode, reads included, like writes. Use it
	// for reads that hand out secrets, such as credential or kubeconfig downloads, and
	// for websocket, exec and other streaming endpoints. Only reliable with Handler().
	Sensitive bool
	// PublicWrites allows a Public route with a method other than GET or HEAD: anyone
	// who reaches the backend can then call it without a token.
	PublicWrites bool
	// Subtree allows a Public pattern ending in "/" (which matches everything below it).
	// Without it New refuses such patterns: they easily cover routes added later.
	Subtree bool
	Handler http.Handler
}

// Options configure an Authorizer.
type Options struct {
	// Extension is the catalog name, e.g. oct-baremetal. Used for policy overrides and logs.
	Extension string
	// Mode is the Deployment's mode, normally ModeFromEnv().
	Mode Mode
	// Client performs the access reviews.
	Client *kubeclient.Client
	// Policy supplies runtime overrides from the cluster policy (optional).
	Policy *PolicySource
	// CacheTTL for access-review answers (default 30s).
	CacheTTL time.Duration
	// IdentifyUsers adds the username to deny and audit log lines, and to Username(ctx).
	// It is looked up with a TokenReview only when one of those needs it; a failed lookup
	// counts as unknown for unknownUserTTL. The ServiceAccount needs a ClusterRole rule
	// allowing create on tokenreviews (group authentication.k8s.io), nothing broader.
	IdentifyUsers bool
	Logger        *slog.Logger
}

// Authorizer is the middleware. Create it with New.
type Authorizer struct {
	opts   Options
	routes []Route
	mux    *http.ServeMux
	cache  *cache
	// rejected remembers tokens the API server refused, briefly and apart from the
	// answer cache, so a flood of made-up tokens can't evict real users' answers.
	rejected *cache
	// unknownUsers remembers tokens whose username couldn't be looked up, so a failing
	// TokenReview (no RBAC, timeout) isn't repeated for every log line.
	unknownUsers *cache
	log          *slog.Logger
}

type ctxKey int

const (
	tokenKey ctxKey = iota
	userKey
)

// UserToken returns the caller's token for user-scoped API calls from a handler.
func UserToken(ctx context.Context) string { s, _ := ctx.Value(tokenKey).(string); return s }

// Username returns the caller's username when IdentifyUsers is on, else "". The first
// call for a request looks it up (TokenReview, cached).
func Username(ctx context.Context) string {
	if u, ok := ctx.Value(userKey).(*lazyUser); ok {
		u.once.Do(func() { u.name = u.lookup() })
		return u.name
	}
	return ""
}

// lazyUser looks a request's username up once, when something asks for it.
type lazyUser struct {
	once   sync.Once
	lookup func() string
	name   string
}

// New validates the table and builds the middleware.
func New(opts Options, routes []Route) (a *Authorizer, err error) {
	if opts.Client == nil {
		return nil, errors.New("auth: Options.Client is required")
	}
	if opts.Extension == "" {
		return nil, errors.New("auth: Options.Extension is required")
	}
	switch opts.Mode {
	case Off, Audit, Enforce:
	case "":
		opts.Mode = Enforce
	default:
		return nil, fmt.Errorf("auth: unknown mode %q", opts.Mode)
	}
	if opts.CacheTTL <= 0 {
		opts.CacheTTL = 30 * time.Second
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	a = &Authorizer{opts: opts, routes: routes, mux: http.NewServeMux(), cache: newCache(opts.CacheTTL, 10000), rejected: newCache(rejectedTTL, 1000), unknownUsers: newCache(unknownUserTTL, 1000), log: opts.Logger}
	withHandler := 0
	for i := range routes {
		rt := routes[i]
		if rt.Handler != nil {
			withHandler++
		}
		if !rt.Public && len(rt.Checks) == 0 {
			return nil, fmt.Errorf("auth: route %q has no checks; add one or mark it Public", rt.Pattern)
		}
		if rt.Public && rt.Sensitive {
			return nil, fmt.Errorf("auth: route %q is both Public (never checked) and Sensitive (always checked)", rt.Pattern)
		}
		switch method := patternMethod(rt.Pattern); {
		case method == "" && !rt.Public:
			return nil, fmt.Errorf("auth: route %q has no HTTP method; one check list would then cover every method, so a read check would let writes through. Add one route per method (\"GET /path\", \"POST /path\")", rt.Pattern)
		case rt.Public && method != http.MethodGet && method != http.MethodHead && !rt.PublicWrites:
			return nil, fmt.Errorf("auth: public route %q accepts writes without a token; make it GET or HEAD, or set PublicWrites: true if that is intended", rt.Pattern)
		}
		if rt.Public && strings.HasSuffix(rt.Pattern, "/") && !rt.Subtree {
			return nil, fmt.Errorf("auth: public route %q ends in / and so matches every path below it; set Subtree: true if that is intended", rt.Pattern)
		}
		for _, c := range rt.Checks {
			if c.Verb == "" || c.Resource == "" {
				return nil, fmt.Errorf("auth: route %q has a check without Verb or Resource", rt.Pattern)
			}
		}
		if err := a.register(rt); err != nil {
			return nil, err
		}
	}
	if withHandler != 0 && withHandler != len(routes) {
		return nil, errors.New("auth: set Handler on every route or on none (with Handler, serve Authorizer.Handler())")
	}
	mode, source := a.EffectiveMode(), "AUTH_MODE"
	if mode != opts.Mode {
		source = "cluster policy"
	}
	if mode == Off {
		a.log.Warn("AUTH_MODE=off: reads (GET, HEAD) are NOT checked. Use only for local development. Writes and Sensitive routes are still checked.", "extension", opts.Extension)
	} else {
		a.log.Info("permission checks active", "extension", opts.Extension, "mode", string(mode), "modeFrom", source,
			"reads", readsIn[mode], "writes", "always enforced (POST, PUT, PATCH, DELETE), and so are routes marked Sensitive")
	}
	if _, invalid := modeFromEnv(); invalid {
		a.log.Warn("AUTH_MODE has an unknown value; ModeFromEnv uses audit for reads (would-be denials are only logged; writes are always checked)",
			"extension", opts.Extension, "value", os.Getenv("AUTH_MODE"))
	}
	return a, nil
}

// patternMethod is the method of a ServeMux pattern ("GET /x" -> "GET"), or "".
func patternMethod(pattern string) string {
	if f := strings.Fields(pattern); len(f) > 1 {
		return f[0]
	}
	return ""
}

var readsIn = map[Mode]string{
	Enforce: "enforced",
	Audit:   "audit: would-be denials are logged and the request is served; a missing or invalid token is still refused",
}

type routeKey struct{}

func (a *Authorizer) register(rt Route) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("auth: invalid route pattern %q: %v", rt.Pattern, r)
		}
	}()
	a.mux.Handle(rt.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Reached only through Middleware, which stores the continuation in the context.
		if next, ok := r.Context().Value(routeKey{}).(func(http.ResponseWriter, *http.Request, Route)); ok {
			next(w, r, rt)
		}
	}))
	return nil
}

// EffectiveMode is the Deployment's mode unless the cluster policy overrides it.
func (a *Authorizer) EffectiveMode() Mode {
	if m, ok := a.opts.Policy.Mode(a.opts.Extension); ok {
		return m
	}
	return a.opts.Mode
}

// Middleware checks each request before it reaches next (the app's own mux, which
// must route the same patterns as the table).
func (a *Authorizer) Middleware(next http.Handler) http.Handler { return a.serve(next) }

// Handler serves the routes' own Handlers after their checks: one pattern decides
// both. Requires Route.Handler on every route.
func (a *Authorizer) Handler() http.Handler { return a.serve(nil) }

var notFound = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { writeError(w, http.StatusNotFound, "no such route") })

func (a *Authorizer) serve(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mode := a.EffectiveMode()
		token := bearer(r)
		// The handler never sees the raw header, so it can't log it or copy it onto
		// another request by accident. Code that calls the Kubernetes API as the
		// caller gets the token explicitly from UserToken(ctx).
		if r.Header.Get("Authorization") != "" {
			r = r.Clone(r.Context())
			r.Header.Del("Authorization")
		}
		if token != "" {
			r = r.WithContext(context.WithValue(r.Context(), tokenKey, token))
		}
		if _, pattern := a.mux.Handler(r); pattern == "" {
			fallback := next
			if fallback == nil {
				fallback = notFound
			}
			if a.admit(w, r, fallback, mode, false, token) {
				a.decide(w, r, fallback, enforced(mode, r, false), http.StatusForbidden, "no permission rule for this route")
			}
			return
		}
		cont := func(w http.ResponseWriter, r *http.Request, rt Route) {
			h := next
			if h == nil {
				h = rt.Handler
			}
			if h == nil {
				writeError(w, http.StatusInternalServerError, "route has no handler")
				return
			}
			a.check(w, r, h, mode, rt, token)
		}
		a.mux.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), routeKey{}, cont)))
	})
}

func (a *Authorizer) check(w http.ResponseWriter, r *http.Request, next http.Handler, mode Mode, rt Route, token string) {
	if rt.Public {
		next.ServeHTTP(w, r)
		return
	}
	if !a.admit(w, r, next, mode, rt.Sensitive, token) {
		return
	}
	enforce := enforced(mode, r, rt.Sensitive)
	if a.opts.IdentifyUsers {
		ctx := r.Context()
		r = r.WithContext(context.WithValue(ctx, userKey, &lazyUser{lookup: func() string {
			if _, rejected := a.rejected.get(tokenHash(token)); rejected {
				return ""
			}
			return a.username(ctx, token)
		}}))
	}
	// reviewed: an access review answered, so the API server accepted the token.
	reviewed := false
	// fail applies a check that couldn't be made. An audit read served without any
	// answered review first gets one cluster-wide review with the route's first check,
	// so a token the API server rejects is still refused (401). When the API server
	// can't be reached the read is served: reads fail open in audit.
	fail := func(code int, msg string) {
		if !enforce && !reviewed {
			c := rt.Checks[0]
			ra := kubeclient.ResourceAttributes{Verb: c.Verb, Group: c.Group, Resource: c.Resource, Subresource: c.Subresource}
			if _, err := a.review(r.Context(), token, ra); kubeclient.IsStatus(err, http.StatusUnauthorized) {
				a.deny(w, r, http.StatusUnauthorized, "the user token was rejected by the API server")
				return
			}
		}
		a.decide(w, r, next, enforce, code, msg)
	}
	for _, c := range rt.Checks {
		ra := kubeclient.ResourceAttributes{Verb: c.Verb, Group: c.Group, Resource: c.Resource, Subresource: c.Subresource}
		if c.Namespace != nil {
			ra.Namespace = c.Namespace(r)
			if msg := badValue("namespace", ra.Namespace, validate.DNS1123Label); msg != "" {
				fail(http.StatusBadRequest, msg+" for permission check "+c.String())
				return
			}
		}
		// An empty name is fine: the check then covers every name of the resource.
		if c.Name != nil {
			if ra.Name = c.Name(r); ra.Name != "" {
				if msg := badValue("name", ra.Name, validate.PathSegment); msg != "" {
					fail(http.StatusBadRequest, msg+" for permission check "+c.String())
					return
				}
			}
		}
		allowed, err := a.review(r.Context(), token, ra)
		switch {
		case kubeclient.IsStatus(err, http.StatusUnauthorized):
			a.deny(w, r, http.StatusUnauthorized, "the user token was rejected by the API server")
			return
		case err != nil:
			a.log.Error("access review failed", "extension", a.opts.Extension, "error", err)
			fail(http.StatusServiceUnavailable, "could not check permissions")
			return
		}
		reviewed = true
		switch {
		case !allowed:
			where := "cluster-wide"
			if ra.Namespace != "" {
				where = "in namespace " + ra.Namespace
			}
			a.decide(w, r, next, enforce, http.StatusForbidden, fmt.Sprintf("needs %s %s", c.String(), where))
			return
		}
	}
	next.ServeHTTP(w, r)
}

// badValue explains why an extracted namespace or name can't be checked, or returns "".
func badValue(what, v string, valid func(string) error) string {
	switch {
	case v == ambiguous:
		return "ambiguous " + what + " parameter"
	case v == "":
		return "missing " + what
	case valid(v) != nil:
		return fmt.Sprintf("invalid %s %.64q", what, v) // at most 64 characters of it
	}
	return ""
}

// isRead: GET and HEAD follow the mode; every other method is a write.
func isRead(r *http.Request) bool { return r.Method == http.MethodGet || r.Method == http.MethodHead }

// enforced reports whether a failed check on r is refused: always for writes and
// Sensitive routes, and for reads in enforce mode.
func enforced(mode Mode, r *http.Request, sensitive bool) bool {
	return mode == Enforce || sensitive || !isRead(r)
}

// admit handles what every request to a route that isn't Public shares. Reads in off
// mode are served unchecked; otherwise a request without a token is refused (401) in
// every mode. It reports whether the checks should run.
func (a *Authorizer) admit(w http.ResponseWriter, r *http.Request, next http.Handler, mode Mode, sensitive bool, token string) bool {
	if mode == Off && !enforced(mode, r, sensitive) {
		next.ServeHTTP(w, r)
		return false
	}
	if token == "" {
		a.deny(w, r, http.StatusUnauthorized, "no user token (the ConsolePlugin proxy needs authorization: UserToken)")
		return false
	}
	return true
}

// decide applies a failed check: refused with code when enforce is set, otherwise
// (a read in audit mode) logged and served.
func (a *Authorizer) decide(w http.ResponseWriter, r *http.Request, next http.Handler, enforce bool, code int, msg string) {
	if enforce {
		a.deny(w, r, code, msg)
		return
	}
	a.log.Warn("audit: request would be denied in enforce mode", a.logAttrs(r, code, msg)...)
	next.ServeHTTP(w, r)
}

// deny refuses the request with code.
func (a *Authorizer) deny(w http.ResponseWriter, r *http.Request, code int, msg string) {
	a.log.Info("request denied", a.logAttrs(r, code, msg)...)
	writeError(w, code, msg)
}

func (a *Authorizer) logAttrs(r *http.Request, code int, msg string) []any {
	attrs := []any{"extension", a.opts.Extension, "method", r.Method, "path", r.URL.Path, "status", code, "reason", msg}
	if u := Username(r.Context()); u != "" {
		attrs = append(attrs, "user", u)
	}
	return attrs
}

func (a *Authorizer) review(ctx context.Context, token string, ra kubeclient.ResourceAttributes) (bool, error) {
	attrs, _ := json.Marshal([]string{ra.Verb, ra.Group, ra.Resource, ra.Subresource, ra.Namespace, ra.Name})
	th := tokenHash(token)
	key := th + "|" + tokenHash(string(attrs))
	if v, ok := a.cache.get(key); ok {
		return v, nil
	}
	// A token the API server rejected stays rejected for a few seconds (rejectedTTL),
	// so a client sending made-up tokens costs about one access review per token, and a
	// transient 401 doesn't lock a real user out for long.
	if _, ok := a.rejected.get(th); ok {
		return false, &kubeclient.StatusError{Code: http.StatusUnauthorized}
	}
	allowed, _, err := a.opts.Client.SelfSubjectAccessReview(ctx, token, ra)
	if kubeclient.IsStatus(err, http.StatusUnauthorized) {
		a.rejected.put(th, false)
	}
	if err != nil {
		return false, err
	}
	a.cache.put(key, allowed)
	return allowed, nil
}

func (a *Authorizer) username(ctx context.Context, token string) string {
	key := tokenHash(token) + "|user"
	if v, ok := a.cache.getString(key); ok {
		return v
	}
	if _, ok := a.unknownUsers.get(key); ok {
		return ""
	}
	// Detached from the request, so a client that went away doesn't record the user as
	// unknown, and short: it only names a log line.
	lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usernameLookupTimeout)
	defer cancel()
	u, ok, err := a.opts.Client.TokenReview(lctx, token)
	if err != nil || !ok || u == "" {
		a.unknownUsers.put(key, false)
		return ""
	}
	a.cache.putString(key, u)
	return u
}

func bearer(r *http.Request) string {
	h := r.Header.Get("Authorization")
	if len(h) > 7 && strings.EqualFold(h[:7], "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

func tokenHash(t string) string {
	s := sha256.Sum256([]byte(t))
	return hex.EncodeToString(s[:])
}

func writeError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": http.StatusText(code), "message": msg})
}

// cache holds access-review answers keyed by token hash and attributes.
type cache struct {
	mu   sync.Mutex
	ttl  time.Duration
	max  int
	data map[string]cacheEntry
}

type cacheEntry struct {
	allowed bool
	text    string
	expires time.Time
}

// rejectedTTL is how long a token the API server refused is answered 401 without asking again.
const rejectedTTL = 5 * time.Second

// unknownUserTTL is how long a username that couldn't be looked up stays unknown.
const unknownUserTTL = 30 * time.Second

// usernameLookupTimeout bounds one TokenReview for a log line.
const usernameLookupTimeout = 3 * time.Second

func newCache(ttl time.Duration, max int) *cache {
	return &cache{ttl: ttl, max: max, data: map[string]cacheEntry{}}
}

func (c *cache) get(k string) (bool, bool) {
	e, ok := c.lookup(k)
	return e.allowed, ok
}

func (c *cache) getString(k string) (string, bool) {
	e, ok := c.lookup(k)
	return e.text, ok
}

func (c *cache) lookup(k string) (cacheEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.data[k]
	if !ok || time.Now().After(e.expires) {
		return cacheEntry{}, false
	}
	return e, true
}

func (c *cache) put(k string, v bool)         { c.store(k, cacheEntry{allowed: v}) }
func (c *cache) putString(k string, v string) { c.store(k, cacheEntry{text: v}) }

func (c *cache) store(k string, e cacheEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now()
	if len(c.data) >= c.max {
		for key, old := range c.data {
			if now.After(old.expires) {
				delete(c.data, key)
			}
		}
		// Still full (a flood of fresh tokens or names): drop the entries closest to
		// expiry, a tenth of the cache, instead of wiping everyone's answers.
		if len(c.data) >= c.max {
			type kv struct {
				k string
				t time.Time
			}
			all := make([]kv, 0, len(c.data))
			for key, old := range c.data {
				all = append(all, kv{key, old.expires})
			}
			sort.Slice(all, func(i, j int) bool { return all[i].t.Before(all[j].t) })
			for _, e := range all[:len(all)/10+1] {
				delete(c.data, e.k)
			}
		}
	}
	e.expires = now.Add(c.ttl)
	c.data[k] = e
}
