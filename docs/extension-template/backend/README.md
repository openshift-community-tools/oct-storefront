# Backend starter

A minimal OCT extension backend on [`backend-security-kit`](../../../backend-security-kit/README.md) v0.3.0:

- every route is checked with the **caller's** permissions (a SelfSubjectAccessReview with the caller's token) before its handler runs; writes and `Sensitive` routes in every mode, reads as `AUTH_MODE` says;
- handlers call the API **as the caller** with `client.DoAsUser(..., auth.UserToken(r.Context()), ...)`, and answer 401 when there is no token;
- the cluster admin's override (`backends.<id>.authMode` in the cluster policy) is read at start and every minute;
- HTTPS only on :9443 with the OpenShift service-ca certificate, health on plain :8080;
- caller-supplied namespaces and names are validated.

To use it in your extension:

1. Copy this directory into your repository, delete the `replace` line in `go.mod`, and run `go mod tidy`.
2. Set `extension` in `main.go` to your catalog id, and replace the example routes (list the tool's Jobs, delete one) with yours: one `auth.Route` per handler, with the checks a user would need to do the same with `oc`. Mark routes that hand out credentials, and websocket or streaming routes, `Sensitive: true`.
   - The backend's own namespace comes from `POD_NAMESPACE` (the Deployment sets it from the Downward API), with the catalog id as the fallback; a check in it is `Namespace: auth.Fixed(namespace)`. For a namespace the caller names, use `auth.PathValue`, `auth.Query` or `auth.JSONField`, and `validate.Namespace` in the handler.
   - `client.DoAsUser(ctx, method, path, auth.UserToken(ctx), body, out)` marshals `body` (a struct or map) to JSON and decodes the answer into `out`. Query parameters go in `path`, URL-encoded: the example lists with `?labelSelector=` + `url.QueryEscape("app.kubernetes.io/managed-by=oct-example")`.
   - The plugin calls these routes with `consoleFetchJSON` ([`../src/utils/backend-api.ts`](../src/utils/backend-api.ts)), which sends the CSRF header that writes through the console proxy need.
3. Build it with this `Containerfile`, with `backend/` as the context (`podman build -t <registry>/oct-<name>-backend:<semver>-ocp4.22 -f backend/Containerfile backend/`; pinning the base images by digest is recommended for releases), and tag it `<semver>-ocp4.21` and `-ocp4.22`, like the plugin.
4. Deploy it with the example manifests in [`../deploy/`](../deploy/): the Deployment with `AUTH_MODE=enforce`, listed in `communitytools.io/preserve-env`; the Service with the serving-cert annotation; the ConsolePlugin proxy with `authorization: UserToken`; the console-only NetworkPolicy.
5. Declare it in your catalog entry: `spec.security.backend: { services: [...], auth: ssar, authModeDefault: enforce }`.

The ServiceAccount needs RBAC only for work the backend does as itself, after checking the caller. The guide: oct-storefront [`docs/extension-standard.md`](../../extension-standard.md#35-a-backend-with-backend-security-kit).
