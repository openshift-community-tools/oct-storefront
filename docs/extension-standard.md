# Extension standard (OpenShift Community Tools)

OCT extensions use **`oct-<name>`** for directories, plugin IDs, images, and catalog `metadata.name` / `spec.consolePlugin`. This is a community project, not Red Hat supported.

Versioning has **two axes in the catalog**: extension **semver** and **OpenShift minor**. Do not collapse the catalog into a single `:4.22` tag. **Image tags MUST encode both axes**: `<semver>-ocp<major.minor>` (e.g. `1.1.0-ocp4.22`). Catalog `versions[].image` must be that **exact combined tag**, public, and present on the registry.

## Add must go Ready (required)

Storefront **Add** applies YAML, then appends `consoles.operator.openshift.io/cluster` `spec.plugins`. It does **not** wait for the ConsolePlugin to become Ready.

If the nginx plugin image cannot be pulled, Add still reports success, tile **Open** is enabled, and Console **404s** (href registered, no plugin bundle — typically **ImagePullBackOff** / `manifest unknown`).

Before a tile ships, satisfy **all** of:

1. **Image tag exists and is public.** Every `spec.versions[].image` and every sidecar/discovery image the bundle pulls must pull **anonymously**. Community Add and community `oc apply` have **no pull secret**. A missing tag (`manifest unknown`) is a ship-blocker.
2. **Publish the combined tag the catalog lists.** Tag format is `<semver>-ocp<major.minor>` (not `ocp4.22-1.0.1`, not bare `:1.1.0`, not bare `:4.22`). **Always publish both** `-ocp4.21` and `-ocp4.22`. Never list a catalog row for (version, OpenShift minor) unless that exact tag exists and is public. That is what caused Add-success / Open-404 (`:1.1.0` cataloged, only `:4.22` published). Bare `:4.22` / `:1.1.0` may remain as extra aliases.
3. **Install bundle is complete.** Add resolves YAML in this order: `deployYAML` → `deployURL` (a row's own wins over the bundle; from storefront 1.8.0 a row with `deploySHA256` installs exactly that file, checked against the sha) → storefront `catalog/deploy/oct-<name>.yaml` (also register the import in `BUNDLED_DEPLOY` in `src/utils/catalog-actions.ts`) → generated Namespace + plugin Deployment + Service + ConsolePlugin. Generated YAML does **not** include extra PVCs, RBAC, or sidecars. Put every required volume, PVC, Service, ServiceAccount, and RBAC in the bundled YAML. **Required PVCs must be in the bundle** so Add creates them **before** Deployments (pods that mount a missing PVC stay Pending). Not every extension needs a PVC; every volume a Deployment mounts must be in the bundle Add applies. `oct-baremetal` precreates `image-cache` (100Gi).
4. **StorageClass:** Omit `spec.storageClassName` on PVCs to use the **cluster default**. Add shows a StorageClass dropdown when the bundle contains a PVC (default = cluster default). Authors can also set PVC annotation `communitytools.io/storage-class` or CommunityTool `spec.storageClassName` as the Add default. `storageClassName` is immutable after the PVC is Bound. Never hardcode a lab StorageClass, network, hostname, or other cluster-specific value in YAML or code. Read it from the cluster, omit for default, or use the value chosen at Add.
5. **Bare Metal Hosts Add:** Check `provisioning.metal3.io/provisioning-configuration` `spec.watchAllNamespaces`. If missing/false, Add shows a warning and a recommended switch (default on) that patches `true` with the **user’s console credentials**. Unchecking still installs the plugin but warns. If the patch is forbidden, show the error and `oc patch provisioning.metal3.io provisioning-configuration --type=merge -p '{"spec":{"watchAllNamespaces":true}}'`. Do **not** grant cluster-admin to a plugin ServiceAccount for this. Inventory shows the same warning as a safety net when hosts exist outside `openshift-machine-api`.
6. **Kinds Add can create:** Namespace, Deployment, Service, ServiceAccount, Secret, ConfigMap, PersistentVolumeClaim, Role, RoleBinding, ClusterRole, ClusterRoleBinding, ConsolePlugin, Route. Other kinds fail Add. Add sorts PVCs before Deployments.
7. **`spec.href` matches plugin routes.** Tile **Open** uses `spec.href`. It must be a path registered in the extension `console-extensions.json`. Current: `oct-baremetal` → `/baremetal/nodes`; `oct-network-bond` → `/community-tools/network/bond`; `oct-banner` → `/community-tools/management/banner`; `oct-windows-builder` → `/community-tools/compute/windows-builder` unless those routes changed.
8. **Add success is not done.** Confirm the plugin Deployment is Running (and any sidecars) before calling the extension shippable. For Bare Metal Hosts, also confirm `discovery-service` is Running and PVC `image-cache` is Bound.

## Cluster-portable code (required)

OCT must run on any OpenShift cluster. **Never hardcode** environment-specific values: StorageClass names, VLAN/CIDR/bond names, lab domains, node names, cluster API/console URLs. Omit the field for the cluster default, read the live object, or use the value chosen at Add. Optional env/annotation overrides must default to empty — never a lab name. Cursor rule: `.cursor/rules/oct-no-env-hardcoding.mdc`.

## Public images (required)

Every `spec.versions[].image` — and any related discovery or sidecar image the extension pulls — must be **public** (for example a public Quay repository) **and the listed combined tag must exist**. Private or missing tags break `oc apply` and tile **Add** on other clusters. Do not publish a catalog tile that points at a private repo or an unpublished tag.

**Always publish both OpenShift minors.** Every published image (plugin, sidecars, storefront, catalog-service when rebuilt) gets **both** tags: `<semver>-ocp4.21` and `<semver>-ocp4.22`. Same bits → two tags on one digest. Never catalog a (version, minor) unless that exact public tag exists. Catalog `versions[]` lists both minors when the tags exist. Prefer one `versions[]` row per (semver, OCP minor) so `image` is the exact combined tag.

## Git / images

| Axis | Git | Image |
| --- | --- | --- |
| Extension release | tag `v1.2.0` (may sit on `ocp-4.22`) | `:1.2.0-ocp4.22` (required in catalog) |
| OpenShift minor (PF/API) | branch `ocp-4.22` / `ocp-4.21`; `main` = newest (4.22) | suffix `-ocp4.22` / `-ocp4.21` on the same semver |
| PatternFly | PF 6 on 4.22; do not mix PF majors on one branch | |
| Aliases | | optional extra `:1.2.0` and `:4.22` if already published |

## CommunityTool template

```yaml
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-example-tool
spec:
  displayName: Example Tool
  description: One or two sentences. Do not claim Red Hat support.
  category: network   # compute | storage | network | management
  source: community
  git: https://github.com/example/oct-example-tool
  consolePlugin: oct-example-tool
  href: /example-tool
  icon: tiles/oct-example-tool.svg  # bundled storefront SVG; not a URL
  defaultChannel: stable
  channels:
    stable: {}
    candidate: {}
  versions:
    - version: "1.0.0"
      channel: stable
      openshift: ["4.21"]
      image: quay.io/example/oct-example-tool:1.0.0-ocp4.21
      gitRef: v1.0.0
    - version: "1.0.0"
      channel: stable
      openshift: ["4.22"]
      image: quay.io/example/oct-example-tool:1.0.0-ocp4.22
      gitRef: v1.0.0
    - version: "1.1.0"
      channel: stable
      openshift: ["4.22"]
      image: quay.io/example/oct-example-tool:1.1.0-ocp4.22
      gitRef: v1.1.0
  minOpenShift: "4.21"
```

Optional `spec.pinVersion: "1.0.0"` (alias: spec `version:`) keeps Add on that semver (the row whose `openshift` includes the cluster).

## Add / upgrade (storefront)

| Action | Rule |
| --- | --- |
| Add | One-click: newest stable semver compatible with cluster OCP. **Choose version** when multiple compatible semvers exist. |
| Pin | `pinVersion` is the Add default; the user can still pick another compatible semver |
| Enable | Re-enable plugin; keep existing image |
| Update | Explicit click to newest compatible; tile shows “Update available” |
| Change version | Explicit picker (including older compatible semvers); same ConsolePlugin |
| Remove | Disable this plugin only |
| Same ID | Cannot run two semvers at once |

Never auto-update. Never auto-migrate running clusters.

## Storefront install vs catalog YAML

`oc apply` of storefront `deploy/install.yaml` creates ConfigMap `community-tools-cache` empty; the storefront seeds the **tiles** (names, versions, Banner, `spec.icon` keys) from the catalog bundled in its image on the first hub load and refreshes them from the public catalog. **Choose version** and **tile icons** live in the storefront **webpack plugin image**. They appear only when the Deployment **image tag** changes.

Keep `imagePullPolicy` IfNotPresent. Do not make Always the product default. **Any storefront UI change** (picker, icons, copy) bumps storefront semver and `install.yaml` to a **new combined tag** (e.g. `1.2.0-ocp4.22`), and publish the matching `-ocp4.21` tag too. Never ship plugin JS by retagging the only install tag. A catalog-only commit reaches clusters through the public catalog once seeded, not through apply, and never changes storefront chrome.

## Fields

| Field | Required | Notes |
| --- | --- | --- |
| `metadata.name` | yes | `oct-<name>` stats key |
| `spec.consolePlugin` | yes | ConsolePlugin CR name (`oct-<name>`) |
| `spec.href` | yes (for Open) | Must match a `console-extensions.json` route |
| `spec.icon` | no | Tile mark. Bundled key `tiles/oct-<name>.svg` (file in storefront `src/assets/tiles/`, registered in `src/utils/tile-icons.ts`). Not a GitHub-raw or lab URL. Data URL allowed for external YAML. Plugin id is a fallback. |
| `spec.versions` | **yes** (or `validatedOn`) | Each row: `version` (semver), `channel`, `openshift`, `image` (`<semver>-ocp<minor>`, **public**, **tag exists**) |
| `spec.defaultChannel` | no | Default `stable` |
| `spec.pinVersion` | no | Pin Add to this semver |
| `spec.storageClassName` | no | Add UI default StorageClass for PVCs in the bundle. Empty/omitted = cluster default. Same effect as PVC annotation `communitytools.io/storage-class`. |
| `spec.category` | yes | compute, storage, network, management |
| `spec.source` | yes | `community` in catalog; storefront forces `external` on paste |
| `spec.image` | fallback | Used only if `versions[]` has no image; must still be a combined tag |

## Deploy bundle consistency (required)

Every `image:` reference in `catalog/deploy/oct-<name>.yaml` must use the `<semver>-ocp<minor>` format and **that exact tag must exist on the registry**.

Extensions with sidecars (discovery-service, benchmark-runner, windows-builder) have **independent version numbers** from the plugin. Both must be updated together in the deploy bundle:

- When a sidecar image is rebuilt, update its `image:` line in the deploy YAML.
- When the plugin image is bumped, update the plugin `image:` line.
- Rebuild the **storefront** image after any deploy YAML change — the YAMLs are webpack-bundled.

Run `scripts/validate-catalog.sh` before committing. It cross-checks every catalog and deploy-bundle image tag against the registry, verifies both OCP minor rows exist, and confirms every deploy YAML is in `BUNDLED_DEPLOY`.

### Companion images

Extensions that have sidecar Deployments must list them in their `AGENTS.md` under a "Companion images" section so agents know about them when bumping versions:

| Extension | Sidecar image | Current version |
| --- | --- | --- |
| `oct-baremetal` | `oct-baremetal-discovery` | 1.1.0 |
| `oct-storage-bench` | `oct-storage-bench-runner` | 0.1.2 |
| `oct-windows-builder` | `oct-windows-builder-builder` | 1.0.19 |
| `oct-must-gather` | `oct-must-gather-runner` | 0.1.1 |

## Cache behavior

`ensureCacheSeeded()` (in `src/utils/catalog-actions.ts`) seeds the `community-tools-cache` ConfigMap from the bundled `catalog/community.yaml` when it has no `community.yaml` key, and re-seeds it (keeping `installed.json`) when the running storefront is **newer** than the cache's `bundled-version`. A browser tab still running an older storefront never re-seeds.

`refreshPublicCatalogIntoCache()` runs on page load at most once an hour (`SYNC_TTL_MS`; **Check for updates** skips the wait). It rewrites `community.yaml` from the bundled catalog merged with the public catalog, and updates the stats. A tab running an older storefront than the cluster's (the deployed `oct-storefront` image tag; when unknown, the storefront's `installed.json` version, else the cache's `bundled-version`) updates only the stats and sync status. A public version row replaces the bundled row with the same version and OpenShift minor; bundled rows the public catalog lacks stay (the public catalog never removes a bundled version). The storefront's own rows keep the bundled `deployURL` (`upgrade.yaml` at the release tag) for versions the bundle has, and public storefront rows whose `deployURL` isn't at their own `gitRef` (older seeds point at `main`) are dropped. From 1.8.0 a row's `deployURL` and `deploySHA256` are merged as one pair, never one from each: a version the bundled catalog pins by sha keeps the bundled pair; otherwise the public row's when it has a URL, else the bundled row's.

A `community.yaml` or `tools.yaml` that can't be parsed doesn't break the hub pages: they show the bundled catalog (or no external tools) with a warning until the key is rewritten.

## Storefront architecture

The `oct-storefront` namespace runs **two** Deployments with **different** images:

| Deployment | Image | Purpose |
| --- | --- | --- |
| `oct-storefront` | `oct-storefront:<semver>-ocp<minor>` | nginx serving the webpack plugin bundle — the React UI, bundled `community.yaml`, bundled deploy YAMLs, tile icons |
| `catalog-service` | `oct-storefront-catalog:<semver>-ocp<minor>` | Go proxy that forwards download/rating stats to `api.octools.net`, proxies `fetch-yaml` for external tool deployURL, and serves the public catalog endpoint |

Key implications:

- Updating storefront code, catalog tiles, or deploy bundles requires rebuilding and redeploying `oct-storefront` only.
- The `catalog-service` image rarely changes (only when the Go proxy logic changes). Restarting the storefront does **not** restart catalog-service.
- After redeploying `oct-storefront`, delete the cache ConfigMap (see "Cache behavior" above).

## Security

Every extension is installed with a cluster admin's credentials, so keep what it can do small and explain why it needs it. The full model, including privilege levels and the cluster policy, is in [security-model.md](security-model.md).

- **Declare** what the tool needs in `spec.security`: `level`, `summary`, a security `contact`, and a `why` for every RBAC rule, Route, egress host and runtime-created object. The schema with comments is in [`extension-template/catalog-tool.yaml`](extension-template/catalog-tool.yaml). It's optional, but undeclared tools show "Not declared" in the storefront.
- **Least privilege:** prefer a Role in the tool's namespace over a ClusterRole. No wildcards, `escalate`/`bind`/`impersonate`, cluster-wide Secret reads, or bindings to cluster-admin/admin/edit.
- **Backends** use [`backend-security-kit`](../backend-security-kit/README.md): every route is checked with the caller's permissions, and the ConsolePlugin proxy sets `authorization: UserToken`. The backend then receives users' tokens: never log or store them, and send them only to the cluster's Kubernetes API (the kit hides the raw header from handlers; use `auth.UserToken(ctx)`). Start from [`extension-template/backend/`](extension-template/backend/). New backends ship `AUTH_MODE=enforce`.
- **Network:** console-only by default. A Route exposes only the path that needs it and is declared with a reason. Ship a console-only NetworkPolicy (`backend-security-kit/manifests/`); catalog rows whose inline manifest contains one set `versions[].minStorefront: "1.6.0"`.
- **No credentials** in manifests, images, logs or catalog entries. CI fails on a Secret with data in a bundle.
- **Containers:** non-root, no privilege escalation, drop ALL capabilities, read-only root filesystem with emptyDir scratch space, no service-account token when the pod doesn't call the API, no `chmod 777`. Version-tagged images (never `:latest`), pinned by digest for releases.
- **Checks:** `yarn check-repo` warns on risky patterns (CORS `*` in shipped config, disabled TLS verification, `chmod 777`, `sh -c` in Go, `:latest`, deploy URLs on `main`, RBAC wildcards, runtime SCC creation); set `CHECK_REPO_SECURITY=error` to make them fail. In the storefront, `yarn security-check` derives every bundle's profile and compares it with the baseline and the declarations.
- **Vulnerabilities** are reported privately through GitHub security advisories ([SECURITY.md](../SECURITY.md)); copy SECURITY.md into your repo.

### Migrating an existing extension

A checklist for tools that predate the security framework. Do it in one PR per repository, plus one storefront PR for the catalog entry and bundle. Admins see the result on the review screen; the admin side is in [security-guide.md](security-guide.md).

**Every extension**

- [ ] **Declaration:** add `spec.security` to the catalog entry (`level`, `summary`, `contact`, a `why` for every RBAC rule, Route, egress host and runtime-created object). Set `level` to at least what `yarn security-check` derives; it can't be lower.
- [ ] **Containers:** `runAsNonRoot`, `allowPrivilegeEscalation: false`, `capabilities: { drop: [ALL] }`, `seccompProfile: RuntimeDefault`, `readOnlyRootFilesystem: true`. With a read-only root, give every path the process writes an emptyDir: for the nginx-based plugin image that is `/tmp` and `/var/cache/nginx` (without them nginx crash-loops on start).
- [ ] **No ServiceAccount token** where the pod doesn't call the API: `automountServiceAccountToken: false` (the plugin Deployment never needs one).
- [ ] **NetworkPolicy:** console-only ingress for the plugin and any backend ([`backend-security-kit/manifests/networkpolicy-console-only.yaml`](../backend-security-kit/manifests/networkpolicy-console-only.yaml)). If the catalog row carries the manifest inline (`deployYAML`), set `versions[].minStorefront: "1.6.0"`; older storefronts can't apply NetworkPolicies.
- [ ] **RBAC:** least privilege. Prefer a Role in your own namespace to a ClusterRole; no wildcards, `escalate`/`bind`/`impersonate`, cluster-wide Secret reads or bindings to cluster-admin/admin/edit. Things the user does in the browser use the user's own permissions; don't give the backend RBAC for them.
- [ ] **Runtime objects:** if the tool creates objects from its page (an SCC, an operator Subscription, a NodeNetworkConfigurationPolicy), label them `communitytools.io/extension: <tool id>` and list them in `spec.security.privileged.runtimeCreates`. Routes and SCCs created this way need the admin's approval in the admission pack (`approvedRoutes`, `approvedSCCs`); say so in your README.
- [ ] **Images:** version tags, never `:latest`; pin release images by digest where you can.
- [ ] **SECURITY.md:** copy the storefront's and point it at your repository's security advisories.
- [ ] **Checks:** `yarn check-repo` with `CHECK_REPO_SECURITY=error` passes.

**Extensions with a backend** (a Service behind the ConsolePlugin proxy)

- [ ] **Forward the user:** `authorization: UserToken` on the ConsolePlugin proxy. Without it the review screen reports `proxy-no-user-token`.
- [ ] **Adopt the kit** ([README](../backend-security-kit/README.md#adopting-it)): `go get github.com/openshift-community-tools/oct-storefront/backend-security-kit`, write the permission table (require what the user would need to do the same with `oc`), serve `authz.Handler()`, and poll the policy with `auth.NewPolicySource`.
- [ ] **Ship `AUTH_MODE=audit`** in the Deployment. An existing backend stays in audit until a cluster admin turns on enforce for it (`backends.<tool>.authMode`); don't change its default yourself. Set `spec.security.backend.authModeDefault: audit`.
- [ ] **Act as the caller:** call the API with `client.DoAsUser(..., auth.UserToken(ctx), ...)`. Use the ServiceAccount only for what the user can't do directly, after the check, and record who asked (annotation `communitytools.io/requested-by`).
- [ ] **No public API:** anything published with a Route serves only what has to be public (for example image files for Ironic), on its own port, with the API behind the console proxy. Mark those routes `Public` in the table and list them in `spec.security.backend.publicPaths` and `network.routes`.
- [ ] **Validate inputs** used in names, paths or commands with the kit's `validate` package. Never log user tokens.
- [ ] **Test as a non-admin user:** with the backend in audit, use every page and confirm the log has no `would be denied` lines for actions the user is allowed to do with `oc`, and has them for actions they aren't. Then try enforce through the policy (no restart needed).

**Storefront PR**

- [ ] Update `catalog/deploy/<tool>.yaml` (identical to your repo's bundle) and the catalog entry.
- [ ] `yarn security-check --strict` passes. Findings you fixed leave the baseline (`--update-baseline`; the diff should only remove lines). Record the review of a changed bundle with `--mark-reviewed <tool>`.
- [ ] `scripts/validate-catalog.sh` passes.

## Pre-ship validation

Run `scripts/validate-catalog.sh` before every commit that touches `catalog/tools/*.yaml` (and so the generated `catalog/community.yaml`) or `catalog/deploy/*.yaml`:

```bash
./scripts/validate-catalog.sh              # full check (requires skopeo)
./scripts/validate-catalog.sh --skip-registry  # structural checks only
```

It checks: OCP minor completeness, tag suffix correctness, registry tag existence, deploy-vs-catalog image consistency, and BUNDLED_DEPLOY coverage.

## Checklist for a new extension repo

1. Repo / plugin ID / image: `oct-<name>`. Copy `docs/extension-template/`.
2. AGENTS.md + README + SECURITY.md. Cursor rules: `oct-naming.mdc`, `oct-ocp-versions.mdc`, `oct-semver.mdc`, `oct-docs.mdc`, `oct-extension-add.mdc`, `oct-no-env-hardcoding.mdc`, `oct-release-checklist.mdc`, `oct-security.mdc` (`alwaysApply: true`).
3. Tool routes only (no Community Tools four-hub nav). Community disclaimer.
4. PatternFly major matches the OCP branch. No PatternFly CSS import.
5. PR a tile into the storefront as `catalog/tools/oct-<name>.yaml` (one CommunityTool; run `python3 scripts/gen-catalog.py` to regenerate `catalog/community.yaml` and commit both) with `spec.versions[]` (`version`, `channel`, `openshift`, **public combined** `image` whose **tag exists**). Set `spec.href` to a `console-extensions.json` route. Add an original SVG at `src/assets/tiles/oct-<name>.svg`, register it in `src/utils/tile-icons.ts`, set `spec.icon: tiles/oct-<name>.svg` in the tool's file.
6. If the plugin needs more than Namespace/Deployment/Service/ConsolePlugin, add `catalog/deploy/oct-<name>.yaml` (complete volumes/RBAC/Services **and required PVCs**) and register it in `BUNDLED_DEPLOY`. Omit PVC `storageClassName` for the cluster default; Add can override.
7. `yarn build` in the extension and the storefront. Run `scripts/validate-catalog.sh`. Do not treat storefront **Add** success as Ready — confirm the plugin Deployment is Running. Do not `oc apply` unless asked.
8. If the extension has sidecars, add a "Companion images" section to `AGENTS.md` listing every image the deploy bundle references beyond the main plugin image. Follow `oct-release-checklist.mdc` for all version bumps.
9. Add `spec.security` to the catalog entry (see [Security](#security)). A backend uses `backend-security-kit` with `authorization: UserToken` on its proxy and a console-only NetworkPolicy.
