// Backend starter for an OCT extension, on backend-security-kit v0.3.0. Every route is
// checked with the caller's own permissions before its handler runs, and the handlers
// call the Kubernetes API as the caller. See the kit README and the "A backend" section
// of docs/extension-standard.md in oct-storefront.
//
// The example lists the tool's Jobs in its own namespace and deletes one. Replace both
// routes with yours: one auth.Route per handler, with the checks a user would need to do
// the same thing with `oc`.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"

	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/auth"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/kubeclient"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/server"
	"github.com/openshift-community-tools/oct-storefront/backend-security-kit/validate"
)

// The catalog id (metadata.name). The cluster policy's backends.<id>.authMode override uses it.
const extension = "oct-example"

// The label the tool puts on the objects it creates, to list only its own.
const managedBy = "app.kubernetes.io/managed-by=" + extension

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// The tool's own namespace, which the bundle creates and names after the plugin. The
	// Deployment passes it in POD_NAMESPACE (Downward API, metadata.namespace); the catalog
	// id is the fallback.
	namespace := os.Getenv("POD_NAMESPACE")
	if namespace == "" {
		namespace = extension
	}

	client, err := kubeclient.InCluster()
	if err != nil {
		log.Error("startup", "error", err)
		os.Exit(1)
	}
	// The cluster admin's per-extension override of AUTH_MODE (backends.<id>.authMode in
	// the community-tools-policy ConfigMap). Read once before serving, then every minute.
	policy := auth.NewPolicySourceContext(ctx, client, 0, log)
	go policy.Run(ctx)

	jobs := "/apis/batch/v1/namespaces/" + namespace + "/jobs"

	// GET: a read. In enforce mode a caller without "list jobs" in the namespace gets 403;
	// in audit mode the request is served and logged as "would be denied". The label
	// selector, URL-encoded, keeps the list to the tool's own Jobs.
	listJobs := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var out json.RawMessage
		path := jobs + "?labelSelector=" + url.QueryEscape(managedBy)
		if err := client.DoAsUser(r.Context(), http.MethodGet, path, auth.UserToken(r.Context()), nil, &out); err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(out)
	})

	// DELETE: a write. Writes are enforced in every mode, so this always needs "delete jobs".
	// A write with a body (POST, PUT, PATCH) passes a struct or map as DoAsUser's body,
	// which marshals it to JSON, and decodes the answer into out, for example:
	//   client.DoAsUser(ctx, http.MethodPost, jobs, auth.UserToken(ctx), job, &created)
	// Validate everything taken from the request (validate.Namespace for a namespace the
	// caller chooses; it also refuses platform namespaces).
	deleteJob := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("name")
		if err := validate.DNS1123Subdomain(name); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		path := jobs + "/" + url.PathEscape(name) + "?propagationPolicy=Background"
		if err := client.DoAsUser(r.Context(), http.MethodDelete, path, auth.UserToken(r.Context()), nil, nil); err != nil {
			apiError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})

	// The permission table: one entry per route. Each pattern names its method, and the
	// same pattern decides both the check and the handler, so the table can't drift from
	// the routes. A route that hands out secrets or credentials, or streams (websocket,
	// exec, logs), also sets Sensitive: true, which enforces it in every mode like a write.
	// A route that must work without a user sets Public: true and has no checks.
	// auth.Fixed(namespace) checks a namespace the backend chooses (here its own);
	// auth.PathValue, auth.Query and auth.JSONField read one from the request.
	authz, err := auth.New(auth.Options{
		Extension: extension,
		Mode:      auth.ModeFromEnv(), // AUTH_MODE, for reads only; the Deployment sets enforce (unset means audit)
		Client:    client,
		Policy:    policy,
		Logger:    log,
	}, []auth.Route{
		{Pattern: "GET /api/v1/jobs", Handler: listJobs, Checks: []auth.Check{
			{Verb: "list", Group: "batch", Resource: "jobs", Namespace: auth.Fixed(namespace)},
		}},
		{Pattern: "DELETE /api/v1/jobs/{name}", Handler: deleteJob, Checks: []auth.Check{
			{Verb: "delete", Group: "batch", Resource: "jobs", Namespace: auth.Fixed(namespace), Name: auth.PathValue("name")},
		}},
	})
	if err != nil {
		log.Error("permission table", "error", err)
		os.Exit(1)
	}

	// HTTPS on :9443 with the service-ca certificate (the Service's serving-cert
	// annotation), and /healthz and /readyz on plain :8080 for the kubelet.
	if err := server.Run(ctx, server.Config{
		CertFile: "/var/serving-cert/tls.crt",
		KeyFile:  "/var/serving-cert/tls.key",
		Handler:  authz.Handler(),
		Logger:   log,
	}); err != nil {
		log.Error("server", "error", err)
		os.Exit(1)
	}
}

// apiError passes on the API server's refusal (403, 404, 409...) and hides other errors.
// ErrNoUserToken means the request had no user token: answer 401, never retry as the
// ServiceAccount.
func apiError(w http.ResponseWriter, err error) {
	var st *kubeclient.StatusError
	switch {
	case errors.Is(err, kubeclient.ErrNoUserToken):
		http.Error(w, "no user token", http.StatusUnauthorized)
	case errors.As(err, &st):
		http.Error(w, st.Message, st.Code)
	default:
		http.Error(w, "the Kubernetes API could not be reached", http.StatusBadGateway)
	}
}
