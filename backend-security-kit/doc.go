// Package backendsecuritykit is the shared security library for OpenShift Community
// Tools extension backends. Its only dependency is gopkg.in/yaml.v3 (policy parsing).
//
//   - auth: who is calling, and may they do this? Per-route permission table checked
//     with a SelfSubjectAccessReview made with the caller's own token. Writes are always
//     enforced; off/audit/enforce modes decide what happens to reads, with a runtime
//     override from the cluster policy.
//   - kubeclient: an in-cluster API client that always verifies the cluster CA.
//   - server: TLS-only HTTPS server with timeouts, body limits, no CORS, and a separate
//     plain health port.
//   - validate: names, namespaces, paths and commands from callers.
//
// Rules for a backend's routes: every pattern names its method; GET and HEAD handlers
// must not change anything; routes that return secrets or credentials, and websocket,
// exec and other streaming endpoints, are marked Sensitive; serve the table with
// Authorizer.Handler() (Sensitive is only reliable that way).
//
// See README.md for how to adopt it.
package backendsecuritykit
