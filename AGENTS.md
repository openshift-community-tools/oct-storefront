# OpenShift Community Tools — storefront (catalog)

> **Building or releasing an extension?** Read [`docs/extension-standard.md`](docs/extension-standard.md) ("Building an OCT extension") and start from [`docs/extension-template/`](docs/extension-template/). This file is for changing the storefront itself: its UI, catalog-service, scripts, CI and release.

This repository is the **OCT storefront**: catalog hubs only.
**Community project. Not officially supported by Red Hat.**

Directory (preferred): `oct-storefront`. Plugin ID: **`oct-storefront`**. Images: `oct-storefront:<semver>-ocp4.22` and `-ocp4.21` (optional aliases `:<semver>` / `:4.22`). Every extension is a separate ConsolePlugin in its own repository (`oct-<name>`); the tools in the catalog are the files in `catalog/tools/`.

This webpack bundle must **not** contain extension pages. Hubs list tiles; **Open** goes to the extension plugin. Do not rename plugin ID `oct-storefront` (breaking install). Do not `oc apply` unless asked.

**Current version:** `1.9.2` (package.json / consolePlugin.version). Companion `catalog-service` image: `oct-storefront-catalog:1.2.0`.

Hub pages show when the public catalog was last checked, with **Check for updates** (`refreshPublicCatalogIntoCache(true)` skips the one-hour `SYNC_TTL_MS`). The automatic sync still runs at most hourly on a Community Tools page load.

## Routing (React Router v6 via v5-compat)

Hub routes are registered as `console.page/route` extensions in `console-extensions.json`. In-page navigation uses `useNavigate` from `react-router-dom-v5-compat` (^6.30.0); there are no `Routes`/`Route` components in source. React Router 5 (`5.3.4`) is the Console host; the v5-compat bridge provides the v6 `useNavigate` hook.

## Catalog-service architecture

| Piece | Role |
| --- | --- |
| **catalog-service** (`catalog-service/`, Go 1.22) | In-cluster HTTP(S) sidecar. Proxies `GET /api/v1/public-catalog` and stats POSTs to `COMMUNITY_TOOLS_CATALOG_URL` (3–10s timeouts). `GET /api/v1/fetch-yaml` fetches deploy manifests only over https from `raw.githubusercontent.com`, `gitlab.com`, `codeberg.org`, the catalog host, and hosts in `FETCH_YAML_ALLOWED_HOSTS` (redirects checked too); never make it an open proxy. |
| **community-tools-cache** ConfigMap | Namespace `oct-storefront`. Seeded from bundled `catalog/community.yaml` on first hub mount; refreshed from public catalog via proxy. Keys: `community.yaml`, `stats.json`, `sync.json` (`checkedAt`/`ok`/`source`), `installed.json`, `bundled-version`. The public catalog is re-fetched on a hub page load when the last successful sync is older than **1 hour** (`SYNC_TTL_MS`), so a newly seeded release reaches clusters within about an hour of someone opening Community Tools. A storefront upgrade (running version newer than `bundled-version`) re-seeds from the bundled catalog (keeping `installed.json`); an older tab never re-seeds, and its syncs update only the stats and sync status, never `community.yaml` (older than the deployed storefront, read from the `oct-storefront` Deployment's image tag; when that is unknown, than the storefront's `installed.json` version, else `bundled-version`). A storefront changed back to an older version keeps syncing, and the storefront's own `installed.json` entry follows the deployed version. On public failure, fail-opens to cache/bundled. A corrupt `community.yaml` or `tools.yaml` falls back to the bundled catalog (or no external tools) with a warning on the hub page. |
| **community-tools-external** ConfigMap | Sibling CM for externally-added YAML tools. |
| **Catalog merge** (`mergePublicIntoTool`, `src/utils/parse-tools.ts`) | A sync rewrites `community.yaml` from the bundled catalog merged with the public one. A public version row replaces the bundled row with the same version and OpenShift minor; bundled rows the public catalog lacks stay (the public catalog never removes a bundled version); tools only the public catalog has are added, marked public-only. The storefront's own rows keep the bundled `deployURL` (`upgrade.yaml` at the release tag) for versions the bundle has, and public storefront rows whose `deployURL` isn't at their own `gitRef` are dropped. `deployURL` and `deploySHA256` move as one pair (**Module-owned bundles**). |
| **useCatalog** hook (`src/utils/catalog-actions.ts`, `src/components/catalog/useCatalog.ts`) | `ensureCacheSeeded` → `refreshPublicCatalogIntoCache` → merge cache + external; `CategoryHubPage` renders `ExtensionTile`s. Tiles are not fetched live from the service on every render. |
| **Tile icons** (`src/utils/tile-icons.ts`, `src/assets/tiles/`) | Bundled SVGs registered under keys like `oct-baremetal`, `tiles/oct-baremetal.svg`. `resolveTileIcon` tries `spec.icon` → `metadata.name` → `consolePlugin`. Registered: `oct-baremetal`, `oct-banner`, `oct-network-bond`, `oct-network-bridge`, `oct-network-dhcp`, `oct-network-vlan`, `oct-hello-world`, `oct-storage-bench`, `oct-odf-macvlans`, `oct-storefront`, `oct-windows-builder`, `oct-shift-on-shift-virt`, `oct-must-gather`, `oct-resource-relationships` (a tool that comes later; an icon needs no catalog entry). |

Proxy: `/api/proxy/plugin/oct-storefront/catalog-service`.

## Catalog apply vs plugin image

`oc apply` of `deploy/install.yaml` creates ConfigMaps `community-tools-cache` and `community-tools-external` with no data (the storefront seeds the cache from its bundled catalog on the first hub load, keeping `stats.json` and `installed.json` when it seeds again, and writes `tools.yaml` when a user adds an external tool; `validate-catalog.sh` fails if `install.yaml` sets keys in either, because `oc apply` puts them back on every re-apply: a stale catalog, or an emptied external tools list) and updates the Deployment spec. The first re-apply over a ConfigMap created by an older `install.yaml` deletes the keys that file set (they are in the last-applied annotation): the cache is seeded again, but `tools.yaml` is lost unless the annotation is removed first (README, Install). **Choose version**, **Change version**, and **tile icons** live in the **webpack plugin image**, not the ConfigMap. They change only when the Deployment **image tag** changes.

