# backend-security-kit

The shared security library for OpenShift Community Tools extension backends. Its only dependency is `gopkg.in/yaml.v3`, so it reads the cluster policy exactly as the storefront does.

**The problem it solves:** the console sends requests from your plugin straight to your backend through the ConsolePlugin proxy. Your backend then acts with **its own** ServiceAccount, which usually has far more access than the person clicking. Without a check, anyone who can open the console (or reach the Service) can use your backend's permissions. The kit makes the backend check **the caller's** permissions on every request.

## What's in it

| Package | What it does |
|---|---|
| `auth` | Per-route permission table. Each request is checked with a SelfSubjectAccessReview made **with the caller's own token**, so the API server decides. Writes are always enforced; modes `enforce` / `audit` / `off` decide what happens to reads. A 30-second answer cache, and a runtime override from the cluster policy. |
| `kubeclient` | In-cluster API client that **always** verifies the cluster CA (no skip-verify option), re-reads the rotating ServiceAccount token, and can make calls as the caller. |
| `server` | HTTPS-only server: refuses to start without a certificate, sets timeouts and body limits, removes CORS headers, and serves `/healthz` and `/readyz` on a separate plain port. |
| `validate` | Checks for caller-supplied values: Kubernetes names, protected namespaces (`kube-*`, `openshift*`, `default`, `oct-storefront`, `open-cluster-management*`, `multicluster-engine`, `hypershift`, `local-cluster`), paths that can't escape a directory, command arguments, and running programs without a shell (`sh -c` and other shells, also through `env`, `sudo -s`/`-i` or other wrappers; `env` with options is refused, set `exec.Cmd.Env` instead). |
| `manifests/` | YAML snippets: ConsolePlugin proxy with `authorization: UserToken`, a console-only NetworkPolicy, and a hardened backend Deployment/Service. |

## Adopting it

1. **Forward the user's identity.** Add `authorization: UserToken` to your ConsolePlugin proxy (see `manifests/consoleplugin-proxy.yaml`). Your backend then receives every caller's OpenShift token. The middleware removes the `Authorization` header before your handler runs, so it can't be logged or copied onto another request by accident. To call the Kubernetes API as the caller (as the template does), read it explicitly with `auth.UserToken(r.Context())`. Never log or store the token, and never send it anywhere except the cluster's Kubernetes API.
2. **Write the permission table**, one entry per route, using the same pattern strings as your `ServeMux`:

   ```go
   authz, err := auth.New(auth.Options{
       Extension: "oct-baremetal",
       Mode:      auth.ModeFromEnv(),
       Client:    client,
       Policy:    policy,
   }, []auth.Route{
       {Pattern: "GET /api/v1/hosts/{ns}", Checks: []auth.Check{
           {Verb: "list", Group: "metal3.io", Resource: "baremetalhosts", Namespace: auth.PathValue("ns")},
       }},
       {Pattern: "POST /api/v1/hosts/{ns}/{name}", Checks: []auth.Check{
           {Verb: "create", Group: "metal3.io", Resource: "baremetalhosts", Namespace: auth.PathValue("ns")},
           {Verb: "create", Resource: "secrets", Namespace: auth.PathValue("ns")},
       }},
       {Pattern: "GET /api/v1/hosts/{ns}/{name}/bmc-credentials", Sensitive: true, Checks: []auth.Check{
           {Verb: "get", Resource: "secrets", Namespace: auth.PathValue("ns")},
       }},
       {Pattern: "GET /api/v1/images/{file}", Public: true}, // Ironic fetches this without a user
   })
   ```

   Rule of thumb: require what the user would need to do the same thing with `oc`. All checks on a route must pass. A route with no checks must be marked `Public` explicitly; `New` fails otherwise. Every pattern names its method (`GET /x`, `POST /x`): `New` refuses one without, because a single check list would then let writes through on a read check. A `Public` route is `GET` (which includes `HEAD`) or `HEAD`, unless you set `PublicWrites: true`. Mark `Sensitive: true` every route that hands out secrets or credentials (kubeconfigs, passwords, credential downloads) and every websocket, exec or other streaming endpoint (they start with a GET): they are then enforced in every mode, like writes. A route can't be both `Public` and `Sensitive`. **GET and HEAD handlers must not change anything**: in `audit`, reads that fail their check are served.
