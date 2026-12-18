# AGENTS.md — `oct-<name>` (OCT extension)

<!-- Template from oct-storefront docs/extension-template/. Replace oct-<name>, <Display Name>,
     <category>, <short-name> and the example values, delete what doesn't apply, and remove this comment. -->

This is **OpenShift Community Tools (OCT)**, a community project, not officially supported by Red Hat. Never describe it as official Red Hat software.

This repository is the **<Display Name>** console plugin, an OCT extension. It is not the storefront: the catalog and installer live in [oct-storefront](https://github.com/openshift-community-tools/oct-storefront).

**The guide for everything below is [Building an OCT extension](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md)** (oct-storefront `docs/extension-standard.md`). Read it before changing manifests, images, versions or the catalog entry. When this file and the guide disagree, the guide wins; fix this file. The exception: released identifiers on the do-not-break list below (routes, proxy aliases, ports, Service and ServiceAccount names) stay as they are, even where they differ from the guide's conventions.

## Identifiers

| | Value |
| --- | --- |
| Plugin ID, ConsolePlugin, namespace, `package.json` `consolePlugin.name`, catalog id | `oct-<name>` |
| Plugin image | `quay.io/openshift-community-tools/oct-<name>:<semver>-ocp<minor>` (while developing: a public repository of your own) |
| Backend image (if any) | `quay.io/openshift-community-tools/oct-<name>-backend:<semver>-ocp<minor>` |
| Route (`spec.href`) | `/community-tools/<category>/<short-name>` (`<category>` is `spec.category`; `<short-name>` is free, usually the id without `oct-`) |
| Backend proxy | `/api/proxy/plugin/oct-<name>/backend` |
| i18n namespace | `plugin__oct-<name>` |
| Shape | plugin-only / plugin plus a backend / plugin plus companions |
| Current version | `0.1.0` (`package.json`, both `version` and `consolePlugin.version`) |

## Rules

- **Routes only.** Register the tool's pages as `console.page/route` in `console-extensions.json`. Never register the Community Tools navigation section or hub routes. `spec.href` in the catalog entry must be one of the routes.
- **PatternFly 6**, no PatternFly CSS imports; every string through `t()`; the community disclaimer on every page.
- **Report an issue.** The catalog's `spec.git` is this repository's `https://github.com/<owner>/<repo>` URL, and Issues stay turned on: every tile's **Report an issue** opens a new issue here, filled in with the tool, its version, OpenShift and the storefront.
- **Plugin name and console version.** `package.json` `consolePlugin.name` is the catalog's `spec.consolePlugin` (the console refuses a mismatch); never rename it once released (clusters would get a second tool and keep the old plugin enabled). Keep `consolePlugin.dependencies` at `"@console/pluginAPI": "*"`: the console resolves it as the cluster version, 5.0.x on OpenShift 5.0, and refuses a range that excludes it. `validate-catalog.sh` checks both in the image.
- **Images:** a plugin-only tool's catalog row names its normal release image pinned, `registry/repo:tag@sha256:<digest>`, listing every OpenShift minor the build supports (no OCT-specific tags; the plugin's `@console/pluginAPI` range must accept each minor). Otherwise public, tagged `<semver>-ocp4.21`, `<semver>-ocp4.22` and `<semver>-ocp5.0` on one build (only the minors within `spec.minOpenShift`/`maxOpenShift` if the catalog entry narrows them), registry named, never `:latest`, never overwrite a published tag.
- **Manifests in `deploy/`** (tools with a backend or companions): only kinds the storefront applies (Namespace, ServiceAccount, Secret, ConfigMap, PersistentVolumeClaim, Service, Route, Deployment, ConsolePlugin, Role, RoleBinding, ClusterRole, ClusterRoleBinding, CustomResourceDefinition (in an API group of your own, never a reserved one such as `*.openshift.io` or `*.k8s.io`: guide 3.4), NetworkPolicy; from storefront 1.9.0 also MutatingWebhookConfiguration, ValidatingWebhookConfiguration, ValidatingAdmissionPolicy and ValidatingAdmissionPolicyBinding, only for the tool's own CRDs, with webhooks calling a Service of the bundle in its namespace: guide 3.4); fixed names; everything in the `oct-<name>` namespace, unless another namespace exists on every cluster that can use the tool (otherwise grant access there at runtime with the caller's token); no `storageClassName`; no Secret data; hardened containers; the plugin Deployment named `oct-<name>` with container `plugin`; images as `repo:tag` (the render script pins them).
- **Never change** a Deployment's `spec.selector` or a binding's `roleRef` once released (add a binding with a new name instead).
- **`communitytools.io/preserve-env`** on every Deployment that has admin-tunable env vars; `AUTH_MODE` is always listed.
- **Backend:** `backend-security-kit` v0.3.0; every route in the permission table with the checks a user would need with `oc`; `Sensitive: true` on routes that hand out credentials or stream; `Public: true` only where there is no user; GET handlers change nothing; API calls as the caller (`DoAsUser`); inputs validated with `validate`; `AUTH_MODE=enforce` in the Deployment; ConsolePlugin proxy `authorization: UserToken`; a NetworkPolicy that admits only the console (and kubelet probes on 8080). The backend's own namespace comes from `POD_NAMESPACE` (Downward API); checks in it use `auth.Fixed(namespace)`. Never log or store users' tokens.
- **The plugin calls the backend** through `/api/proxy/plugin/oct-<name>/backend/...` with the console SDK's `consoleFetchJSON` and its `.post`, `.put`, `.patch` and `.delete` (`src/utils/backend-api.ts`): they send the console's CSRF header, and the console proxy refuses a write without it, so never use a plain `fetch()` for a write.
- **`spec.security.privileged.runtimeCreates`** lists what the tool creates at runtime outside its own namespace, cluster-scoped objects and RBAC grants; objects in its own namespace need no entry.
- **No environment-specific values** (StorageClass, networks, hostnames, node names, cluster URLs) in code, manifests or docs. Omit the field, read the cluster, or use the user's choice.
- **Don't apply anything to a cluster, push images or push tags unless asked.** Add succeeding doesn't mean the plugin runs: check the pods.