Keep `imagePullPolicy` IfNotPresent (the default for a named tag). Do **not** make Always the product default. Retagging `:1.0.0-ocp4.22` does not update nodes that already pulled that tag.

**Any storefront UI change** (picker, icons, copy) **bumps storefront semver** and `install.yaml` to a **new combined tag** that does not yet exist on cluster nodes (e.g. `1.2.0-ocp4.22`), and publish the matching `-ocp4.21` tag too. Never ship new plugin JS by retagging the only install tag. A catalog-only commit reaches clusters through the public catalog once seeded, not through apply; storefront **chrome** (icons, version button) stays on the old image.

## Navigation (two levels)

```
Administrator left-nav
  Community Tools          console.navigation/section  id: community-tools
    Compute                /community-tools/compute
    Storage                /community-tools/storage
    Network                /community-tools/network
    Management             /community-tools/management
```

## Catalog schema (CommunityTool) — two version axes

**One file per tool.** Each tool's CommunityTool is `catalog/tools/<id>.yaml` (one document, named after `metadata.name`); that file is the source. `catalog/community.yaml` is generated from them by `scripts/gen-catalog.py` (the files joined in id order with a header, comments kept) and is what everything reads: the bundled catalog (`catalog-actions.ts`), `security-check`, `check-api`, `validate-catalog.sh`, the tests and `seed.js`. Never edit it by hand: edit the tool's file, run `python3 scripts/gen-catalog.py`, and commit both. `validate-catalog.sh` (the CI catalog job) and the CI verify job both run `gen-catalog.py --check`, which fails when `community.yaml` is out of date. One file per tool also makes per-file CODEOWNERS possible (the repository has no CODEOWNERS file yet).

Keep two axes in the catalog. Image tags always encode both: `<semver>-ocp<major.minor>` (e.g. `1.1.0-ocp4.22`). Not `ocp4.22-1.0.1`. **Always publish both** `<semver>-ocp4.21` and `<semver>-ocp4.22` (same digest if bits match). Catalog `versions[]` lists both minors when those tags exist. The exception is a tool that supports only some minors: it sets `spec.minOpenShift`/`maxOpenShift` (the runtime already filters on them). `validate-catalog.sh` then requires rows only for the catalog minors (`OCP_MINORS`) in that range and fails rows outside it. `render-module-bundle.sh --minors` and `check-module --minors` (default: the tool's range, `supportedMinors` in `scripts/module-bundle.ts`) check only those tags.

**Packaged upstream projects** (`spec.upstream: { git, author, issues }`, all required, the URLs https; `parseUpstream` in `parse-tools.ts` drops anything else): a project whose code stays in its author's repository is released from an OCT packaging repository in the organization as a module-owned bundle. The tile shows "by <author>" with a "Report an issue" link (`UpstreamCredit`) for community tools only, and the review screen names the upstream repository (for an external tool, as what the pasted YAML says, unverified). `yarn check-api` compares the API's `upstream` with the catalog's. Its plugin image is the upstream's: the image of the container named `plugin` in the Deployment named after `spec.consolePlugin` (`pluginContainerImage`), from any registry and with any release tag. Each row's `image` is that image as the bundle pins it (`tag@sha256`). `imageForRow` keeps a digest reference unchanged, so storefront 1.7 runs the bundle's build, and `detectInstalledVersion` matches the row. Everything else is as for module-owned rows. A tool with plugin-only rows (no `deployURL`, `deploySHA256` or `deployYAML`) may set `spec.upstream` too, as **credit only**: the tile shows it, and its rows keep every plugin-only rule (public tags exactly `<version>-ocp<minor>`, not pinned). `upstreamRole` (`catalog-types.ts`) says what it means for the row being installed: `packaged` when the row (or the tool) brings a manifest, `credit` otherwise; the review screen says "Packaged from an upstream project by <author>" or "By <author>" (each with a "(not verified)" variant for external tools), and the policy's registry reason says the tool runs the upstream's images only for `packaged`. `validate-catalog.sh` checks the block and each row by its kind, with manifest fields trimmed as the storefront reads them: a module-owned row of such a tool names the plugin pinned, a plugin-only row follows the plugin-only rules, and a row that is neither (a URL or a sha alone, inline YAML) fails, as does `spec.deployURL` or `spec.deployYAML` on such a tool. security-check and check-module apply the upstream image rules only to module bundles. The public API must carry `upstream` for clusters to show it; storefronts without it install the tool the same way.

1. **Extension semver** (`versions[].version`, git tag `v1.2.0`)
2. **OpenShift minor** (`versions[].openshift` list; optional git branch `ocp-4.22` when PF/API diverge)

```yaml
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-my-tool
spec:
  displayName: My Tool
  category: compute             # compute | storage | network | management
  source: community
  git: https://github.com/example/oct-my-tool
  consolePlugin: oct-my-tool
  href: /community-tools/compute/my-tool
  icon: tiles/oct-my-tool.svg   # bundled storefront SVG; register in tile-icons.ts
  defaultChannel: stable
  channels:
    stable: {}
    candidate: {}
  # pinVersion: "1.1.0"        # optional; Add's default, not a lock
  versions:                    # newest first; every version has a row for each minor
    - version: "1.2.0"
      channel: stable
      openshift: ["4.21"]
      image: quay.io/example/oct-my-tool:1.2.0-ocp4.21
      gitRef: v1.2.0
    - version: "1.2.0"
      channel: stable
      openshift: ["4.22"]
      image: quay.io/example/oct-my-tool:1.2.0-ocp4.22
      gitRef: v1.2.0
    - version: "1.1.0"
      channel: stable
      openshift: ["4.21"]
      image: quay.io/example/oct-my-tool:1.1.0-ocp4.21
      gitRef: v1.1.0
    - version: "1.1.0"
      channel: stable
      openshift: ["4.22"]
      image: quay.io/example/oct-my-tool:1.1.0-ocp4.22
      gitRef: v1.1.0
```

Every `versions[].image` (and any discovery/sidecar image the extension pulls) must be **public** and the **exact combined tag must exist**. Never list a (version, OpenShift minor) row unless that tag is public. `spec.href` must match a `console-extensions.json` route.

Rows of a module that releases its own bundle also carry `deployURL`, `deploySHA256` (optional in the schema; required by CI for these rows) and `minStorefront`: see **Module-owned bundles**.

`spec.icon` is a bundled key (`tiles/oct-<name>.svg`), not a URL. Drop the SVG in `src/assets/tiles/`, register it in `src/utils/tile-icons.ts`, and set it in `catalog/tools/<id>.yaml`. Tiles also fall back to plugin id.

Legacy rows (`openshift: "4.22"` without `version`) still parse.

`validatedOn` is derived from `versions[].openshift` when omitted. Alias: `spec.compatibility.openshift`. Spec-level `version:` is accepted as `pinVersion`.

## Add / Enable / Update / Remove

| Action | Behavior |
| --- | --- |
| **Add** (not installed) | Newest **stable** semver whose `openshift` list includes the cluster. One-click Add uses that default. **Choose version** (when more than one compatible semver exists) opens a picker, latest selected. Unknown cluster → user pick. Never pick an OCP-incompatible row when cluster minor is known. The tile shows the version one-click Add installs (`addVersionFor`): “Latest x.y.z”, or “Add installs x.y.z” when that isn't the newest compatible one (a pin, or newer versions this storefront can't install); nothing when Add would ask, or when whether the tool is installed can't be read (no Console config and no readable plugin list). |
| **Pin** | `spec.pinVersion` (or spec `version:`) is the Add **default**, not a lock. The user can still pick another compatible semver. |
| **Enable** | Re-enables `spec.plugins`. **Does not** change the Deployment image. |
| **Update** | Explicit click to the newest compatible semver. Never auto. Tile shows “Update available (x.y.z)”. See **How Add and Update apply manifests** below for what an update changes, and when an update is held back (“x.y.z available; update the storefront first”). |
| **Change version** | Explicit picker of any compatible semver (including older). Same ConsolePlugin name; one running version. |
| **Loading** | Until the synced catalog is in, the tiles show the bundled catalog, so Add, Update, Choose version and Change version are disabled (“Loading catalog…”), and the version lines, the tiles' download and rating stats and the “public catalog unreachable” alert are hidden. `catalogLoading` waits for the cache watch to answer and, only over a cache holding the bundled seed (a new install, a re-seed after a storefront upgrade), for the hub's mount sync and then for its write to reach the watch. A cache an earlier sync filled never waits (hourly syncs disable nothing), nor does an unreadable cache or a failed sync. The hub latches it (`loadingStep`: once false after the mount sync, false for the page; never while the mount sync runs, since a storefront upgrade re-seeds the old cache the watch delivered first) and stops waiting 15 s after the mount sync finished (`CATALOG_LOADING_CAP_MS`) or 60 s after the page mounted (`CATALOG_LOADING_MOUNT_CAP_MS`). |
| **Remove** | Disables this plugin only. Leaves Deployment. Does not uninstall other tools or other pinned plugins. |
| **Same plugin ID** | One ConsolePlugin name = **one running version**. 1.2 does not run beside 1.1 under the same ID. Legacy stays on 1.1 by **not** clicking Update. |