3. **Serve the table:** give every `auth.Route` its `Handler` and serve `authz.Handler()` with `server.Run`, so one pattern decides both the check and what runs. (`authz.Middleware(mux)` also works, but then the table and your mux must stay identical by hand, and `Sensitive` is only reliable with `Handler()`: a request your mux routes under a pattern that isn't exactly the table's isn't protected as Sensitive.) A public route ending in `/` matches everything below it, so `New` refuses it unless you set `Subtree: true`. Each check's `Namespace` and `Name` come from an extractor: `auth.PathValue(name)` reads a `{wildcard}` of the pattern, and `auth.Fixed(value)` is a value the backend chooses, such as its own namespace for a route that always works there (`Namespace: auth.Fixed(namespace)`); a nil `Namespace` is a cluster-wide check. `auth.Query(name)` fails closed (400) if the parameter is repeated or the request has a form body; read it in the handler the same way, `r.URL.Query().Get(name)`, never `r.FormValue`. `auth.JSONField(name, def)` fails closed (400) if the body isn't a JSON object, or has a key that differs from `name` only in case (`Namespace`, `NAMESPACE`): `encoding/json` would let the handler's struct take that key instead of the one checked. Namespaces that extractors return must be DNS-1123 labels, and names one safe path segment (not empty, not `.` or `..`, no `/`, `\`, `%`, `?`, `#` or control characters; `system:auth-delegator` is fine), or the request is refused (400).
4. **Poll the policy** for the admin override: `policy := auth.NewPolicySource(client, 0, nil)`, then `go policy.Run(ctx)`, and pass `Policy: policy` to `auth.New`. `NewPolicySource` reads the policy once before it returns (retrying for up to 5 seconds when the API server can't be reached or answers 5xx or 429; a 403 isn't retried), so the first requests already get the admin's override. `NewPolicySourceContext(ctx, ...)` lets a SIGTERM cancel that first read. `Run` polls every interval, starting one interval after it starts.
5. **Validate inputs** you use in names, paths or commands with `validate`.
6. **Apply the manifests:** the serving-cert annotation, the hardened Deployment settings, and the console-only NetworkPolicy.
7. **Declare it** in your catalog entry: `spec.security.backend: { services: [...], auth: ssar, authModeDefault: enforce }`.

Handlers call the API **as the caller** with `client.DoAsUser(ctx, method, path, auth.UserToken(r.Context()), body, out)`. It returns `kubeclient.ErrNoUserToken` when there is no token (possible only on a public route, or for a read in `off` mode) and never falls back to the ServiceAccount; answer 401 then. Use `client.DoAsServiceAccount` only after the caller was checked, for things the caller can't do directly, and record who asked, for example with the annotation `communitytools.io/requested-by`.

## Modes

**Writes are always checked. The mode decides only what happens to reads** (kit v0.3.0 and later; before, `audit` served every request).

| | `enforce` (default) | `audit` | `off` |
|---|---|---|---|
| **Writes** (every method except GET and HEAD: POST, PUT, PATCH, DELETE) and **`Sensitive` routes** | enforced | enforced | enforced |
| **Reads** (GET, HEAD) | enforced | a failed check is logged ("would be denied") and the request is served | not checked (local development only; warns at start) |
| **No token, or a token the API server rejects** | 401 | 401 | 401, except for reads |
| **`Public` routes** | not checked | not checked | not checked |

*Enforced* means: missing or rejected token 401; permission denied 403, with the missing permission in the message; unmapped route 403; ambiguous or invalid namespace or name 400; API server unreachable 503 (fails closed). The start log says which mode applies to reads and that writes are always checked.

In `audit`, a read that no access review answered (its namespace or name was missing, ambiguous or invalid, or the review failed) is served only after one cluster-wide review with the route's first check accepts the token; a rejected token gets 401. When the API server can't be reached, the read is served anyway: reads fail open in `audit`.

Why writes ignore the mode: a backend acts with its own ServiceAccount, so in audit any signed-in console user could otherwise make it change the cluster. Why `off` doesn't open writes either: `off` can only come from `AUTH_MODE` in the Deployment (the cluster policy can't select it), and a value shipped in a manifest must never quietly let anyone write. To try write routes during local development, send a real token (`oc whoami -t`).

**Which mode to ship:**

- **New backends** ship `AUTH_MODE=enforce`, set explicitly in the Deployment (see `manifests/backend-deployment-snippet.yaml`). When the variable is unset or invalid, the kit uses `audit` for reads (and logs an invalid value), so a manifest that forgets it never turns a tool's pages into 403s.
- **Existing backends** adopting the kit ship `AUTH_MODE=audit` and **stay in audit until a cluster admin turns on enforce** for them in the cluster policy (below). Read the logs for "would be denied" and fix the table or the RBAC, so that switching to enforce is safe. Don't change an existing backend's shipped default to enforce yourself. Their writes are checked from the start, so make sure the write routes' checks are right before release: an admin passes every check, a user who could do the same with `oc` must too.

## Admin override at runtime

A cluster admin sets each extension's mode in the cluster policy (`community-tools-policy` ConfigMap in `oct-storefront`), without redeploying. This is how an existing extension that ships in audit is switched to enforce, and how an enforced one can be dropped to audit if it blocks something it shouldn't:

```yaml
backends:
  oct-baremetal:
    authMode: enforce   # or audit
```

Like `AUTH_MODE`, the override sets the mode for reads; writes and `Sensitive` routes stay enforced either way. Backends read the policy when they start, before serving, and pick up changes within about a minute; removing the entry restores the Deployment's mode. Only `audit` and `enforce` are accepted, so an override can't select `off`. But **audit serves reads that fail their check** (it only logs), so who may edit that ConfigMap matters: by default only cluster admins. Invalid entries are logged as warnings and ignored; an entry whose `authMode` is invalid (a typo such as `enforced`) keeps its last good value. When the policy can't be read, or isn't valid YAML, backends keep the last good overrides and log an error; a deleted policy ConfigMap means no overrides. Everyone may read the policy ConfigMap, so the backend's ServiceAccount needs no extra RBAC for this.

## What this does not do

- It doesn't replace your ServiceAccount's RBAC. Keep that as small as you can; the kit limits who can **use** it.
- It doesn't protect public routes. Serve as little as possible on them.
- Optional `IdentifyUsers` adds usernames to deny and audit log lines (and `auth.Username(ctx)`), looked up with a TokenReview only when needed (detached from the request, at most 3 seconds); a failed lookup counts as unknown for 30 seconds. The ServiceAccount needs a ClusterRole rule `apiGroups: [authentication.k8s.io], resources: [tokenreviews], verbs: [create]`; don't bind `system:auth-delegator` for this.

## Developing

```bash
go vet ./... && go test -race ./...
go test -run=XXX -fuzz=FuzzParseBackendOverrides -fuzztime=30s ./auth
```

Tests run against a fake API server (`internal/fakeapi`); no cluster is needed.

## Versioning

Module `github.com/openshift-community-tools/oct-storefront/backend-security-kit`, tagged `backend-security-kit/vX.Y.Z` in the oct-storefront repository. Extensions pin a version in their `go.mod`.
