# OCT extension template

Files to start an OpenShift Community Tools (OCT) extension, a community project not officially supported by Red Hat. **The guide is [Building an OCT extension](../extension-standard.md)**; this directory holds the files it refers to.

The plugin itself (webpack, PatternFly 6, i18n, `Containerfile`, `nginx.conf`, `scripts/check-repo.sh`) comes from [`oct-hello-world`](https://github.com/openshift-community-tools/oct-hello-world): copy it into a new repository named `oct-<name>`, then add what you need from here.

| Path | What it is | Where it goes |
| --- | --- | --- |
| [`AGENTS.md`](AGENTS.md) | Instructions for coding agents: identifiers, rules, build, release. Fill in the placeholders. | Your repository |
| [`.cursor/rules/`](.cursor/rules/) | The same rules for Cursor (`alwaysApply`). Copy unchanged. | Your repository |
| [`deploy/`](deploy/) | Example manifests for a plugin with a backend, split the way `render-module-bundle.sh` joins them. They derive as level `namespaced` with no findings. Rename `oct-example` throughout. | Your repository (tools with a backend or companions) |
| [`backend/`](backend/) | A Go backend on `backend-security-kit` v0.3.0: permission table, calls as the caller, HTTPS with the service-ca certificate. | Your repository (tools with a backend) |
| [`src/utils/backend-api.ts`](src/utils/backend-api.ts) | How the plugin calls the backend through the console proxy (`consoleFetchJSON`, which sends the CSRF header writes need). | Your repository's `src/utils/` (tools with a backend) |
| [`catalog/tools/oct-example.yaml`](catalog/tools/oct-example.yaml) | An example catalog entry with `spec.security` and module-owned rows. | **oct-storefront**, as `catalog/tools/oct-<name>.yaml`, in your catalog pull request; with a `deploy/`, also your repository's `catalog/tools/oct-<name>.yaml` until then (module CI checks `deploy/` against it) |

The rest of the repository comes from `oct-hello-world`: keep its `SECURITY.md`, `LICENSE`, `.dockerignore` and `.github/` (CI and the pull request template; with a `backend/`, add the Go job from the guide's section 3.1, and with a `deploy/`, the module CI job from the same section), and adapt its `CONTRIBUTING.md` to your tool.

Replace this README with your tool's own: don't copy it. It should say what the tool does, what it needs on the cluster (operators, namespaces), that it installs from **Community Tools** in the console, how to remove it completely (Remove only disables the plugin: delete the `oct-<name>` namespace and the cluster-scoped objects labelled `communitytools.io/extension=oct-<name>`), where to report vulnerabilities (copy oct-storefront's `SECURITY.md`), and the disclaimer: "Community project. Not officially supported by Red Hat."

The backend starter's own [README](backend/README.md) says how to adapt it; the kit is documented in [`backend-security-kit`](../../backend-security-kit/README.md).