## Build and verify

```bash
yarn install
yarn verify                                  # type check, translation keys, repository rules, build
CHECK_REPO_SECURITY=error yarn check-repo    # security patterns as errors
cd backend && go vet ./... && go test ./...  # if there is a backend
```

**Module CI** (tools with a `deploy/`): `.github/workflows/ci.yml` runs on pull requests, pushes to the default branch and `v*` tags, with the job `module-bundle: { uses: openshift-community-tools/oct-storefront/.github/workflows/module-bundle.yml@main, with: { tool: oct-<name> } }`. On pull requests it fails when `deploy/` exceeds `spec.security` (from oct-storefront `catalog/tools/oct-<name>.yaml`, else this repository's draft `catalog/tools/oct-<name>.yaml`) or breaks a module rule; on a `v*` tag it also checks the release bundle. Each failure says whether to change `deploy/` or the declaration (a catalog pull request, merged first). If some manifests are outside `deploy/`, or `deploy/` also has a manual-install copy of the split files, set the job's `sources` input: literal paths, in the order the bundle is rendered in. A high-severity finding the tool really needs: add its key (as the check prints it) to the job's `accept-findings` input in the same pull request, and remove it once the release's catalog pull request has added it to the baseline. That never covers exceeding `spec.security`: widen the declaration in a catalog pull request first. Locally, from a storefront checkout: `yarn check-module --tool oct-<name> --module <this repository>` (add `--tag v<x.y.z>` with the tag checked out).

## Releasing

Version `<x.y.z>`; `<storefront>` is a clone of your fork of oct-storefront (render and run its checks from the same checkout; you open the catalog pull request from that fork).

**Where it is released.** A tool with a backend or companions is released from `github.com/openshift-community-tools/oct-<name>` with images in `quay.io/openshift-community-tools`. Develop and test in your own repository with images in your own public registry (`--preview` renders, or `deploy/` installed by hand on a test cluster). When the tool is ready, open an issue on oct-storefront asking for hosting: a maintainer creates the repository in `openshift-community-tools` and gives you write access; push your history there (pushed commits keep their SHAs). A GitHub transfer also works if you want to keep issues and stars; a maintainer arranges the permission it needs. The maintainer also creates the Quay repositories. Render the real bundle and tag only once the repository is in the organization. Steps marked *(org)* need the organization's access (write access to the repository, or its Quay repositories); a maintainer does them otherwise.

**Plugin plus a backend or companions (module-owned bundle):**

1. *(org)* Bump `package.json` (both fields), the images in `deploy/*.yaml` (`quay.io/openshift-community-tools/...:<x.y.z>-ocp4.22`), README and this file. Merge.
2. *(org)* Build and push every image as `<x.y.z>-ocp4.22`, then copy it to `<x.y.z>-ocp4.21` and `<x.y.z>-ocp5.0` (same digest), public. The backend builds from `backend/`: `podman build -t quay.io/openshift-community-tools/oct-<name>-backend:<x.y.z>-ocp4.22 -f backend/Containerfile backend/`.
3. Render from a clean checkout of the default branch, listing `deploy/` in the same order every release:

   ```bash
   <storefront>/scripts/render-module-bundle.sh --tool oct-<name> --version <x.y.z> \
     deploy/namespace.yaml deploy/rbac.yaml deploy/service.yaml deploy/deployment.yaml \
     deploy/consoleplugin.yaml deploy/networkpolicy.yaml
   ```

4. *(org)* Commit `deploy/bundle.yaml` alone and merge (after a squash merge, the release commit is the squash commit). Never edit the bundle by hand.
5. Render again with that commit checked out: it prints a catalog row per OpenShift minor (`deployURL` at the commit, `deploySHA256`, `minStorefront`: `"1.7.0"`, or `"1.9.0"` with admission objects). A tool whose catalog entry sets `spec.minOpenShift`/`maxOpenShift` renders with `--minors` for those minors.
6. *(org)* Tag `v<x.y.z>` (annotated) on that commit and push the tag. Never move it; never create a branch with that name. (Steps 5 and 6 work in either order.) Module CI on the tag must pass; its job summary shows the bundle's sha256 and the rows.
7. In your oct-storefront fork's clone, on a branch: paste the rows at the top of `spec.versions` in `catalog/tools/oct-<name>.yaml` (keep the older rows; update `spec.security` if the bundle needs it, as a superset that fits older versions). A new tool also adds its tile icon, `src/assets/tiles/oct-<name>.svg`, registered in `src/utils/tile-icons.ts`. Then:

   ```bash
   python3 scripts/gen-catalog.py                                    # 1. regenerate catalog/community.yaml
   yarn security-check --strict --local-bundles                      # 2. security checks, reading the bundle from .cache/oct-bundles/
   yarn security-check --local-bundles --mark-reviewed oct-<name>    #    only if 2 reports declaration drift (always for a new tool),
                                                                     #    after checking spec.security against the bundle; then run 2 again
   scripts/validate-catalog.sh                                       # 3. catalog checks
   yarn verify                                                       # 4. type check, tests, build
   ```

   Open the pull request with the tool's file and the regenerated `catalog/community.yaml` (plus `catalog/declaration-review.json` if it changed). Push the tag first: CI reads the bundle from `deployURL`.
8. *(org)* Merge once CI passes and a maintainer has reviewed it. Then a maintainer seeds the public API; clusters see the release within an hour.

**Plugin-only:** steps 1, 2 and 6 (without `deploy/`), then one row with only `version`, `channel`, `openshift` (every minor the build supports), `image` (your release image pinned by digest) and `gitRef` in step 7. A plugin-only tool hosted outside the organization does steps 1, 2 and 6 in its own repository and registry: no *(org)* access needed except for the catalog merge; its catalog entry may credit its author with `spec.upstream` (guide, section 2). The storefront generates its manifests, with a readiness probe on `/plugin-manifest.json` over HTTPS on 9443: serve it there, or the plugin never becomes Ready. If the storefront has a `catalog/deploy/oct-<name>.yaml` for this tool, bump its plugin image to the new `-ocp4.22` tag in the same pull request; any other change to that file needs a storefront release (or move the tool to a module-owned bundle).

A published release never changes: fix a mistake with a new version.

## Catalog entry

oct-storefront `catalog/tools/oct-<name>.yaml` (`metadata.name: oct-<name>`, `consolePlugin: oct-<name>`, `href: /community-tools/<category>/<short-name>`, `icon: tiles/oct-<name>.svg`). Example: oct-storefront `docs/extension-template/catalog/tools/oct-example.yaml`.

## Companion images

<!-- Every image in deploy/ besides the plugin. Delete this section for a plugin-only tool. -->

| Image | Current version |
| --- | --- |
| `quay.io/openshift-community-tools/oct-<name>-backend` | `0.1.0` |

## Do-not-break list

Changing these breaks installed clusters:

- Plugin ID `oct-<name>` and namespace `oct-<name>`
- Route `/community-tools/<category>/<short-name>`
- Proxy alias `backend`
- Deployment selectors and binding `roleRef`s in `deploy/`