Git: tags `v1.2.0`; optional `ocp-4.22` branch for PF/API. A `v1.2.0` tag can live on `ocp-4.22`. Images in catalog and install YAML are `:1.2.0-ocp4.22`. Same bits on two minors → two tags on one digest. Do not auto-migrate running clusters.

## How Add and Update apply manifests

`addExtension` → `resolveDeployYaml` → `applyYaml` (`src/utils/catalog-actions.ts`, `src/utils/apply-yaml.ts`).

**Which manifest:** the catalog row's `deployYAML`, else the row's `deployURL` (fetched through catalog-service), else the bundled `catalog/deploy/oct-<name>.yaml` (`BUNDLED_DEPLOY`), else generated plugin manifests (`generatePluginManifests`; from 1.9.2 the plugin container has a readiness probe, HTTPS GET `/plugin-manifest.json` on 9443, the file the console loads from the generated ConsolePlugin's `basePath: /`; no liveness probe, since the image is unknown and a restart can't fix one that doesn't serve). The selected version's combined plugin image is then set on the plugin Deployment (`applyVersionImage`). Generated manifests are made again for every Add, Update and Change version, so a tool installed with older ones gets a change to them (such as the probe) on its next update, through the Deployment row below; the upgrade compatibility test includes them.

**From 1.8.0, a row with `deploySHA256` installs exactly its file** (`resolveDeployYaml`, `pinnedManifest`): the text fetched from the row's own `deployURL` is hashed (sha256 of its UTF-8 bytes, Web Crypto) before anything parses it, and a mismatch stops the install before the review screen; no policy setting changes that. The file is then applied without the image swap (no `applyVersionImage`; the apply still sets the ownership label, its annotations and the chosen StorageClass, as for every bundle), so the plugin runs the `tag@sha256` the bundle pins, and `installed.json` records that image. A row with a sha but also inline `deployYAML` (on the row or the tool), without a `deployURL` of its own, or with a value that isn't a sha256, is refused by `installBlocker`, so the version pickers disable it. `prepareInstall` takes the manifest's source (URL and sha) from `resolveDeployYaml`, so the policy (`allowedDeployHosts`, pinning) and the review judge what was really fetched. Rows without a sha keep the image swap (external tools rely on it). The bytes hashed are the file's: catalog-service returns them as a JSON string, which keeps valid UTF-8 exactly (`catalog-service/fetchyaml_test.go`, `src/utils/__tests__/bundle-sha.test.ts`); a file that isn't valid UTF-8 comes back altered and fails the check.

**Bundles are version-specific.** A bundle is compiled into the storefront image and matches one tool release. For a tool whose bundle has **companions** (a CRD or a Deployment other than the plugin: Shift-on-Shift, Bare Metal Hosts, Windows Builder, Storage Bench, Must-Gather), installing **any other version** from it would only swap the plugin image and leave the companions and RBAC at the bundle's version. `installBlocker` / `bundleBlocker` (`src/utils/bundle-check.ts`) refuse that unless the row brings its own manifest: for a newer version the tile shows “x.y.z available; update the storefront first” instead of Update, and the version picker (Choose version, Change version) disables the versions it can't install and says why (`pickerBlockers`). Plugin-only tools are unaffected. Consequence: **release the storefront with the regenerated bundle together with any companion-carrying tool release**, and on clusters update the storefront first, unless the tool releases its own bundle (**Module-owned bundles**): its rows then bring their own manifest and need no storefront release. Of the catalog tools, only Must-Gather still releases from its bundled file; every other tool with one releases module-owned bundles, and its file only serves the older rows.

**Objects that already exist: the bundle wins for objects the tool owns, with a small preserve list** (`convergeToBundle` and `keepClusterState` in `apply-yaml.ts`). Each object is fetched and written back whole (`k8sUpdate` with its `resourceVersion`); labels and annotations are merged (the bundle's win). Top-level fields the bundle doesn't set are left alone.

| Kind | On Add/Update |
| --- | --- |
| Deployment | `spec` is replaced by the bundle's (images, env, args, volumes, probes, securityContext, serviceAccountName, containers). Kept from the cluster: `spec.replicas`; each container's `resources` (matched by name) when an admin changed them, i.e. they differ by value from what the storefront last applied (recorded in `communitytools.io/applied-resources`; quantities compare by value, so `1` equals `1000m`). An install without a record keeps its resources on the first update and records them, so later releases' resources land. Also kept: env vars and `envFrom` entries only the cluster has (an admin's `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`, for example); the env vars the bundle's Deployment names in `communitytools.io/preserve-env: "NAME1,NAME2"`, as the cluster has them; volumes and volumeMounts the bundle doesn't define (by name, and a mount only at a path the bundle doesn't use), such as a trusted CA bundle; and the pod's `nodeSelector`, `tolerations`, `affinity`, `priorityClassName` and `topologySpreadConstraints` when the bundle sets none. Every other env var the bundle defines takes the bundle's value. Trade-off: an env var, volume or mount a newer bundle drops stays on existing installs. A changed `spec.selector` (immutable) fails the update before anything is written and says which Deployment to delete. |
| Service | `spec` from the bundle, keeping `clusterIP`/`clusterIPs`, `ipFamilies` (and `ipFamilyPolicy` unless the bundle sets one) and node ports (NodePort/LoadBalancer only). |
| Route | `spec` from the bundle, keeping `spec.host` and `spec.tls` when the bundle sets none. |
| ServiceAccount | Bundle fields, keeping `secrets`/`imagePullSecrets` the cluster added. |
| ConfigMap | Only the keys the bundle defines are set; keys the cluster added (runtime data) are kept. |
| CustomResourceDefinition | `spec` from the bundle, only for a CRD labelled for the tool (**CRDs** below). A version still in `status.storedVersions` that the bundle dropped is kept, `served: true, storage: false`. |
| ClusterRole, Role, NetworkPolicy, ConsolePlugin, ClusterRoleBinding, RoleBinding, ValidatingAdmissionPolicy, ValidatingAdmissionPolicyBinding | Bundle fields. A binding with a changed (immutable) `roleRef` is skipped and logged. |
| MutatingWebhookConfiguration, ValidatingWebhookConfiguration | Bundle fields; when the bundle's object has `service.beta.openshift.io/inject-cabundle: "true"`, each webhook (by name) whose `clientConfig` sets no `caBundle` keeps the cluster's, which the service CA injected. |
| Secret, PersistentVolumeClaim, Namespace | Never touched. |

**Preserve-env is the module's job.** A module whose backend has settings admins tune for their cluster (S-O-S edge proxy, Bare Metal image namespaces, catalog-service `FETCH_YAML_ALLOWED_HOSTS`) lists them in `communitytools.io/preserve-env` on that Deployment in its `deploy/`, so the regenerated storefront bundle keeps it. Every Deployment that ships `AUTH_MODE` lists it: an update never undoes an admin's choice of auth mode. The compatibility test in `apply-yaml-upgrade.test.ts` checks this and compares every shipped Deployment's list with a checked-in expected list, so a regenerated bundle that lost its annotation fails CI. Settings the bundle doesn't define at all (an admin's own env vars) are kept without being listed. Don't list values the release must be able to change, such as images.

**Failures:** any create or update error stops the apply and throws. Objects this attempt created are deleted again, unless it had already updated an existing object: then nothing is deleted (the updated objects may need the new ones, such as a ConfigMap a Deployment now mounts), the error names what was updated and created, and running the update again finishes it. Nothing is reverted. An update that hits a conflict (the object changed since it was read) is retried with a fresh read after 200, 400 and 800 ms. Only after the whole apply succeeded does the storefront record the install (`installed.json`, the download count, an external tool's catalog entry) and then, last, enable the plugin: enabling a new plugin rolls the console within about a second, and the page's later requests can fail. If enabling fails, the tile offers Enable.

Supported kinds are `KIND_MODELS` in `src/utils/k8s-models.ts` (the cluster `Console` config is not one); `validate-catalog.sh` fails when a bundle uses another kind. CRDs are applied first; admission objects after the Deployments, just before the ConsolePlugin.

**Admission objects (from 1.9.0)** are limited to the bundle's own CRDs by one rule, `src/utils/admission.ts` (`checkAdmission`, `admissionProblems`). `applyYaml` refuses the whole bundle before the first write, `prepareInstall` lists the same problems, `checkModuleBundle` (module CI, module rows) and `security-check` (every other bundle) fail on them, and `deriveProfile` rates them: `admission-own-groups` (info, cluster-write) or `admission-outside-own-groups` (high, privileged). The rule:
- every webhook rule and VAP resource rule names its groups and resources without `*`, and each is a CRD of the bundle (group + plural; subresources count as their resource) in a group that isn't reserved (`RESERVED_API_GROUPS`, `reservedApiGroup`: Kubernetes, OpenShift, platform operators, the storefront);
- webhooks (and CRD conversion webhooks, `checkConversionWebhooks`) use `clientConfig.service` with a ClusterIP Service of the bundle that has a selector, in a namespace it creates, and `sideEffects` None or NoneOnDryRun;
- `paramKind` is an own CRD (not reserved) or a ConfigMap;
- a VAPB's `policyName` is a VAP of the bundle, and `paramRef.namespace` is one the bundle creates (required for ConfigMap params);
- no admission object takes an admission pack name (`ADMISSION_PACK_NAMES`; `policy-view.ts`'s `admissionStatus` counts only bindings with the pack's label and no extension label).

The CRDs those objects use (`admissionTargetCrds`) must be the tool's on the cluster, absent or labelled for it: `prepareInstall` lists the problem, and `applyYaml` (`refuseForeignAdmissionTargets`) refuses before the first write, so a bundle can't copy another tool's or an operator's CRD, adopt it and check its resources. An existing admission object without the tool's label is never taken over: `ownershipReport` makes it a conflict even for an installed tool (with no "label it" hint), and `refuseOtherToolsObject` re-checks at apply time. Updates list dropped admission objects as left in place (`LEFT_IN_PLACE_KINDS`). The review screen lists them under **Admission checks** (`review-model.ts`). Like other cluster-scoped objects they stay after Remove, labelled `communitytools.io/extension=<id>`. Rows with them need `minStorefront: "1.9.0"` (`KIND_SINCE`); `bundleMinStorefront` gives the render script and check-module that value for the rows.

**CRDs (from 1.9.1)** follow one rule, `src/utils/crd-rules.ts`. No bundle CRD may be in a reserved group (`reservedCrdProblems`, `reservedCrdGroup`: `spec.group` or the group in its name, `reservedApiGroup`'s one list, which covers Kubernetes and its SIGs, OpenShift and Red Hat, and the operators OpenShift ships or offers through OperatorHub; the guide's 3.4 and the security model list it, and a unit test keeps them in step), whether or not anything checks it: `applyYaml` refuses the bundle before reading or writing anything, `prepareInstall` lists it, `checkModuleBundle` (module CI, module rows) and `security-check` (every other bundle) fail it, and `deriveProfile` rates it `crd-reserved-group` (high, privileged). And a bundle CRD that already exists must be labelled for the tool (`crdOwnershipProblems`): labelled for another tool, unlabelled, or unreadable is a problem, for an installed tool too, so `ownershipReport` leaves CRDs out (no quiet adoption) and `applyYaml` (`refuseForeignCrds`) refuses before the first write; `refuseOtherToolsObject` re-checks at write time. The message never says who installed the CRD; it offers the `oc label crd` command only for a CRD the admin installed for this very tool and has checked. The one migration path: `PRE_LABEL_CRDS` (frozen; Shift-on-Shift's two CRDs, which storefronts before 1.6.0 created unlabelled; it never grows) are adopted by the installed catalog tool (`preLabelCrds`) when the live copy is part-of the tool and no admission object or conversion webhook of the bundle uses it. They are listed in `unlabelledExisting` with a note saying what the live copy shows (`adoptedCrdNote`; the review is forced) and in `PreparedInstall.adoptCrds`, which `useCatalog` passes to `addExtension` and `applyYaml` (`adoptCrds`). `applyYaml` intersects it with `preLabelCrdsOf(extensionId)`, adopts no other, and at write time requires the uid and part-of label its preflight read. External tools never get the exception. RBAC that writes CRDs cluster-wide (`apiextensions.k8s.io` `customresourcedefinitions`, a write verb or `*`) rates `rbac-cluster-crd-write` (high, privileged): a backend with it could redefine any API at runtime.

**Installed version:** for the storefront itself, the deployed version (the `oct-storefront` Deployment's image tag), else its `installed.json` record, else its `STOREFRONT_VERSION`; for other tools `installed.json` (written by Add/Update; from 1.8.0 its `image` is the bundle's pinned plugin image for a row with `deploySHA256`), else read from the running plugin Deployment's image (`detectInstalledVersion`), so tools installed by hand still get update notifications. When the ConsolePlugin list is readable, a tool whose plugin is neither present nor enabled shows no installed version even if `installed.json` has a record (deleted by hand after Remove): its tile offers Add, not Update (`tileInstalledVersion`).

## Storefront self-update

The storefront updates itself like any tool. Its catalog rows point `deployURL` at **`deploy/upgrade.yaml`** on the row's own release tag (`.../oct-storefront/v<semver>/deploy/upgrade.yaml`, never `main`): `deploy/install.yaml` without the one-time enable-plugin Job (no storefront can apply a Job) and without the ConfigMaps (the cluster's cache and external tools must never be overwritten). It is generated, never edited by hand:

```bash
python3 scripts/gen-upgrade-yaml.py   # after any change to deploy/install.yaml
```

catalog-service is a companion with its own semver (`oct-storefront-catalog:<semver>-ocp<minor>`); bumping its image in `install.yaml` (and regenerating `upgrade.yaml`) ships it with the next storefront release.

## Module-owned bundles

A tool with companions can release without a storefront release: the module publishes one rendered bundle at its release, and its catalog rows install it. Storefront 1.7.0 already installs and updates from a row's own `deployURL`.

- **Hosting and release rights** (the project's policy; the guide's section 2 says the same): authors develop and test in their own repository, with images in a public registry of their own (`--preview` renders, or `deploy/` installed by hand). When the tool is ready they open an issue on oct-storefront asking for hosting; a maintainer creates the repository in `openshift-community-tools` and gives the author write access, and the author pushes their history there (pushed commits keep their SHAs). A GitHub transfer also works if they want to keep issues and stars; a maintainer arranges the permission it needs. The maintainer also creates the Quay repositories under `quay.io/openshift-community-tools`. Steps that need the organization's access (merging and pushing the `v*` tag in the organization's repository, pushing release images there, merging the catalog PR) are done by a maintainer, or by the author where given that access; authors open the catalog PR from their fork of oct-storefront. The real bundle is rendered and tagged only once the repository is in the organization, since rows always point at `github.com/openshift-community-tools/<repo>`. Plugin-only tools can live anywhere.

- **Module:** `scripts/render-module-bundle.sh` (run from the module checkout; the author's steps are in `docs/extension-standard.md`, 3.7) joins `deploy/` in apply order into `deploy/bundle.yaml`, pins every container image to `tag@sha256` with an anonymous lookup, and refuses a private or missing image and minors that are different builds. Commit the bundle alone and run the script again: it prints a row per minor (`--minors`, default both), pointing at that commit, for `catalog/tools/<id>.yaml` (then run `scripts/gen-catalog.py`), with the `minStorefront` the bundle's kinds need (from this checkout's `KIND_SINCE`). `--upstream` (`--plugin <consolePlugin>`) renders a packaged upstream project: the plugin is the `plugin` container's image, and the rows name it pinned. Tag `v<semver>` on that commit and push the tag. Tags are never moved.
- **Rows** (one per minor) keep the plain combined tag in `image` and add `gitRef: v<semver>`, `deployURL: https://raw.githubusercontent.com/openshift-community-tools/<repo>/<commit>/deploy/bundle.yaml` (the 40-hex commit the tag names; a commit URL serves the same bytes forever, and GitHub release assets redirect to a host catalog-service refuses), `deploySHA256` and `minStorefront: "1.7.0"`. All rows of a release carry the same `deployURL`, `deploySHA256` and `minStorefront`.
- **CI** (`yarn security-check --strict`, `scripts/module-bundle.ts`) accepts such a row only when `<repo>` is the tool's `spec.git` repository, `git ls-remote` shows the `v<version>` tag naming that commit and no branch of that name, and the fetched file matches the sha256. The bundle must need storefront 1.7.0 or newer, use only appliable kinds, pin every image by digest with its registry and without image triggers, ship no Namespace with a platform or storefront name (`isProtectedNamespace`), keep `AUTH_MODE` in preserve-env (not in a ConfigMap the bundle resets), and not be a `--preview` bundle. Every pinned tag must still resolve to its digest. For each of the row's minors, the plugin image storefront 1.7 runs (`imageForRow`) must be the row's `image` as written and resolve to the bundle's plugin digest, and the bundle's plugin must be the row's version (for a tool with `spec.upstream`: the row's `image` must be the `plugin` container's pinned reference, `checkModuleImages(..., { upstream: true })`). The tool needs `spec.security`. Each release is its own bundle (`<tool> deploy/bundle.yaml@v<version>`) with the usual profile, baseline and declaration checks; until it has entries of its own it uses the newest earlier release's, else the tool's (so a release identical to the last reviewed one passes); `--mark-reviewed <tool>` records them. A release on `origin/main` never changes: a PR that changes a published row's `deployURL` or `deploySHA256` fails. Another remote URL, or a failed lookup or fetch, fails `--strict`. A row must not set both `deployYAML` and `deployURL` (`seed.js` refuses rows with `deployYAML`: the API can't carry it). Only pod-template images are pinned and checked: images a backend starts at runtime (named in env vars or ConfigMaps) are not, so name them in `spec.security` and keep them public.
- **Nightly CI** re-runs these checks on main, and `yarn check-api` fails when the public API serves a tool, version, `deployUrl`, plugin image or dropped `minStorefront` the catalog doesn't have: clusters install from the API, not from this repository.
- **Before tagging:** the script copies the bundle (not a `--preview` one) to `.cache/oct-bundles/<sha256>.yaml`, and `yarn security-check --strict --local-bundles` reads it from there without looking up the tag. CI never uses `--local-bundles`.
- **Module CI** (`.github/workflows/module-bundle.yml`, `on: workflow_call`; modules call it `@main` with `tool: <id>`; the guide's 3.1 and 4.1): runs `yarn check-module` (`scripts/check-module.ts`) from a storefront checkout at `storefront-ref` against the caller's checkout, reusing `deriveProfile`, `checkModuleBundle`, `checkModuleImages` and the render script. Sources: the bundle header's files (wherever they are, in order), then other `deploy/*.yaml`, or the `sources` input. On pull requests and pushes (sources mode) it fails on what exceeds `spec.security` (this checkout's `catalog/tools/<id>.yaml`, else the module's draft, else skipped with a warning): `declarationMismatches` (level, Routes; shared with security-check), `undeclaredRules` (RBAC not in `rbac.rules`, subresources matched as in RBAC), `undeclaredPrivileged` (SCC, host access); on `bindingsWithoutRules` (bindings to roles the bundle doesn't define) and `nonResourceRules`; for a tool with a baseline entry, on a high-severity finding key not in the entry the next release inherits (the newest release's, else the tool's, as security-check picks it; unless the module lists it in `accept-findings` / `--accept`: then a warning, and an accept matching nothing warns as stale; never for declaration mismatches or Secret data); and on the module rules (kinds, a shipped Namespace with a protected name, an object in a namespace the manifests don't create unless `allow-namespaces`, `AUTH_MODE`, `registry/repo:tag` images, the plugin image, a Secret with data). Other new findings are warnings (baseline entries are per release, so only the release's catalog PR can add them); declaration drift is a note. Those module-CI-only checks pass on every catalog tool's current bundle: keep it so when a declaration or the derivation changes. On `refs/tags/v*` (tag mode) it also requires the bundle committed and clean at the tag, under 2 MiB, `checkModuleBundle` (no preview, pinned), `checkModuleImages` for each minor it serves (`minors` input / `--minors`, default `supportedMinors` of the tool's catalog entry: both for every current tool), and no drift (a `--preview` render of the sources, header normalized, byte-compared), and writes the sha256 and rows to `$GITHUB_STEP_SUMMARY`. Permissions `contents: read`, no secrets. The `module-bundle` job in `ci.yml` runs it on `docs/extension-template` (`oct-example`, its draft entry) with `storefront-ref: github.sha`, except on tags.
- **If the nightly fails** (a tag moved, a file or image changed, a stray API row): first delete the affected API rows (octools-stats-worker), so clusters stop being offered the release; then fix the catalog (drop the rows, or publish a new version) and re-seed. GitHub disables a public repository's scheduled workflows after 60 days without activity: if the nightly stops running, re-enable it under Actions.
- **From 1.8.0 the storefront verifies `deploySHA256` itself** (**How Add and Update apply manifests**): a file that doesn't match is refused before the review, and a matching one is applied without the image swap, so the plugin runs the bundle's `tag@sha256`. The review screen says "Manifest: `<url>`, sha256 <first 12 hex> verified" for the storefront's own bundled row, and "… matches the catalog" for a synced, public-only or edited one (the bytes match the row's sha, but the row isn't the one this storefront shipped). A compiled row with its sha counts as the bundled catalog's (`matchesBundledRow` compares the sha), so a storefront release may compile module rows; `module-rows-guard.test.ts` checks that `resolveDeployYaml` refuses wrong bytes and that every compiled module row carries its sha.
- **Storefront 1.7.0** ignores `deploySHA256` and swaps the plugin image to the row's tag. That is why CI checks that each row's tag resolves to the bundle's plugin digest, and why 1.7.0 shows every module row with the review reason "comes from the synced catalog".
- **`publicCatalog: metadata-only`** strips `deployURL` and its sha from the public rows. On 1.7.0 that means no module-owned release can be installed. From 1.8.0 a release compiled into the storefront's own catalog still installs (the merge keeps the bundled pair); releases newer than the storefront need a storefront update.
- **The sha travels with its URL** (from 1.8.0): when the public catalog's row replaces a bundled one, `mergePublicIntoTool` takes `deployURL` and `deploySHA256` as one pair, never one from each. A bundled row pinned by a sha is authoritative: published module rows never change, so a public pair that differs is ignored. Otherwise the public row's pair when it has a URL, else the bundled row's. The API spells it `deploySHA256` (worker 1.4.0, schema v7; `deploySha256` is read too); `yarn check-api` fails on an API sha that isn't the catalog's, and on a missing one unless `/health` says the API is older than 1.4.0 (an unreadable `/health`, or a sha on any API row, counts as 1.4.0).
- **A fetched manifest without a sha** (from 1.8.0) gets the review reason "not pinned by sha256" (a review, not a block), except the storefront's own rows, which install `upgrade.yaml` at the storefront's release tag. And a community tool with no bundled file whose other rows bring manifests refuses a row without one (`installBlocker`, `withoutOwnManifest`), instead of installing generated plugin-only manifests: removing a frozen `catalog/deploy` file then can't mix versions. `validate-catalog.sh` check 4 fails such a row too (every current catalog row complies). The tile says "update the storefront first" only when a newer storefront would help (`installBlock().storefrontFix`; never for a public-only tool), else "this storefront can't install it".
- **Storefronts before 1.6.0 ignore `minStorefront`** (known limit, accepted): they would offer a module release and install it with their older engine (no whole-spec convergence, no preserve-env, no ownership preflight). Update those storefronts first.
- **The bundled file freezes.** `catalog/deploy/oct-<name>.yaml` and its `BUNDLED_DEPLOY` entry stay at the last version that installs from them; `validate-catalog.sh` compares the file with the newest row **without** a manifest of its own. Don't regenerate it, and don't remove it while such rows remain.
- **Constraints of the apply engine:** never change an existing binding's `roleRef` (add a binding under a new name) or a Deployment selector; use `KIND_MODELS` kinds only. Objects a release drops stay on clusters, listed as "left in place".

## Releasing (storefront and tools)

1. Tool repo: bump, publish images for **both** minors (only those within `spec.minOpenShift`/`maxOpenShift`, if set; never overwrite a published tag), tag `v<semver>`. A module-owned release renders `deploy/bundle.yaml` after the images exist, commits it, and tags that commit (**Module-owned bundles**).
2. Storefront: add the tool's `versions[]` rows to `catalog/tools/<id>.yaml` (keep older rows) and run `scripts/gen-catalog.py`. For a module-owned release, paste the rows the render script printed and update `spec.security` in the same file if needed (a superset that still fits the older versions); that's the whole storefront change, the tool's file plus the regenerated `community.yaml`: no version bump, image or tag, and `catalog/deploy/oct-<name>.yaml` stays as it is. Otherwise regenerate `catalog/deploy/oct-<name>.yaml` from the tool repo when it has a bundle; for a storefront release also bump `package.json` (both fields), `STOREFRONT_VERSION`, add the storefront's **own** rows for both minors (`deployURL` and `gitRef` at the new `v<semver>` tag), point `install.yaml` at the new tag, run `scripts/gen-upgrade-yaml.py`.
3. `scripts/validate-catalog.sh` must pass (`community.yaml` generated from `catalog/tools/`, tags public, a row per supported minor, `spec.upstream` valid, bundle kinds supported, storefront self rows, `upgrade.yaml` in sync, storefront rows point at it). quay sometimes returns 502s: rerun before trusting a missing-tag error.
4. Merge, then tag the storefront merge commit `v<semver>` (annotated) and push the tag; rows reference it as `gitRef`.
5. Seed the public API from `octools-stats-worker` (`TOOL=<id> node seed.js`, `DRY_RUN=1` first; the admin token is a Worker secret held by maintainers). Clusters see the release within their 1 h sync window.

## New extension / Add must go Ready

The rules for extensions (images, manifests, backends, `spec.security`, releases, the catalog pull request, testing) are in `docs/extension-standard.md`; keep it in step with this file when the engine, the catalog schema or CI changes. What matters on the storefront side:

1. **Add doesn't wait for Ready.** Add applies the manifests, records the install and enables the ConsolePlugin; a plugin whose image can't be pulled (`ImagePullBackOff`, `manifest unknown`) is still "added", and **Open** 404s. Don't add a code path that reports more than that. On generated manifests (1.9.2 and later) the readiness probe at least makes a plugin that doesn't serve show not Ready, instead of Running/Ready, and keeps an update's old pod until the new one serves. Known limit: such an update still records and shows the new version while the old pod serves (`oc rollout status` stays waiting); a later release may check the rollout before recording.
2. **Catalog images are public combined tags** (`<semver>-ocp<minor>`, both minors unless `spec.minOpenShift`/`maxOpenShift` narrows them; on a plugin-only row exactly the row's version, since `imageForRow` installs `<repo>:<version>-ocp<minor>`, and `validate-catalog.sh` checks it; a packaged upstream project's module-owned rows name the upstream plugin pinned by digest, while plugin-only rows of a tool with `spec.upstream`, credit only, are plain combined tags). `validate-catalog.sh` checks every listed tag anonymously; community Add has no pull secret.
3. **Manifests come from the row** (`deploySHA256` + `deployURL`, or inline `deployYAML`), else the bundled `catalog/deploy/oct-<name>.yaml` (`BUNDLED_DEPLOY`), else `generatePluginManifests` (with the readiness probe from 1.9.2). The existing plugin-only tools (Hello World, Banner, Network Bond, Bridge, VLAN and DHCP, ODF Macvlans) have bundled files, frozen since they moved to module-owned bundles (as did Bare Metal Hosts, Windows Builder, Shift-on-Shift and Storage Bench); only Must-Gather still releases from its file. A plugin-only tool still on a bundled file would bump the file's plugin image in each catalog PR (`validate-catalog.sh` step 5); other changes to the file ship with a storefront release. New tools get generated manifests or release module-owned bundles; don't add new files to `catalog/deploy/`.
4. **`spec.href` must match the extension's `console-extensions.json`.** For example `oct-baremetal`: `/baremetal/nodes`; `oct-network-bond`: `/community-tools/network/bond`.
5. **Bare Metal Hosts Add** checks Metal3 `Provisioning/provisioning-configuration` `spec.watchAllNamespaces`. If missing/false, the Add dialog warns and can patch `true` with the user’s console token (recommended switch, default on). Do not grant cluster-admin to a plugin ServiceAccount for this. After adding it, also confirm `discovery-service` is Running and PVC `image-cache` (100Gi) is Bound.
6. **StorageClass picker:** Add shows one when the manifest it can read without fetching (bundled or inline) has a PVC; the default comes from `spec.storageClassName`, else the PVC annotation `communitytools.io/storage-class`, else the cluster default. Fetched bundles get `spec.storageClassName`, else the annotation, else the cluster default.

Do not `oc apply` unless asked.

## No environment-specific hardcoding

Never bake in a lab StorageClass, VLAN, CIDR, hostname, or similar. Omit the field (cluster default), read the live cluster, or use the value chosen at Add. Rule: `.cursor/rules/oct-no-env-hardcoding.mdc`.

## Security

Model and reasoning: `docs/security-model.md`. Rule: `.cursor/rules/oct-security.mdc`.

- **Declare → Derive → Decide.** `spec.security` (parsed by `src/utils/security-spec.ts`) is the contributor's intent. `src/utils/security-profile.ts` derives the real profile from manifests, used by both the storefront and CI; it is the source of truth. `src/utils/policy.ts` evaluates the cluster policy (ConfigMap `community-tools-policy`, read with `loadPolicy()`; absent means defaults). A declaration never relaxes a rule.
- **Every install goes through `prepareInstall()` and the review gate in `useCatalog`.** Never call `addExtension` without `reviewedYaml` from a prepared install, and never add a path that applies YAML around the gate.
- **Keep the kind allow-list tight** (`k8s-models.ts` `KIND_MODELS`). No SCCs. Admission objects (webhook configurations, VAPs, VAPBs) only within `admission.ts`'s rule, and CRDs only within `crd-rules.ts`'s: never loosen them per tool. A new kind needs an entry in `KIND_SINCE` (same file) and `versions[].minStorefront` on rows that use it; CI checks inline and module-owned manifests against it.
- **Telemetry:** only Add counts a download; public posts go through `telemetryAllows(policy, …)`.
- **Backends** use `backend-security-kit/` (stdlib plus `gopkg.in/yaml.v3` for the policy; its own CI job). Don't add other dependencies.
- **Pinned manifests (from 1.8.0):** a row's `deploySHA256` is checked in the browser before the review (a mismatch is a hard stop no policy relaxes), and the bundle is applied without the image swap. Never add a path that applies a pinned row's file without `resolveDeployYaml`, or re-serializes it before the check.
- **CI:** `yarn security-check --strict` fails on hard rules (Secret with data in a bundle, an admission object beyond the bundle's own CRDs, a CRD in a reserved group, a row whose kind is newer than its `minStorefront`, a row with both `deployYAML` and `deployURL`, rows of one release that disagree, a module-owned row whose tag, bytes or bundle break the module rules, a published module release that changed), on remote `deployURL`s it can't check, on new findings against `catalog/security-baseline.json`, on stale baseline entries (fixed but still listed), on declarations that don't match their bundle, and on declaration drift: when a declared tool's bundle changes beyond image tags and version labels, check that `spec.security` still describes it and run `yarn security-check --mark-reviewed <tool>`. When a tool is fixed, shrink the baseline with `--update-baseline`; never add to it to make CI pass without saying why in the PR.

## Stats / fail-open

Add / Remove never call the public server. Downloads/ratings: local always; public POST best-effort for community ids.

## PatternFly 6

Import `@patternfly/react-core` ^6. Do not import PatternFly CSS. Prefix CSS `ct-`.

## Verify

```bash
yarn install
yarn verify   # ts-check, check-i18n, check-repo, unit tests, build (as CI does, plus yarn security-check --strict)
```

`yarn check-i18n --fix` adds missing translation keys. Contributor workflow and the maintainer-only release steps: [CONTRIBUTING.md](CONTRIBUTING.md).
