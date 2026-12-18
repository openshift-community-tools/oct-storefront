# Building an OCT extension

OpenShift Community Tools (OCT) is a community project, not officially supported by Red Hat. This guide is for people who write an OCT extension, and for the coding agents they point at this repository: it describes how OCT works today and everything an extension must do to be listed, installed and updated. Follow it from top to bottom for a new extension, or jump to [Updating an existing extension](#5-updating-an-existing-extension).

The words *must* and *never* mark rules that CI or the storefront enforce, or that break installs on other clusters when ignored.

**Contents**

1. [What OCT is](#1-what-oct-is)
2. [Choosing a shape](#2-choosing-a-shape)
3. [Step by step: from zero to installed](#3-step-by-step-from-zero-to-installed)
4. [Testing before a release](#4-testing-before-a-release)
5. [Updating an existing extension](#5-updating-an-existing-extension)
6. [Checklist](#6-checklist)
7. [Common mistakes and how CI reports them](#7-common-mistakes-and-how-ci-reports-them)
8. [Constraints and reference](#8-constraints-and-reference)
9. [Security](#security), including [migrating an existing extension](#migrating-an-existing-extension)

## 1. What OCT is

OCT adds a **Community Tools** section to the OpenShift Console. A cluster admin installs the storefront once; from then on, anyone allowed to can browse the catalog and install extensions from the console, with their own credentials.

| Piece | What it is | Where |
| --- | --- | --- |
| **Storefront** | The console plugin `oct-storefront`: the Community Tools hubs (Compute, Storage, Network, Management), one tile per catalog tool, and the installer. A small companion, `catalog-service`, fetches the public catalog and manifests for it. | This repository (`src/`, `catalog-service/`) |
| **Extension** | Your tool: its own console plugin (`oct-<name>`), in its own repository and namespace, optionally with a backend or companions (CRDs, more Deployments, RBAC). | Your repository |
| **Catalog** | One file per tool, [`catalog/tools/<id>.yaml`](../catalog/tools/): a `CommunityTool` that names the plugin, its route, its versions and what it needs. [`catalog/community.yaml`](../catalog/community.yaml) is generated from these files by `scripts/gen-catalog.py`; never edit it. | This repository |
| **Public catalog API** | `api.octools.net`. Maintainers seed it from `catalog/community.yaml` after a catalog pull request merges. Installed storefronts sync it about once an hour. | Maintainers |
| **Install manifests** | What Add applies: a **module-owned bundle**, `deploy/bundle.yaml`, that your repository publishes at its release tag and the catalog rows pin by sha256; for a new plugin-only tool without one, manifests the storefront generates; for older tools, a file compiled into the storefront (`catalog/deploy/oct-<name>.yaml`). | Your repository (or the storefront, for older tools) |
| **Review screen** | Before installing, the storefront derives a security profile from the exact manifests it is about to apply and shows it: privilege level, permissions with your reasons (`spec.security`), Routes, images, findings. | `src/utils/security-profile.ts` |
| **Backend security** | A backend behind the console proxy checks every caller's permissions with [`backend-security-kit`](../backend-security-kit/README.md). | This repository |
| **Cluster policy** | An optional admin ConfigMap that tunes what the storefront allows (levels, registries, Routes, digests, backend auth modes), and an optional admission policy pack. | [security-model.md](security-model.md), [security-guide.md](security-guide.md) |

```
 your repository (oct-<name>)              oct-storefront repository
 ────────────────────────────              ─────────────────────────
 plugin (+ backend) source                 catalog/tools/oct-<name>.yaml
 images <x.y.z>-ocp4.21 / 4.22 / 5.0       rows: image, gitRef, deployURL @ commit, deploySHA256
   (public, one build)                         │
 deploy/*.yaml                                 └─ scripts/gen-catalog.py ─► catalog/community.yaml
   └─ scripts/render-module-bundle.sh                                         ├─ compiled into the next storefront release
        └─► deploy/bundle.yaml                                                └─ seeded by maintainers ─► api.octools.net
            (every image pinned by digest)
 tag v<x.y.z> on the bundle's commit

 a cluster with the storefront
 ─────────────────────────────
 hourly sync of api.octools.net ─► tile ─► Add ─► fetch the bundle (catalog-service) ─► check its sha256
   ─► derive the security profile ─► cluster policy ─► review screen ─► apply as the signed-in user ─► enable the ConsolePlugin
 namespace oct-<name>: plugin Deployment (+ backend) ◄── console proxy (authorization: UserToken)
```

**How an install works.** Add (and Update, and Change version) picks the catalog row for the cluster's OpenShift minor, resolves its manifest (a row with `deploySHA256` installs exactly the file at its `deployURL`, after checking the sha), derives the security profile, evaluates the cluster policy and, when needed, shows the review screen. It then applies exactly what was reviewed, with the signed-in user's credentials, labels every object it creates `communitytools.io/extension: <id>`, records the install, and enables the ConsolePlugin last. It never waits for your pods: **Add can succeed while your plugin never becomes Ready**, and Open then shows a 404.

**How clusters see a release.** Each storefront release compiles the catalog it was built with (its **bundled catalog**). On a Community Tools page load, at most once an hour (**Check for updates** skips the wait), the storefront merges the public API's rows into its cache. A tool that is in the public API but not in the running storefront's bundled catalog is labelled **Public-only** and, under the default policy, always goes through the review screen; it becomes a bundled tool with the next storefront release.

## 2. Choosing a shape

| | Plugin-only | Plugin plus a backend | Plugin plus companions |
| --- | --- | --- | --- |
| What runs | The console plugin (static files served by nginx). Anything the page does, it does in the browser with the user's own permissions (console SDK). | Plus a service behind the console proxy that does what the browser can't: run Jobs, long tasks, talk to other services. | Plus CRDs, more Deployments, RBAC, PVCs. |
| Install manifests | A new tool: none, the storefront generates them (below), or its own module-owned bundle. The existing plugin-only tools release module-owned bundles ([below](#existing-plugin-only-tools)). | `deploy/*.yaml` in your repository, released as one module-owned bundle. | Same. |
| Repository | Anywhere public. | **In `github.com/openshift-community-tools`**: CI accepts module bundles only from the tool's repository there. | Same. |
| Catalog rows | `version`, `channel`, `openshift`, `image`, `gitRef` (plus the module-row fields if it publishes a bundle) | Plus `deployURL` (the bundle at the release commit), `deploySHA256`, `minStorefront: "1.7.0"` | Same. |
| `spec.security` | Optional, recommended (otherwise "Not declared") | Required | Required |
| Storefronts that can install it | Any | 1.7.0 and later; 1.8.0 and later verify the sha256 | Same |
| Typical level on the review screen | `plugin` | `namespaced` or higher | depends on the RBAC |

**Prefer the browser.** A page that creates or reads objects with the console SDK uses the user's own RBAC, needs no backend and stays at level `plugin` (declare objects it creates at runtime in `spec.security.privileged.runtimeCreates`). Add a backend only for work the browser can't do. A backend acts with its own ServiceAccount, so it must check every caller ([3.5](#35-a-backend-with-backend-security-kit)).

**What the storefront generates for a new plugin-only tool** (one with no manifest of its own and no file in `catalog/deploy/`; `generatePluginManifests` in `src/utils/apply-yaml.ts`): a Namespace named after `spec.consolePlugin`, a Deployment of the same name with one container named `plugin` running the row's image (non-root, no privilege escalation, all capabilities dropped, no ServiceAccount token, and a readiness probe: HTTPS GET `/plugin-manifest.json` on port 9443), a Service on port 9443 with the service CA's certificate in Secret `plugin-serving-cert`, a NetworkPolicy that admits only the console, and the ConsolePlugin (`basePath: /`). Your image must therefore serve the plugin over **HTTPS on port 9443**, with `plugin-manifest.json` at the root (the file the console loads first), the certificate at `/var/serving-cert/tls.crt` and `tls.key`, as a random non-root UID. [`oct-hello-world`](https://github.com/openshift-community-tools/oct-hello-world)'s `Containerfile` and `nginx.conf` do exactly that. The plugin pod is Ready only once it serves that file (storefront 1.9.2 and later; before, it showed Ready as soon as it ran), and an update keeps the old pod until the new one is Ready. There is no liveness probe: the storefront doesn't know your image, restarting one that doesn't serve fixes nothing, and a slow answer would turn into restarts. A tool installed with generated manifests gets the probe on its next Update or Change version, which generates them again ([section 5](#5-updating-an-existing-extension): the Deployment's `spec` is the new manifests'). The generated root filesystem stays writable (the storefront can't know where an unknown image writes); a tool that wants `readOnlyRootFilesystem` or anything else publishes its own module-owned bundle (which needs a repository in the organization, below).

**Not for new tools:** the older path, a bundle compiled into the storefront (`catalog/deploy/oct-<name>.yaml`, registered in `BUNDLED_DEPLOY`), needs a storefront release for every manifest change (and, for a tool with companions, for every release). Tools that used it keep their file, frozen once they move to module-owned bundles ([8.3](#83-plugin-only-module-owned-and-bundled-tools)).

### Where your repository lives, and who releases

- **Plugin-only tools** can live in any public repository, with their images in any public registry.
- **Tools with a backend or companions** are released from `github.com/openshift-community-tools/<repo>`, with their images in `quay.io/openshift-community-tools`: CI accepts module bundles only from the tool's own repository in the organization, and the rows always point there.
  1. **Develop and test in your own repository,** with images in a public registry of your own (`quay.io/<you>/...`), and `deploy/` pointing at them. Test with `render-module-bundle.sh --preview`, or install `deploy/` by hand on a test cluster ([section 4](#4-testing-before-a-release)).
  2. **When the tool is ready, [open an issue on oct-storefront](https://github.com/openshift-community-tools/oct-storefront/issues) asking for hosting.** A maintainer creates the repository in `openshift-community-tools` and gives you write access; push your history there (pushed commits keep their SHAs). A GitHub transfer also works if you want to keep issues and stars; a maintainer arranges the permission it needs. The maintainer also creates its Quay repositories under `quay.io/openshift-community-tools`.
  3. **The steps that need the organization's access** are done by a maintainer, or by you where you have been given it: merging into and pushing the `v*` tag to the organization's repository (write access), pushing release images to `quay.io/openshift-community-tools`, and merging the catalog pull request. You open the catalog pull request from your fork of oct-storefront.
  4. **Render the real bundle and tag only once the repository is in the organization,** since the rows always point at `github.com/openshift-community-tools/<repo>`. The first release there switches `deploy/` to the `quay.io/openshift-community-tools` images.

### Report an issue

Every tile has a **Report an issue** link (storefront 1.10.0 and later), so users can tell you about a problem in two clicks. It opens GitHub's new-issue page for the tool's repository, `spec.git`, with the title and body filled in: the tool, its installed version, the cluster's OpenShift version, the storefront version, and headings for what happened, what was expected and how to reproduce it. Nothing that names or locates the cluster is included, and nothing is sent until the user submits the issue on GitHub. A tool with `spec.upstream` reports to `spec.upstream.issues` instead (prefilled the same way when it is a GitHub `.../issues` URL, linked as it is otherwise).

- **`spec.git` is your GitHub repository's URL**, `https://github.com/<owner>/<repo>`, unless the tool sets `spec.upstream.issues`. `validate-catalog.sh` fails a tool that has nowhere to report issues.
- **Keep Issues turned on** in that repository (Settings → General → Features → Issues). CI can't check it: with Issues off the link opens a GitHub error page.
- **Read the reports.** Answer, label, or close them; the prefilled versions tell you which release and OpenShift minor to reproduce on.

### Packaged upstream projects

A project whose code stays in its author's repository can still be offered through OCT, as a **packaged upstream project**. The author keeps developing it where it is. A **packaging repository** in `openshift-community-tools` (named `oct-<name>`, like any tool) pins the upstream at a fixed commit (for example as a git submodule). It holds `deploy/`, rendered from the upstream's manifests with whatever OCT needs on top (the tool's own namespace, a NetworkPolicy, hardening), plus the draft catalog entry and module CI. It releases a module-owned bundle like any tool with a backend or companions ([3.7](#37-release-images-bundle-tag-catalog-pull-request)). The packaging repository follows every rule of this guide; only the plugin image is different.

- **`spec.upstream`** in the catalog entry names the project, with three required fields:
  - `git`: the upstream repository (https);
  - `author`: the name the tile shows as `by <author>`;
  - `issues`: where users report bugs (https); it is the tile's "Report an issue" link.

  `spec.git` stays the packaging repository. Point `spec.security.contact` at where vulnerabilities in the upstream code are reported. Tiles show the author and link only for catalog tools; for a tool someone pastes as an external tool, the review screen shows them as unverified.
- **Images.** The bundle may run the upstream's own public images, from any registry and with the upstream's release tags (`registry/repo:tag`, never `:latest`). As for every image ([3.3](#33-images)), they must pull anonymously; the render script pins them by digest, and CI checks every night that each tag still names its digest. Images the packaging repository builds itself follow the usual names.
- **The plugin image** is the image of the container named `plugin` in the Deployment named after `spec.consolePlugin`; it isn't found by an image name ending in the tool's id. Its tag needn't be `<semver>-ocp<minor>` or the release's version. Each row's `image` is that image as the bundle pins it, `registry/repo:tag@sha256:<digest>`, and the row's `version` is the packaging repository's release. Render with `--upstream`, and add `--plugin <spec.consolePlugin>` when the plugin Deployment isn't named after the tool; the script then prints the rows that way.
- **Everything else** is as for any module-owned tool: the packaging repository in the organization, rows at a commit with `deploySHA256`, the `v<version>` tag on that commit, `spec.security`, the module rules and module CI.
- **The cluster policy.** A cluster whose `allowedRegistries` lists only `quay.io/openshift-community-tools` can't install a tool that runs the upstream's images, and its review screen says which registry to allow ([8.5](#85-the-cluster-policy-and-your-tool)).

**Credit on a plugin-only tool.** A plugin-only tool may set `spec.upstream` too, as credit only: for example a plugin whose code and images stay in its author's own repository and registry, which a plugin-only tool may ([above](#where-your-repository-lives-and-who-releases)). Its tile then shows `by <author>` next to "Report an issue", which opens a new issue at `spec.upstream.issues`, and the review screen says "By <author>:" with the repository (storefront 1.9.2 and later; "Packaged from an upstream project by <author>" is for rows that bring their own manifest, and only those get the policy's note that the tool runs the upstream's images). Nothing else changes. Its rows are plain plugin-only rows, without `deployURL`, `deploySHA256` or `deployYAML` ([8.3](#83-plugin-only-module-owned-and-bundled-tools)), and their images follow the rules of every plugin-only row ([3.3](#33-images)): public, and named pinned by digest (the author's own release tag, recommended) or by the tag `<version>-ocp<minor>`. The image rules above (the upstream's own tag, pinned in the row, the plugin found by its container) apply only to module-owned rows. CI refuses a row of a tool with `spec.upstream` that is neither module-owned (`deployURL` and `deploySHA256`) nor plugin-only, and `spec.deployURL` or `spec.deployYAML` on such a tool. A tool whose rows bring their own manifest can't add plugin-only rows next to them either, unless the storefront has a file in `catalog/deploy/` for it: the storefront refuses those, and so does CI ([8.3](#83-plugin-only-module-owned-and-bundled-tools)). `spec.git` is the tool's repository; it may be the same as `spec.upstream.git`.

### Existing plugin-only tools

The plugin-only tools older than generated manifests (Hello World, Banner, Network Bond, Network Bridge, Network VLAN, Network DHCP and ODF Macvlans) each have a file compiled into the storefront, `catalog/deploy/oct-<name>.yaml`, registered in `BUNDLED_DEPLOY`. They now release **module-owned bundles** from their repositories in `openshift-community-tools`, like a tool with a backend ([3.7](#37-release-images-bundle-tag-catalog-pull-request)): Hello World from 1.0.1, Banner from 1.2.1, Network Bond from 0.4.1, Network Bridge from 1.3.1, Network VLAN from 1.2.1, Network DHCP from 1.3.0 and ODF Macvlans from 0.2.1. A manifest change ships with the tool's own release. Their files in `catalog/deploy/` are frozen at the last version that installs from them, for the older rows ([section 5](#5-updating-an-existing-extension)): don't bump or regenerate them. No catalog tool releases from a bundled file any more except Must-Gather, whose repository isn't in the organization.

## 3. Step by step: from zero to installed

The running example is `oct-example`, a plugin with a backend, in the Management hub. A plugin-only tool skips 3.4, 3.5 and the bundle steps of 3.7.

### 3.1 Create the repository

Copy [`oct-hello-world`](https://github.com/openshift-community-tools/oct-hello-world), the plugin scaffold (webpack, PatternFly 6, i18n, `Containerfile`, `nginx.conf`, `.dockerignore`, CI, `scripts/check-repo.sh`), into a new repository named `oct-<name>`, then add from [`docs/extension-template/`](extension-template/) the agent files and, for a backend, the starter and example manifests:

```
oct-example/
├── AGENTS.md                     docs/extension-template/AGENTS.md, placeholders filled in
├── README.md                     your own, replacing hello-world's (docs/extension-template/README.md says what it covers)
├── CONTRIBUTING.md               hello-world's, with Hello World and its names replaced by your tool's
├── SECURITY.md, LICENSE          hello-world's, unchanged (Apache-2.0)
├── .github/workflows/ci.yml      hello-world's (the yarn verify steps); add the Go job below if there is a backend/, and module CI if there is a deploy/
├── .github/pull_request_template.md   hello-world's, unchanged
├── .dockerignore                 hello-world's: keeps node_modules, dist and backend/ out of the plugin image
├── package.json                  name and consolePlugin.name: oct-example; version and consolePlugin.version: the release
├── console-extensions.json       console.page/route entries: the tool's pages
├── src/                          React + PatternFly 6; the community disclaimer on every page
│   └── utils/backend-api.ts      with a backend: docs/extension-template/src/utils/backend-api.ts (3.5)
├── locales/en/plugin__oct-example.json
├── Containerfile, nginx.conf, webpack.config.js, tsconfig.json
├── scripts/check-repo.sh, scripts/check-i18n.mjs
├── backend/                      only with a backend: docs/extension-template/backend/ (then drop go.mod's replace line, go mod tidy)
├── catalog/tools/oct-example.yaml   with a deploy/: a draft of the catalog entry (docs/extension-template/catalog/tools/), which module CI reads until the tool is in the catalog
└── deploy/                       with a backend or companions: docs/extension-template/deploy/
    ├── namespace.yaml, rbac.yaml, service.yaml, deployment.yaml, consoleplugin.yaml, networkpolicy.yaml
    └── bundle.yaml               generated at each release; never edited
```

Rename `oct-hello-world` (and the CSS prefix `hw-`) everywhere you keep it: `package.json`, `console-extensions.json`, the i18n file and `t()` namespace, `CONTRIBUTING.md`, the CI job names if any, and `deploy/install.yaml` if you keep a manual-install manifest. With a `backend/`, CI also checks the Go code; add a job like this to `.github/workflows/ci.yml`:

```yaml
  backend:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: backend
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-go@v5
        with:
          go-version-file: backend/go.mod
          cache-dependency-path: backend/go.sum
      - run: go vet ./...
      - run: go build ./...
```

With a `deploy/`, add **module CI** too ([4.1](#41-without-a-cluster)): the storefront's reusable workflow, which checks `deploy/` against your `spec.security` on every pull request, and the release bundle on every `v*` tag. Add `tags: ['v*']` under `push:` so it runs on tags, keep `permissions: contents: read`, and add the job:

```yaml
  module-bundle:
    uses: openshift-community-tools/oct-storefront/.github/workflows/module-bundle.yml@main
    with:
      tool: oct-example
      # sources: deploy/namespace.yaml deploy/rbac.yaml ...   only when the defaults don't fit (4.1)
```

Any tool may also keep a manifest for installing it by hand on a test cluster, as `oct-hello-world` does with `deploy/install.yaml` (`oc apply -f deploy/install.yaml`, then enable the plugin). The storefront doesn't read it; keep it in step with what the storefront installs, and leave it out of the bundle's file list.

**Naming.** Everything is `oct-<name>`, lowercase letters, digits and dashes:

| What | Value |
| --- | --- |
| Repository, `package.json` `consolePlugin.name`, ConsolePlugin, namespace | `oct-example` |
| Catalog file, `metadata.name`, `spec.consolePlugin` | `catalog/tools/oct-example.yaml`, `oct-example`, `oct-example` |
| Plugin Deployment, its container | `oct-example`, container `plugin` |
| Plugin image | `quay.io/openshift-community-tools/oct-example:<semver>-ocp<minor>` (the repository name is the tool id; a plugin-only tool may use any public registry, and while developing you use your own; a packaged upstream project runs the upstream's image, [section 2](#packaged-upstream-projects)) |
| Companion images | `quay.io/openshift-community-tools/oct-example-<part>:<semver>-ocp<minor>`, e.g. `oct-example-backend` |
| i18n namespace | `plugin__oct-example` |
| Backend proxy path (from the plugin) | `/api/proxy/plugin/oct-example/<alias>/...` |
| Git release tags | `v<semver>`, e.g. `v0.1.0` |

**`spec.consolePlugin` is exactly `package.json` `consolePlugin.name`**, the name in the built `plugin-manifest.json`. The console refuses a ConsolePlugin whose manifest names another plugin ("not allowed to be loaded"), and `validate-catalog.sh` reads the manifest from your image to check it. A plugin-only tool that keeps its author's plugin name, for example `resource-relationships`, sets `spec.consolePlugin` to that name; `metadata.name` is still `oct-<name>`.

**Never rename a released plugin.** Storefronts find an installed tool by its ConsolePlugin name, so a renamed plugin is a new tool: the tile offers Add instead of Update, and Add leaves the old ConsolePlugin enabled. The console can't load the old one and keeps showing its update banner until an admin removes it ([the guide's fix](https://octools.net/guide/#console-keeps-offering-an-update)).

### 3.2 The plugin, its routes and `spec.href`

- **Routes only.** Register your pages as `console.page/route` extensions in `console-extensions.json`, under `/community-tools/<category>/<short-name>`: `<category>` is the tool's `spec.category` (`compute`, `storage`, `network` or `management`), and `<short-name>` is free, usually the id without `oct-` (`/community-tools/management/hello-world`) but shorter is fine (Storage Bench: `/community-tools/storage/bench`). Never register the Community Tools navigation section or the hub routes: the storefront owns them.
- **`spec.href`** in your catalog entry must be one of those paths. The tile's **Open** button navigates there; a path your plugin doesn't register opens a 404.
- **PatternFly 6**, imported from `@patternfly/react-core`; never import PatternFly CSS (the console provides it). Prefix your own CSS classes with a short tool prefix.
- **Translations:** every string through `t()` with the `plugin__oct-<name>` namespace.
- **Disclaimer:** show "Community project. Not officially supported by Red Hat." on every page (`CommunityDisclaimer` in the scaffold), and never describe the tool as Red Hat software.
- **Navigation** inside the console: `useNavigate` from `react-router-dom-v5-compat` (the scaffold has it), never `window.location`, which reloads the whole console.
- **`consolePlugin.dependencies` in `package.json`:** keep `"@console/pluginAPI": "*"`, as `oct-hello-world` does. A narrower range must accept every OpenShift minor your rows list: the console resolves `@console/pluginAPI` as the **cluster** version, 5.0.x on OpenShift 5.0 (not 4.23), and refuses the plugin otherwise ("Custom dependency @console/pluginAPI not met"). `>=4.22.0-0 <4.23.0-0` excludes 5.0; `>=4.22.0-0 <5.1.0-0` covers 4.22 and 5.0. `validate-catalog.sh` checks the range in your image.
- `yarn verify` (type check, translation keys, repository rules, build) passes.

### 3.3 Images

- **Public.** Every image a cluster pulls (plugin, backend, companions, and images your backend starts at runtime) must pull anonymously: Add has no pull secret. A private or missing tag installs a plugin that never becomes Ready. Check from a machine that isn't logged in: `skopeo inspect --no-creds docker://<image>`.
- **GitHub Container Registry.** A plugin-only tool may publish from its own repository with `GITHUB_TOKEN`. Make the package public once (Package settings → Change visibility), and under **Manage Actions access** give the repository the **Write** role. Without it a tag-triggered publish fails with `denied`; that happens when the package was first pushed another way, for example by hand.
- **A plugin-only tool names its own release, pinned** (the standard for plugin-only tools; every storefront since 1.2.5 installs it). Its catalog row names the image as `registry/repo:tag@sha256:<digest>`: the author's normal release tag (`v1.0.9`, never `latest`) and the digest it names (`skopeo inspect --no-creds --format '{{.Digest}}' docker://registry/repo:tag`). One row lists every OpenShift minor that build supports, `openshift: ["4.22", "5.0"]`, so the author publishes no OCT-specific tags, and a new OpenShift minor needs a catalog change only. What the build supports is its own `@console/pluginAPI` range ([3.2](#32-the-plugin-its-routes-and-spechref)): `validate-catalog.sh` checks it for every minor the row lists, and fails when the tag no longer names the pinned digest, so never move a release tag. A build that needs different code per minor (a console that changed React or PatternFly) is another row, pinned to that build.
- **Tag `<semver>-ocp<major.minor>`** for the images of a tool with a backend or companions, and for a plugin-only tool that doesn't pin, for example `0.1.0-ocp4.22`. Not `ocp4.22-0.1.0`, not bare `:0.1.0` or `:4.22` (extra aliases are fine, but never as the catalog image), never `:latest`, and always name the registry (`quay.io/...`).
- **Every OpenShift minor the tool supports, from one build.** Publish `-ocp4.21`, `-ocp4.22` and `-ocp5.0` for every image, as tags of the same digest. A module-owned bundle serves all its minors, so `render-module-bundle.sh` refuses two different builds. A tool that supports only some minors (`spec.minOpenShift` or `spec.maxOpenShift`, [8.2](#82-openshift-minors)) publishes only those tags. (A plugin-only tool may publish different builds per minor if its code must differ, for example a new console API.)

  ```bash
  # the plugin, from the repository root
  podman build -t quay.io/openshift-community-tools/oct-example:0.1.0-ocp4.22 -f Containerfile .
  podman push quay.io/openshift-community-tools/oct-example:0.1.0-ocp4.22
  skopeo copy --all --preserve-digests docker://quay.io/openshift-community-tools/oct-example:0.1.0-ocp4.22 docker://quay.io/openshift-community-tools/oct-example:0.1.0-ocp4.21
  # the backend, with backend/ as the build context
  podman build -t quay.io/openshift-community-tools/oct-example-backend:0.1.0-ocp4.22 -f backend/Containerfile backend/
  podman push quay.io/openshift-community-tools/oct-example-backend:0.1.0-ocp4.22
  skopeo copy --all --preserve-digests docker://quay.io/openshift-community-tools/oct-example-backend:0.1.0-ocp4.22 docker://quay.io/openshift-community-tools/oct-example-backend:0.1.0-ocp4.21
  ```

  Pushing to `quay.io/openshift-community-tools` needs access to the organization's Quay repositories ([section 2](#where-your-repository-lives-and-who-releases)). While developing, build and push the same way to a public repository of your own (`quay.io/<you>/...`).

- **Never overwrite a published tag**, including for a fix: publish a new version. Nodes keep the image they pulled (`IfNotPresent`), and CI checks that every pinned tag still resolves to its digest.
- Companion images may share the plugin's version (simplest) or keep their own; either way list them in your `AGENTS.md` under "Companion images".
- Pinning the base images in your `Containerfile` by digest is recommended for releases, but not required: tags such as `nginx:1.27-alpine` (the scaffold's) are fine. What clusters run is pinned anyway: the release bundle pins your images by digest.

### 3.4 Write `deploy/`: manifests the storefront can apply

Start from [`docs/extension-template/deploy/`](extension-template/deploy/), which derives as level `namespaced` with no findings. The storefront's apply engine (`src/utils/apply-yaml.ts`) has rules your manifests must follow:

- **Supported kinds only:** Namespace, ServiceAccount, Secret, ConfigMap, PersistentVolumeClaim, Service, Route, Deployment, ConsolePlugin, Role, RoleBinding, ClusterRole, ClusterRoleBinding, CustomResourceDefinition, NetworkPolicy (storefront 1.6.0 and later), and MutatingWebhookConfiguration, ValidatingWebhookConfiguration, ValidatingAdmissionPolicy and ValidatingAdmissionPolicyBinding (storefront 1.9.0 and later, only for the bundle's own CRDs: next item). That is `KIND_MODELS` in `src/utils/k8s-models.ts`. No Jobs, CronJobs, DaemonSets, StatefulSets or SCCs: a bundle with any other kind is refused before anything is applied. Create Jobs and the like at runtime from your backend. Rows whose bundle has a kind newer than 1.7.0 need that release as `minStorefront`; the render script prints it.
- **CRDs in a group of your own, and only yours.** A CRD's schema is shared by every client of its API: replacing it can loosen its validation, or prune fields from every object stored in it. So the storefront never applies a bundle CRD that would redefine an API someone else installed (one rule, `src/utils/crd-rules.ts`):
  - no CRD in a **reserved** API group, whether or not anything checks it: a group equal to, or ending in `.` and, one of these (`RESERVED_API_GROUPS` in `src/utils/admission.ts`; both `spec.group` and the group in the CRD's name count):
    - Kubernetes and its SIGs: `k8s.io`, `kubernetes.io`, `x-k8s.io`, `k8s-sigs.io`. Projects in those groups, such as Kueue, JobSet, the Gateway API or Cluster API, come to OpenShift through OperatorHub, not as OCT tools;
    - OpenShift, Red Hat, the operator framework and CoreOS components: `openshift.io`, `redhat.com`, `coreos.com`, `operatorframework.io`;
    - virtualization, bare metal and networking: `kubevirt.io`, `metal3.io`, `cncf.io`, `ovn.org`, `nmstate.io`, `metallb.io`;
    - storage, backup and migration: `rook.io`, `ceph.io`, `noobaa.io`, `objectbucket.io`, `topolvm.io`, `velero.io`, `konveyor.io`, `volsync.backube`;
    - service mesh, observability and connectivity: `istio.io`, `maistra.io`, `sailoperator.io`, `kiali.io`, `jaegertracing.io`, `opentelemetry.io`, `loki.grafana.com`, `tempo.grafana.com`, `rhobs`, `perses.dev`, `kuadrant.io`, `submariner.io`;
    - serverless, pipelines, builds, GitOps and developer tools: `knative.dev`, `keda.sh`, `tekton.dev`, `shipwright.io`, `argoproj.io`, `devfile.io`, `org.eclipse.che`;
    - security, policy and node health: `cert-manager.io`, `external-secrets.io`, `stackrox.io`, `gatekeeper.sh`, `medik8s.io`;
    - cluster management and automation: `open-cluster-management.io`, `ansible.com`;
    - AI and data services: `opendatahub.io`, `kserve.io`, `kubeflow.org`, `ray.io`, `codeflare.dev`, `strimzi.io`, `keycloak.org`, `infinispan.org`;
    - the storefront: `communitytools.io`.

    These belong to Kubernetes, OpenShift and the operators OpenShift ships or offers through OperatorHub, and the storefront; copying one of their CRDs into a bundle doesn't make it yours. The storefront refuses the whole bundle before applying anything, module CI and catalog CI fail it, and the profile rates it `privileged` (`crd-reserved-group`). Give your CRDs a group of your own, such as `<tool>.<your domain>`;
  - a CRD of the bundle that already exists on the cluster must be labelled `communitytools.io/extension=<id>` (the storefront labels every CRD it creates). One labelled for another tool, or not labelled at all, is refused before anything is applied, on Add and on Update, also when your tool is already installed. The refusal says nothing on the cluster shows the CRD is the tool's, and gives the `oc label crd` command for one case only: the admin installed that CRD for this very tool (by hand from `deploy/`, say, before adding the tool through the storefront) and has checked it belongs to the tool. Otherwise your CRDs need a group of their own. The one exception is the two CRDs storefronts before 1.6.0 created for Shift-on-Shift without the label (a fixed list): the installed catalog tool adopts them when they carry `app.kubernetes.io/part-of: oct-shift-on-shift-virt`, and the review screen lists them.

  This covers the CRDs the storefront applies from the bundle. RBAC that lets your backend create or change CustomResourceDefinitions at runtime (`apiextensions.k8s.io`, `customresourcedefinitions`, any write verb, cluster-wide) could redefine any API; the profile rates it `privileged` (`rbac-cluster-crd-write`) and the review shows it. Don't ask for it. Storefronts before 1.9.1 check neither rule: they take over an existing CRD. CI applies the reserved groups to every release.
- **Admission objects check only your own CRDs.** A tool may guard its own custom resources with webhooks or a ValidatingAdmissionPolicy, and nothing else. The storefront refuses the whole bundle before applying anything, and module CI and catalog CI fail it (one rule, `src/utils/admission.ts`), unless:
  - every webhook rule (`webhooks[].rules[]`) and every policy rule (`spec.matchConstraints.resourceRules[]`) names its `apiGroups` and `resources` without `*`, and each of them is a CustomResourceDefinition in the same bundle (its `spec.group` and `spec.names.plural`; `<plural>/status` and other subresources count as their resource). So no pods, Secrets, `""` or `apps`, and no other tool's resources in a shared group;
  - none of those groups is **reserved** (previous item);
  - each CRD they check (or take parameters from) is the tool's on the cluster: either it doesn't exist yet, or it is labelled `communitytools.io/extension=<id>`, without the exception for CRDs created before the label (previous item). The storefront checks this before applying anything, so a bundle can't adopt a CRD someone else installed and then check its resources;
  - every webhook calls `clientConfig.service` (never `url`): a Service in the bundle, in a namespace the bundle creates, of type ClusterIP with a `selector` for your pods (not ExternalName, NodePort or LoadBalancer, and not selectorless, whose endpoints could be anywhere). It sets `sideEffects: None` (or `NoneOnDryRun`);
  - a policy's `paramKind` is one of the bundle's CRDs (not in a reserved group), or a ConfigMap (a policy's messages can show parameter values);
  - every ValidatingAdmissionPolicyBinding's `policyName` is a policy in the bundle, and its `paramRef.namespace`, if set, is a namespace the bundle creates; it must be set for ConfigMap parameters, which would otherwise come from each request's namespace;
  - no admission object takes a name of the storefront's admission policy pack (`oct-no-broad-role-bindings`, `oct-scc-role-bindings`, `oct-image-rules`, `oct-route-approval`, `oct-scc-changes`, `oct-protect-security-config`), and none of the same name already exists on the cluster unless it is labelled as this tool's: a tool never takes over an existing one.

  **CRD conversion webhooks** follow the same rules: `spec.conversion.webhook.clientConfig` names a ClusterIP Service of the bundle with a selector, never a `url`, and the CRD must be the tool's on the cluster.

  They derive level `cluster-write` (finding `admission-own-groups`, an info), and the review screen lists each one under **Admission checks**. For the serving certificate, annotate the webhook's Service with `service.beta.openshift.io/serving-cert-secret-name`, and the webhook configuration (or the CRD, for a conversion webhook) with `service.beta.openshift.io/inject-cabundle: "true"` without setting `caBundle`; updates keep the CA bundle OpenShift injects ([section 5](#5-updating-an-existing-extension)). A webhook with `failurePolicy: Fail` refuses writes to your resources while its backend is down, deletions included if it intercepts them, and that can hold up the deletion of a namespace with such resources: intercept only the operations you need.
- **Every object has a fixed `metadata.name`**; `generateName` is refused.
- **Nothing in a namespace a cluster may lack.** Put the tool's objects in its own namespace, which the bundle creates. Before applying anything, the storefront refuses a bundle with objects in a namespace that neither the bundle creates nor the cluster has, so for example a Role in `openshift-storage` makes the tool uninstallable on every cluster without ODF. Other namespaces are fine only when every cluster that can use the tool has them:
  - platform namespaces that always exist, such as `openshift`, when the tool needs them;
  - an operator's namespace only when the tool requires that operator anyway: Windows Builder needs OpenShift Virtualization, and its bundle has Roles in `openshift-virtualization-os-images`;
  - otherwise **grant access at runtime with the caller's token.** Ship the rules as a ClusterRole in the bundle (not bound there). At first use the backend checks its own access with SelfSubjectAccessReviews and, when a rule is missing, creates the RoleBinding in that namespace with the caller's token (`auth.UserToken`), which the API server allows only for someone who may grant those rules there, typically a cluster admin; it explains what is missing otherwise. Label the binding, give it an owner reference to the tool's Namespace so it goes away with it, and declare it in `spec.security.privileged.runtimeCreates` with its cleanup. Bare Metal Hosts does this for its image namespaces (`grantImageAccess` in `discovery-service/imagecache.go` of `oct-baremetal`), and Storage Bench for the Ceph namespace from 0.2.2, so it installs on clusters without ODF (`benchmark-runner/access.go` of `oct-storage-bench`). The review rates the unbound ClusterRole as cluster-wide (`rbac-unbound-clusterrole`).

  Objects in namespaces the bundle doesn't create raise the level (`cluster-write`, or `privileged` in `openshift`, `openshift-*`, `kube-*` and `default`, where only a Role, or a RoleBinding for the bundle's own ServiceAccounts, is judged by its rules alone); anything in `oct-storefront` is always `privileged`. Module CI ([4.1](#41-without-a-cluster)) fails an object in a namespace the manifests don't create, other than `default`, `kube-system`, `kube-public`, `openshift`, `openshift-config` and `openshift-config-managed`; name an operator's namespace the tool requires in the workflow's `allow-namespaces` input.
- **Order doesn't matter, completeness does.** The engine sorts objects by kind (CRDs, Namespaces, ServiceAccounts, Secrets, ConfigMaps, RBAC, PVCs, Services, Routes, NetworkPolicies, Deployments, then the ConsolePlugin), so PVCs and ConfigMaps exist before the Deployments that mount them. Every volume, PVC, ConfigMap and Service a pod needs must be in the bundle; a pod that mounts a missing PVC stays Pending.
- **No hardcoded StorageClass.** Omit `storageClassName` on PVCs so the cluster default is used. Optional: the PVC annotation `communitytools.io/storage-class` or the tool's `spec.storageClassName` suggests one. (Add shows a StorageClass picker only when it can read the manifest without fetching it, as for a bundled file; a module bundle's PVCs get `spec.storageClassName`, else the annotation's class, else the cluster default.) A PVC is never changed after it is created.
- **No Secrets with data** (CI fails). Reference a Secret the admin creates, or create it at runtime.
- **List admin-tunable env vars in `communitytools.io/preserve-env`** on their Deployment (`"NAME1,NAME2"`): an update keeps the cluster's value for those, and takes the bundle's value for every other env var the bundle defines. **Every Deployment that sets `AUTH_MODE` lists it** (CI fails otherwise), and sets it as an env var, not from a ConfigMap the bundle ships. Don't list values a release must be able to change, such as images.
- **A binding's `roleRef` can never change.** Kubernetes forbids it; an update skips such a binding and logs it. To bind another role, add a binding with a new name.
- **A Deployment's `spec.selector` can never change.** The storefront refuses the whole update before writing anything and tells the user to delete the Deployment. Choose the labels once.
- **The plugin Deployment** is named after the plugin and its container is named `plugin`: that is how the storefront finds the plugin image (and CI checks it against the catalog row).
- **Images** stay as `repo:tag` in `deploy/`; the render script pins them by digest. No `image.openshift.io/triggers` annotation (it would replace the pinned images).
- **Harden every container:** `runAsNonRoot`, `allowPrivilegeEscalation: false`, `capabilities: { drop: [ALL] }`, `seccompProfile: RuntimeDefault`, `readOnlyRootFilesystem: true` with an emptyDir for every path the process writes (nginx needs `/tmp` and `/var/cache/nginx`), and `automountServiceAccountToken: false` on pods that don't call the API (the plugin never does).
- **Keep it under 2 MiB**, valid UTF-8 (catalog-service won't fetch more).
- **No environment-specific values** anywhere: no StorageClass, network, hostname, node name or cluster URL ([8.6](#86-no-environment-hardcoding)).

The parts that make a backend safe, from the template (abridged):

```yaml
# deploy/deployment.yaml: the backend
apiVersion: apps/v1
kind: Deployment
metadata:
  name: oct-example-backend
  namespace: oct-example
  annotations:
    communitytools.io/preserve-env: "AUTH_MODE"   # an update keeps the admin's choice
spec:
  selector:
    matchLabels: { app: oct-example-backend }     # never changes after the first release
  template:
    metadata:
      labels: { app: oct-example-backend }
    spec:
      serviceAccountName: oct-example-backend
      containers:
        - name: backend
          image: quay.io/openshift-community-tools/oct-example-backend:0.1.0-ocp4.22   # a tag; pinned at render
          env:
            - { name: AUTH_MODE, value: enforce }  # new backends ship enforce
          ports: [{ containerPort: 9443 }, { containerPort: 8080 }]  # HTTPS API, plain health
---
# deploy/consoleplugin.yaml: the console proxy forwards the user's token
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata:
  name: oct-example
spec:
  displayName: Example (Community Tools)
  backend:
    type: Service
    service: { name: oct-example, namespace: oct-example, port: 9443, basePath: / }
  proxy:
    - alias: backend
      authorization: UserToken
      endpoint:
        type: Service
        service: { name: oct-example-backend, namespace: oct-example, port: 9443 }
---
# deploy/networkpolicy.yaml: only the console reaches the API port, the kubelet the health port
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: oct-example-backend-console-only
  namespace: oct-example
spec:
  podSelector:
    matchLabels: { app: oct-example-backend }
  policyTypes: [Ingress]
  ingress:
    - from: [{ namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: openshift-console } } }]
      ports: [{ protocol: TCP, port: 9443 }]
    - from: [{ namespaceSelector: { matchLabels: { policy-group.network.openshift.io/host-network: "" } } }]
      ports: [{ protocol: TCP, port: 8080 }]
```

The rendered bundle is the same manifests joined into one file under a generated header, with every image pinned:

```yaml
# Generated by oct-storefront scripts/render-module-bundle.sh for oct-example 0.1.0 from deploy/namespace.yaml, ... Do not edit: images are pinned by digest.
...
          image: quay.io/openshift-community-tools/oct-example:0.1.0-ocp4.22@sha256:<digest>
```

### 3.5 A backend with backend-security-kit

The console sends requests from your plugin straight to your backend through the ConsolePlugin proxy. Your backend acts with its own ServiceAccount, so without a check anyone who can open the console could use its permissions. [`backend-security-kit`](../backend-security-kit/README.md) makes it check the caller's permissions on every request with a SelfSubjectAccessReview made with the caller's own token. Start from [`docs/extension-template/backend/`](extension-template/backend/) and read the kit's README. After copying `backend/`, delete the `replace` line in its `go.mod` (it points the template at the kit in this repository) and run `go mod tidy`, which downloads the kit version `go.mod` requires.

```bash
go get github.com/openshift-community-tools/oct-storefront/backend-security-kit@v0.3.0
```

**The route table** is the backend's permission model: one entry per route, with what the caller must be allowed to do, in RBAC terms. Require what the user would need to do the same with `oc`.

```go
// The tool's own namespace: POD_NAMESPACE (Downward API, set in deploy/deployment.yaml),
// else the catalog id, which is also the namespace's name.
namespace := os.Getenv("POD_NAMESPACE")
if namespace == "" {
    namespace = "oct-example"
}
policy := auth.NewPolicySourceContext(ctx, client, 0, log) // the admin's authMode override
go policy.Run(ctx)

authz, err := auth.New(auth.Options{
    Extension: "oct-example",      // the catalog id: the policy override key
    Mode:      auth.ModeFromEnv(), // AUTH_MODE, for reads only
    Client:    client,
    Policy:    policy,
    Logger:    log,
}, []auth.Route{
    // A read in the tool's own namespace: in audit mode a failed check is only logged.
    {Pattern: "GET /api/v1/jobs", Handler: listJobs, Checks: []auth.Check{
        {Verb: "list", Group: "batch", Resource: "jobs", Namespace: auth.Fixed(namespace)},
    }},
    // A write: enforced in every mode.
    {Pattern: "DELETE /api/v1/jobs/{name}", Handler: deleteJob, Checks: []auth.Check{
        {Verb: "delete", Group: "batch", Resource: "jobs", Namespace: auth.Fixed(namespace), Name: auth.PathValue("name")},
    }},
    // Hands out a credential, from a namespace the caller names: Sensitive, so enforced
    // in every mode like a write.
    {Pattern: "GET /api/v1/kubeconfig/{ns}/{name}", Handler: kubeconfig, Sensitive: true, Checks: []auth.Check{
        {Verb: "get", Resource: "secrets", Namespace: auth.PathValue("ns"), Name: auth.PathValue("name")},
    }},
    // Must work without a user (for example a file a node fetches): Public, no checks.
    {Pattern: "GET /images/{file}", Handler: images, Public: true},
})
// serve authz.Handler() with server.Run (HTTPS :9443 with the serving certificate, health on :8080)
```

- **Every pattern names its method**; a route without checks must be marked `Public` (only GET or HEAD unless `PublicWrites`); a route can't be both `Public` and `Sensitive`. `auth.New` refuses a table that breaks these.
- **Where a check's namespace and name come from:** `auth.Fixed(value)` for a value the backend chooses, such as its own namespace; `auth.PathValue(name)` for a `{wildcard}` of the pattern; `auth.Query(name)` and `auth.JSONField(name, default)` for a query parameter or a JSON body field (both fail closed on ambiguous input). A nil `Namespace` is a cluster-wide check.
- **The backend's own namespace** comes from `POD_NAMESPACE`, which the template's Deployment sets from the Downward API (`fieldRef: metadata.namespace`), with the catalog id as the fallback (the bundle names the namespace after the plugin). Bare Metal Hosts and Windows Builder do the same.
- **Writes are always enforced** (every method except GET and HEAD), and so are `Sensitive` routes: mark every route that hands out secrets or credentials, and every websocket, exec or streaming endpoint. Writes and `Sensitive` routes always need a valid user token; a read without one is refused too, except in `off` mode, and in `audit` mode a read is served when the API server can't be reached. `Public` routes aren't checked at all. **GET and HEAD handlers must never change anything.**
- **`AUTH_MODE` decides only what happens to reads:** `enforce` refuses them (403); `audit` serves them and logs "would be denied"; `off` (local development only) skips read checks. Unset or invalid means `audit`. **New backends ship `AUTH_MODE=enforce`**, set explicitly; an existing backend adopting the kit ships `audit` and stays there until a cluster admin switches it in the cluster policy (`backends.<id>.authMode`). Backends read that override at start and about every minute.
- **Act as the caller:** call the API with `client.DoAsUser(ctx, method, path, auth.UserToken(r.Context()), body, out)`. It marshals `body` (a struct or map) to JSON and decodes the answer into `out`; put query parameters in `path`, URL-encoded, for example `path + "?labelSelector=" + url.QueryEscape("app.kubernetes.io/managed-by=oct-example")` to list only the tool's own objects. It returns `kubeclient.ErrNoUserToken` when there is no token and never falls back to the ServiceAccount; answer 401. Use `DoAsServiceAccount` only after the check, for what the caller can't do directly, and record who asked (annotation `communitytools.io/requested-by`).
- **Tokens:** the kit removes the `Authorization` header before your handler runs. Never log or store a user's token, and send it only to the cluster's Kubernetes API.
- **Validate** every caller-supplied namespace, name, path and argument with the kit's `validate` package (`validate.Namespace` also refuses platform namespaces). Never build a shell command from request values.
- **Manifests:** the Service carries `service.beta.openshift.io/serving-cert-secret-name` and the pod mounts that Secret at `/var/serving-cert`; probes use `/healthz` and `/readyz` on port 8080; the ConsolePlugin proxy sets `authorization: UserToken` (without it the review shows `proxy-no-user-token` and the kit answers 401); a NetworkPolicy admits only the console to the API port and the kubelet to the health port (without one the review shows `backend-no-networkpolicy`); `AUTH_MODE` is in `communitytools.io/preserve-env`.
- **RBAC** for the ServiceAccount covers only background work, as a Role in your namespace where possible. The kit itself needs none (everyone may read the policy ConfigMap).
- **Declare it:** `spec.security.backend: { services: [oct-example-backend], auth: ssar, authModeDefault: enforce }`.
- **Test as a non-admin user** ([4.4](#44-test-it-like-a-user)).

#### Calling your backend from the plugin

The plugin reaches the backend through the console at `/api/proxy/plugin/<plugin id>/<alias>/<path>`; the alias is the ConsolePlugin's proxy alias (`backend` in the template), and the console adds the user's token. Call it with the console SDK's `consoleFetchJSON` and its `.post`, `.put`, `.patch` and `.delete`:

```ts
import { consoleFetchJSON } from '@openshift-console/dynamic-plugin-sdk';

const BACKEND = '/api/proxy/plugin/oct-example/backend';
const jobs = await consoleFetchJSON(`${BACKEND}/api/v1/jobs`);                       // GET
await consoleFetchJSON.delete(`${BACKEND}/api/v1/jobs/${encodeURIComponent(name)}`);  // a write
await consoleFetchJSON.post(`${BACKEND}/api/v1/notes`, { title, text });               // a write with a JSON body
```

These send the console's CSRF header (`X-CSRFToken`, from the `csrf-token` cookie) with every request. The console proxy refuses a write without it with 403 "invalid CSRFToken", so a plain `fetch()` POST fails. The lower-level `consoleFetch` sends it too, since it goes through the console's own fetch (Storage Bench's POST and DELETE calls use it); only a plain `fetch()` write must add the header itself. Nothing short of a cluster catches a missing header, so try every write on a test cluster ([4.4](#44-test-it-like-a-user)). [`docs/extension-template/src/utils/backend-api.ts`](extension-template/src/utils/backend-api.ts) is a copyable version.

### 3.6 Declare `spec.security`

`spec.security` in your catalog entry says what the tool needs and why. The review screen shows each reason next to the permission it explains. It is optional for plugin-only tools (they show "Not declared"), and **required for tools with module-owned rows**.

| Field | What to put there |
| --- | --- |
| `schema` | `1` |
| `level` | `plugin`, `namespaced`, `cluster-read`, `cluster-write` or `privileged`: at least what the bundle derives (below) |
| `summary` | One sentence a cluster admin reads before installing |
| `contact` | Where to report vulnerabilities, e.g. your repository's security advisories URL |
| `backend` | `services` (behind the proxy), `auth: ssar`, `authModeDefault`, `publicPaths` |
| `network` | `ingress` (`console-only`, `route`, `node`), `networkPolicy`, `routes` (`name`, `paths`, `why`: every Route in the bundle), `egress` (`host`, `why`) |
| `rbac.rules` | Every rule the bundle grants (`apiGroups`, `resources`, `verbs`, optional `resourceNames`), each with a `why`. Subresources count separately, as in RBAC: `pods` doesn't cover `pods/exec` or `pods/log` |
| `privileged` | `scc` (SCC names), `hostAccess` (as the review shows them: `hostNetwork`, `hostPID`, `hostPath /var/lib/x`, `capability NET_ADMIN`, `privileged container <name>`), `runtimeCreates` (objects the tool creates at runtime: `kind`, `name`, `cleanup`, `why`) |
| `secrets` | `access` (`none`, `namespaced`, `cluster`) and `why` |
| `supplyChain` | `digestPinned`, `signed` (`none`, `cosign`) |

A full example is [`extension-template/catalog/tools/oct-example.yaml`](extension-template/catalog/tools/oct-example.yaml); the parser is `src/utils/security-spec.ts`.

**`privileged.runtimeCreates`** lists what the tool creates at runtime that its namespace doesn't contain: objects in other namespaces, cluster-scoped objects (a Namespace, an SCC, a NodeNetworkConfigurationPolicy) and RBAC grants (a RoleBinding the backend creates with the caller's token, [3.4](#34-write-deploy-manifests-the-storefront-can-apply)). Shift-on-Shift (a Namespace per nested cluster), Bare Metal Hosts (its RoleBinding in each image namespace), Storage Bench (its RoleBinding, and each RADOS run's pool, Job and Secret in the Ceph namespace) and Windows Builder (the golden disk and Template it leaves in platform namespaces) are examples. Objects the tool creates in its own namespace (user data such as ConfigMaps, Jobs and PVCs) need no entry: they go away with the namespace. Each entry has a `kind` and a `name`, both required (CI's parser drops an entry without them), plus `cleanup` (how they are removed) and `why`. `name` is free text, so describe generated names in words, as Shift-on-Shift does: `{ kind: Namespace, name: "per nested cluster", cleanup: "Deleted with the nested cluster (only namespaces it created).", why: "Isolates each nested cluster." }`. Quote `name`, `cleanup` and `why` when they contain a comma or a colon: in a flow mapping (`{ ... }`) a comma ends the value, and the rest becomes a stray key. The review screen shows each entry; CI doesn't compare them with the code, so keep them true by hand.

**Declare → Derive → Decide.** The declaration is intent; the storefront and CI derive the real profile from the manifests with the same code (`src/utils/security-profile.ts`), and that is what the policy and the review judge. A declaration never relaxes a rule. Level by level, in short: `plugin` is the plugin's own objects; `namespaced` adds a ServiceAccount, Role, RoleBinding, PVC or Secret in its own namespace; `cluster-read` adds CRDs or cluster-wide read-only RBAC (not Secrets); `cluster-write` adds cluster-wide writes, objects in namespaces the bundle doesn't create, or admission objects for the bundle's own CRDs; `privileged` covers SCCs, host access, wildcards, escalate/bind/impersonate, cluster-wide Secret reads or exec, admission or CRD writes, writes in platform namespaces and more. The full table and the finding ids are in [security-model.md](security-model.md).

**What CI does with it** (`yarn security-check --strict`, [`scripts/security-check.ts`](../scripts/security-check.ts)): it derives every bundle's profile and fails when

- `level` is lower than the derived level, or a Route isn't listed in `network.routes`;
- the bundle has a finding that isn't in [`catalog/security-baseline.json`](../catalog/security-baseline.json). The baseline holds the known findings of older tools and only shrinks: a new tool should have none. Fix the finding, or accept it with `yarn security-check --update-baseline` and say why in the pull request (it rewrites the whole file, and may add entries for other tools' releases that inherited theirs: commit only your tool's lines);
- a baseline entry was fixed but is still listed (run `--update-baseline` and commit only the removals);
- the bundle changed since its declaration was last reviewed (**declaration drift**). [`catalog/declaration-review.json`](../catalog/declaration-review.json) keeps a fingerprint of each reviewed bundle that ignores image tags, digests and version labels; anything else (RBAC, CRD fields, new objects, ports) needs a person to read the diff, update `spec.security` if needed, and record it with `yarn security-check --mark-reviewed oct-<name>` (with `--local-bundles` before a module release's tag is pushed). A new tool with a bundle always needs this once. A release whose `deploy/` didn't change inherits the previous release's entries and needs nothing.

**Module CI** ([4.1](#41-without-a-cluster)) runs the level and Route checks on your pull requests, against this declaration, and is stricter in three ways: it fails RBAC that `rbac.rules` doesn't declare, an SCC or host access that `privileged.scc` and `privileged.hostAccess` don't list, and a binding to a role the bundle doesn't define (`admin`, `edit`, `view`, `cluster-admin`, or a role from elsewhere: no declaration can list its rules, so ship and bind a role of your own). The declaration has no scope, so a rule that moves cluster-wide shows up as a level or a finding instead.

The declaration is shared by all versions of the tool: keep it a superset that also fits the older versions still in the catalog.

### 3.7 Release: images, bundle, tag, catalog pull request

**A plugin-only release** is images plus catalog rows: publish the image tags (every catalog minor, or the ones within `spec.minOpenShift`/`maxOpenShift`), tag `v<x.y.z>` in your repository, and add a row per minor to `catalog/tools/oct-<name>.yaml` (step 7 below, without `deployURL`, `deploySHA256` and `minStorefront`). If the tool has a file in `catalog/deploy/` and no module-owned rows, bump that file's plugin image to the new `-ocp4.22` tag in the same pull request (`validate-catalog.sh` step 5); a change to the file beyond the image needs a storefront release. No catalog tool is in that state any more ([section 2](#existing-plugin-only-tools)).

**A module-owned release** (plugin plus backend or companions) happens in the tool's repository in `openshift-community-tools`, once it is there ([section 2](#where-your-repository-lives-and-who-releases)): render the real bundle and tag only there, since the rows always point at `github.com/openshift-community-tools/<repo>`. Steps marked *(org)* need the organization's access (write access to the tool's repository, or its Quay repositories): a maintainer does them, or you where you have been given it. The storefront scripts run from a checkout of this repository (a clone of your fork), called `<storefront>` below; render and run the checks from the **same** checkout, since the render script leaves a copy of the bundle (not of a `--preview` one) in its `.cache/oct-bundles/` for `security-check --local-bundles`. They need git, Python 3 with PyYAML and `skopeo`, and no credentials; they never build, push, commit or tag.

1. **Bump the version** in the repository: `package.json` (both `version` and `consolePlugin.version`), the images in `deploy/*.yaml` (`quay.io/openshift-community-tools/...:<version>-ocp4.22`), README, AGENTS.md. Merge it *(org)*.
2. **Publish the images** *(org)* to `quay.io/openshift-community-tools`, for every minor the tool supports, from that commit ([3.3](#33-images)).
3. **Render the bundle** from a clean checkout of your default branch, listing `deploy/` in a fixed order (keep it the same every release):

   ```bash
   <storefront>/scripts/render-module-bundle.sh --tool oct-example --version 0.1.0 \
     deploy/namespace.yaml deploy/rbac.yaml deploy/service.yaml deploy/deployment.yaml \
     deploy/consoleplugin.yaml deploy/networkpolicy.yaml
   ```

   It writes `deploy/bundle.yaml` with every image pinned to `tag@sha256` (the anonymous lookup also proves each image is public) and prints its sha256. It refuses an image without a registry or tag, `:latest` or already pinned; an image that is missing or not public; `-ocp4.21`/`-ocp4.22` tags that are different builds; and a bundle without a plugin image `.../oct-example:<semver>-ocp<minor>`. A tool that supports only some OpenShift minors adds `--minors "4.22"` (the minors within its `spec.minOpenShift` and `spec.maxOpenShift`, [8.2](#82-openshift-minors)): only those tags must exist, and only their rows are printed. A packaged upstream project adds `--upstream` ([section 2](#packaged-upstream-projects)). It also refuses release mistakes, which `--preview` only warns about: a plugin image of another version than `--version`, manifests that aren't committed, a `v0.1.0` tag (local or on `origin`) on another commit, and a branch named `v0.1.0` on `origin`. A `--preview` bundle starts with a PREVIEW line, which CI refuses, and no rows are printed. `--repo <name>` sets the repository when it isn't named after the tool; `--help` shows every option.
4. **Commit `deploy/bundle.yaml` alone** and merge it *(org)*. If you merge with a squash, the release commit is the squash commit on your default branch, not your branch's commit.
5. **Render again** with the same command, with that commit checked out. When the committed bundle is exactly what it renders, the script prints a catalog row for each OpenShift minor, with `deployURL` at that commit (40 hex characters), `deploySHA256` and the `minStorefront` the bundle's kinds need (`"1.7.0"`, or `"1.9.0"` with admission objects).
6. **Tag `v0.1.0`** (annotated) on that commit and push the tag *(org)*. Never move a release tag, and never create a branch with the same name. Protect `v*` tags in your repository's settings if you can. Steps 5 and 6 work in either order: the script accepts a tag that is on the bundle's commit, so you can also tag first and render again afterwards. On the tag push, module CI checks the release bundle (committed, pinned, public, the tag's version, no drift from `deploy/`) and writes its sha256 and the catalog rows to the job summary.

   ```bash
   git tag -a v0.1.0 -m "oct-example 0.1.0" <commit> && git push origin v0.1.0
   curl -fsSL https://raw.githubusercontent.com/openshift-community-tools/oct-example/<commit>/deploy/bundle.yaml | sha256sum   # must print the sha
   ```

7. **Catalog pull request** in this repository, from a branch of your fork of oct-storefront; use your fork's clone as the `<storefront>` checkout from step 3 too, since the checks below read the bundle the render script left in its `.cache/oct-bundles/`:
   - Add the rows at the top of `spec.versions` in `catalog/tools/oct-<name>.yaml` (keep older rows); for a new tool, create the file from [the template](extension-template/catalog/tools/oct-example.yaml). Paste the printed rows unchanged.
   - New tool: add an original tile icon, `src/assets/tiles/oct-<name>.svg` (64×64, readable at about 40 px), register it in `src/utils/tile-icons.ts`, and set `spec.icon: tiles/oct-<name>.svg`. The icon ships with the next storefront release; until then the tile has none.
   - Regenerate the catalog and run the checks, in this order:

     ```bash
     python3 scripts/gen-catalog.py                                    # 1. regenerate catalog/community.yaml
     yarn security-check --strict --local-bundles                      # 2. security checks, reading the bundle from .cache/oct-bundles/
     yarn security-check --local-bundles --mark-reviewed oct-example   #    only if 2 reports declaration drift (always for a new tool),
                                                                       #    after checking spec.security against the bundle; then run 2 again
     scripts/validate-catalog.sh                                       # 3. catalog checks (--skip-registry skips the registry lookups)
     yarn verify                                                       # 4. type check, tests, build
     ```

     `--local-bundles` lets these run before the tag is public. CI never uses it: it fetches the file from `deployURL` and checks the tag, so push the tag before opening the pull request.

   - Commit `catalog/tools/oct-<name>.yaml`, the regenerated `catalog/community.yaml`, and, if they changed, `catalog/declaration-review.json`, `catalog/security-baseline.json` and the icon files. A module-owned release changes nothing else in the storefront: no storefront version, image or tag.
8. **Merge** *(org)* once CI passes and a maintainer has reviewed it. After the merge, a maintainer seeds the public API ([3.9](#39-after-merge-the-public-api)).

**A published release never changes.** CI refuses a pull request that changes a released row's `deployURL` or `deploySHA256`, and the nightly run fails if a tag moves or a pinned image changes. Fix a mistake with a new version.

A minimal catalog entry for a **plugin-only** tool:

```yaml
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-example
spec:
  displayName: Example
  description: One or two sentences. Community project, not officially supported by Red Hat.
  category: management
  source: community
  git: https://github.com/example/oct-example
  consolePlugin: oct-example
  href: /community-tools/management/example
  icon: tiles/oct-example.svg
  defaultChannel: stable
  channels:
    stable: {}
  minOpenShift: "4.21"
  security:
    schema: 1
    level: plugin
    summary: Shows ... in the console with your own permissions. No backend, no RBAC.
    network: { ingress: console-only, networkPolicy: true }
    secrets: { access: none }
  versions:
    - version: "0.1.0"
      channel: stable
      openshift: ["4.21"]
      image: quay.io/example/oct-example:0.1.0-ocp4.21
      gitRef: v0.1.0
    - version: "0.1.0"
      channel: stable
      openshift: ["4.22"]
      image: quay.io/example/oct-example:0.1.0-ocp4.22
      gitRef: v0.1.0
```

A module-owned tool's rows add, on every row of a release, what the render script prints:

```yaml
      deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-example/<40-hex commit>/deploy/bundle.yaml
      deploySHA256: "<64 hex>"
      minStorefront: "1.7.0"   # "1.9.0" when the bundle has admission objects
```

The field reference is in [8.8](#88-catalog-fields).

### 3.8 What CI checks on the catalog pull request

The same checks run on every pull request and every night on `main` ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)):

| Check | What it verifies |
| --- | --- |
| `python3 scripts/gen-catalog.py --check` | `catalog/community.yaml` is exactly what `catalog/tools/` generates, and every tool file is one `CommunityTool` named after the file, with LF line endings, no duplicate keys and no `---`. |
| `yarn verify` | Type check, translation keys, repository rules (`yarn check-repo`: no PatternFly CSS imports, no home paths, tokens or keys in tracked files; security patterns as warnings), unit tests, build. |
| `yarn security-check --strict` | Every bundle's derived profile against the baseline and the declarations ([3.6](#36-declare-specsecurity)); in every bundle, admission objects only for the bundle's own CRDs and no CRD in a reserved group ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)); and for module-owned rows: the URL is the tool's `spec.git` repository in `openshift-community-tools` at a 40-hex commit; `gitRef` is `v<version>`; `git ls-remote` shows that tag naming that commit and no branch of that name; the fetched file matches `deploySHA256`, is valid UTF-8 and under 2 MiB, isn't a preview; `minStorefront` is at least `1.7.0`; every kind is appliable (and not newer than `minStorefront`); every image is pinned as `registry/repo:tag@sha256` and its tag still resolves to that digest; no image triggers; no Namespace with a platform or storefront name; `AUTH_MODE` is preserved; on each minor the row's `image` is the plugin's tag at the bundle's plugin digest and version (for a packaged upstream project: the `plugin` container's image, pinned, as the bundle has it); the tool has `spec.security`; rows of one release agree on `deployURL`, `deploySHA256` and `minStorefront`; no row sets both `deployYAML` and `deployURL`; no published release changed. |
| `scripts/validate-catalog.sh` | Every `(tool, version)` has a row for each catalog minor (4.21, 4.22, and 5.0 from the tool's first version that lists it) within the tool's `spec.minOpenShift` and `spec.maxOpenShift` (all when it sets neither) and none outside them; each image ends in its row's `-ocp<minor>`, and a plugin-only row's image is pinned (its tag still naming the digest) or exactly `<version>-ocp<minor>`, the tag the storefront installs (a packaged upstream project's module-owned rows instead name the plugin pinned by digest); a tool with `spec.upstream` has only module-owned and plugin-only rows and no `spec.deployURL` or `spec.deployYAML`, and on plugin-only rows it is credit only; a row without a manifest of its own next to rows with one fails unless the storefront has a `catalog/deploy` file for the tool (the storefront refuses such a row); manifest fields count trimmed, as the storefront reads them; `spec.upstream` has https `git` and `issues` and an `author`; every listed tag exists and is public; no row needs a storefront newer than this one; plus the storefront's own rows and bundled files.; and, with the registry, that the `plugin-manifest.json` in each image names the plugin `spec.consolePlugin` and that its `@console/pluginAPI` range accepts every minor the row lists (every row of a tool on generated manifests, the newest version of other tools).; and that every tool has somewhere to report issues (`spec.git` a GitHub repository, or `spec.upstream.issues`). |
| Nightly only: `yarn check-api` | The public API serves only rows the catalog has, with the same `deployURL`, sha and plugin images, and each tool's `consolePlugin` and `git` are the catalog's. |

### 3.9 After merge: the public API

Clusters install from the public API, not from this repository. After the catalog pull request merges, a maintainer seeds the API from `catalog/community.yaml` (the admin token is held by maintainers; you can't do this step). Clusters on a storefront that can install the rows see the release within their hourly sync, or at once with **Check for updates** on a hub page. If nothing appears a day after the merge, ask in the pull request.

## 4. Testing before a release

### 4.1 Without a cluster

```bash
yarn verify                                        # in your repository
CHECK_REPO_SECURITY=error yarn check-repo          # security patterns as errors
<storefront>/scripts/render-module-bundle.sh --preview --tool oct-example --version 0.1.0 deploy/...
```

`--preview` renders while `deploy/` still points at the previous release's images or has uncommitted changes; every image it names must still exist and be public.

**Module CI** ([`.github/workflows/module-bundle.yml`](../.github/workflows/module-bundle.yml), added to your CI in [3.1](#31-create-the-repository)) runs [`scripts/check-module.ts`](../scripts/check-module.ts) from a storefront checkout, with the same code as the catalog checks ([3.8](#38-what-ci-checks-on-the-catalog-pull-request)), so the most important things the catalog pull request would refuse fail in your own pull request already.

**Pull requests and pushes** (sources mode) check your manifests, images as tags, against `spec.security` from the storefront's `catalog/tools/oct-<name>.yaml`, else your repository's draft `catalog/tools/oct-<name>.yaml` (a new tool), else nothing (a warning). They **fail** on:

- what exceeds the declaration: a higher level, a Route not in `network.routes`, RBAC not in `rbac.rules`, an SCC or host access not in `privileged` ([3.6](#36-declare-specsecurity));
- RBAC no declaration can describe: a binding to a role the bundle doesn't define, and rules on non-resource URLs;
- for a tool already in `catalog/security-baseline.json`: a high-severity finding its newest release's entry doesn't have (the entry the next release inherits; for example a cluster-wide Secret read);
- the module rules: kinds, a Namespace with a platform or storefront name (`openshift-*`, `kube-*`, `default`, `openshift`, `oct-storefront`), an object in a namespace a cluster may lack, `AUTH_MODE` in preserve-env, images as `registry/repo:tag`, admission objects beyond the bundle's own CRDs, a CRD in a reserved group, the plugin image (for a packaged upstream project: a container named `plugin` in the Deployment named after `spec.consolePlugin`), a Secret with data.

They only **warn** about other new findings (warn and info severity, and every finding of a tool not in the baseline yet), and note declaration drift: the release's catalog pull request settles those, as [3.6](#36-declare-specsecurity) describes.

**A high-severity finding the tool really needs:** list its key, exactly as the check prints it, in the job's `accept-findings` input, in the same pull request, so reviewers see it in the diff. It is then a warning; the release's catalog pull request adds it to the baseline (`--update-baseline`, saying why), and after that you remove it (a stale accept warns). Accepting never covers what exceeds `spec.security` or a Secret with data: widen the declaration in a catalog pull request first.

```yaml
    with:
      tool: oct-example
      accept-findings: |
        rbac-cluster-secrets-read ClusterRole/oct-example-reader
```

**`v*` tags** (tag mode) check all that, plus the release: `deploy/bundle.yaml` committed at the tag, under 2 MiB, no `--preview` bundle, every image pinned and public on every minor the release serves, the plugin image at the tag's version (not for a packaged upstream project), and the bundle byte for byte what its sources render to.

**Which minors.** By default, the catalog minors within the tool's `spec.minOpenShift` and `spec.maxOpenShift` (from the storefront's catalog entry, else the module's draft): both, for a tool that sets neither. Set the workflow's `minors` input (`minors: "4.22"`, as `--minors` for the render script) only to check others.

**Which files.** By default, the files `deploy/bundle.yaml`'s header lists, in that order, wherever they are, then any other `deploy/*.yaml` (before the first bundle: every `deploy/*.yaml`, alphabetically). Set the workflow's `sources` input when that isn't right: literal paths relative to the repository, separated by spaces (no globs), in the order you render the bundle in, or tag mode reports drift. You need it when some sources are outside `deploy/` (Bare Metal Hosts: `discovery-service/deploy/`), or when `deploy/` also holds a manual-install copy of the same objects next to the split files (`deploy/install.yaml` beside `deploy/rbac.yaml` and the rest). A tool that renders its bundle from `deploy/install.yaml` alone, as the plugin-only tools do, needs nothing.

Each failure says what to change: `deploy/`, or `spec.security` in a catalog pull request (merged first: the check reads the storefront's `main`). Run it locally from your `<storefront>` checkout:

```bash
yarn check-module --tool oct-example --module ../oct-example                  # sources mode
yarn check-module --tool oct-example --module ../oct-example --tag v0.1.0     # tag mode, with the tag checked out
yarn check-module --tool oct-example --module ../oct-example --minors "4.22"  # another set of minors than the catalog entry's
```

Then, with the bundle rendered for real and your rows in a storefront branch: `yarn security-check --strict --local-bundles` and `scripts/validate-catalog.sh --skip-registry`.

### 4.2 Install a local bundle on a test cluster (a new tool)

Use a test cluster with the storefront installed. Wrap your rendered (or preview) bundle in a `CommunityTool` with the manifest inline, and add it as an external tool: the storefront runs its real install path (review screen, apply engine, ownership label) on it.

```bash
{ cat <<'EOF'
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-example
spec:
  displayName: Example (test)
  description: Test install of a local bundle.
  category: management
  consolePlugin: oct-example
  href: /community-tools/management/example
  versions:
    - version: "0.1.0"
      openshift: ["4.21", "4.22"]
      image: quay.io/<you>/oct-example:0.1.0-ocp4.22
      deployYAML: |
EOF
  sed 's/^/        /' deploy/bundle.yaml; } > test-tool.yaml
```

In the console: **Community Tools** → any hub → **Add external extension** → upload `test-tool.yaml` → review → install. For a row without a sha, the storefront sets the plugin container's image to the row's image for the cluster's minor. An external tool's name and plugin must not be a catalog tool's, so this only works before your tool is in the catalog. Once the repository is in the organization, to test the published path instead (a fetched URL checked by sha), use the rows the render script prints for a commit pushed to the organization's repository, instead of `deployYAML`.

### 4.3 Inject a test row into a test cluster's cache (an update, or a tool already in the catalog)

The storefront reads the catalog from the ConfigMap `community-tools-cache` in `oct-storefront`. On a **test** cluster you can add a row there:

```bash
oc -n oct-storefront get configmap community-tools-cache -o jsonpath='{.data.community\.yaml}' > community.yaml
# Edit community.yaml: add your test rows at the top of the tool's spec.versions
# (a new tool: append its whole CommunityTool document after a --- line).
python3 - <<'PY' > patch.json
import datetime, json
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
print(json.dumps({"data": {
    "community.yaml": open("community.yaml").read(),
    "sync.json": json.dumps({"ok": True, "source": "public", "checkedAt": now, "message": "test rows"}),
}}))
PY
oc -n oct-storefront patch configmap community-tools-cache --type merge --patch-file patch.json
```

- **Refresh `sync.json.checkedAt`** (the patch does): the next sync, which rewrites `community.yaml` from the bundled and public catalogs, then waits an hour. Don't press **Check for updates** while testing.
- **Keep `publicCatalog: full`** in the cluster policy (the default when there is no policy): with `off` or `metadata-only` the injected row counts as unverified, and an enforce-mode policy blocks it. A row that isn't the storefront's own always gets the review reason "comes from the synced catalog"; that is expected.
- The row's `deployURL` can point at a commit of a pushed branch while you test; release rows must point at the tagged commit.

### 4.4 Test it like a user

- **Add success is not Ready.** After installing: `oc -n oct-example get pods` shows every Deployment Running and Ready (a plugin-only tool on generated manifests is Ready only once it serves `/plugin-manifest.json` on 9443, [section 2](#2-choosing-a-shape)), `oc get consoleplugin oct-example` exists, and after a hard refresh of the console (Ctrl+Shift+R; Cmd+Shift+R on macOS) **Open** loads your page.
- **As a non-admin user**, with the backend in `audit` (set `backends.oct-example.authMode: audit` in a test cluster's policy, the ConfigMap `community-tools-policy`, key `policy.yaml`, in `oct-storefront`; no restart needed; see [security-guide.md](security-guide.md)), use every page: the backend log must have no `would be denied` lines for things the user may do with `oc`, and must have them for things they may not. Then back to `enforce`. Writes are enforced in both modes, so check them in both, and make every write from the page at least once: a write sent without the console's CSRF header ([3.5](#calling-your-backend-from-the-plugin)) only fails on a cluster.
- **Update and downgrade:** install the previous release, update to the new one, and change back: [section 5](#5-updating-an-existing-extension) lists what an update can't change.

## 5. Updating an existing extension

**Users decide.** The storefront never updates or migrates anything by itself. A tile shows "Update available (x.y.z)"; **Update** installs the newest compatible version, **Change version** any compatible one, older included. One plugin ID runs one version at a time. **Enable** re-enables a disabled plugin without changing its image. **Remove** only disables the ConsolePlugin; it deletes nothing (document full removal in your README: the namespace, and cluster-scoped objects labelled `communitytools.io/extension=oct-<name>`: CRDs, ClusterRoles and their bindings, and admission objects, which keep checking your resources until they are deleted).

**What an update does** (storefront 1.7.0 and later, `convergeToBundle` and `keepClusterState` in `src/utils/apply-yaml.ts`): it applies the new bundle, and **the bundle wins** for the objects the tool owns, with a small preserve list. Each existing object is read and written back whole; labels and annotations are merged.

| Kind | On update |
| --- | --- |
| Deployment | `spec` becomes the bundle's (images, env, args, volumes, probes, securityContext, ServiceAccount). Kept from the cluster: `replicas`; container `resources` an admin changed; env vars and `envFrom` entries only the cluster has (an admin's proxy settings, say); env vars listed in `communitytools.io/preserve-env`; volumes and mounts the bundle doesn't define; `nodeSelector`, `tolerations`, `affinity`, `priorityClassName` and `topologySpreadConstraints` when the bundle sets none. |
| Service | `spec` from the bundle, keeping the cluster IPs, IP families and node ports. |
| Route | `spec` from the bundle, keeping `host` and `tls` when the bundle sets none. |
| ServiceAccount | Bundle fields, keeping Secrets and pull Secrets the cluster added. |
| ConfigMap | Only the keys the bundle defines; runtime keys are kept. |
| CustomResourceDefinition | `spec` from the bundle; a version still in `status.storedVersions` that the bundle dropped stays served (not storage). Only for a CRD labelled as your tool's: from 1.9.1 an existing one that isn't is refused, installed tool or not ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)). |
| Roles, ClusterRoles, NetworkPolicy, ConsolePlugin, bindings | Bundle fields; a binding whose `roleRef` changed is skipped and logged. |
| ValidatingAdmissionPolicy, ValidatingAdmissionPolicyBinding (1.9.0 and later) | Bundle fields. |
| MutatingWebhookConfiguration, ValidatingWebhookConfiguration (1.9.0 and later) | Bundle fields (the `webhooks` list). When the bundle's object has `service.beta.openshift.io/inject-cabundle: "true"`, each webhook whose `clientConfig` sets no `caBundle` keeps the one on the cluster (matched by webhook name): OpenShift's service CA injected it, and an empty one would break the webhook until it is injected again. |
| Secret, PersistentVolumeClaim, Namespace | Never changed. |

**Limits.** These can't change in place, so design them once:

- a binding's `roleRef` (add a binding with a new name), and a Deployment's `spec.selector` (the update is refused before anything is written);
- PVCs (size, StorageClass, access modes), Secrets and the Namespace: never touched after creation;
- objects, env vars, volumes and mounts a release drops stay on clusters (the review lists dropped objects as "left in place"; say in your release notes what to delete). A webhook configuration or admission policy a release drops keeps checking your resources (and a webhook with `failurePolicy: Fail` refuses them once its Service is gone): the review lists it as left in place; tell users to delete it;
- an admission object that already exists without your tool's label is never taken over: the install is refused (give yours a name of its own);
- a CRD that already exists without your tool's label is never redefined (1.9.1 and later): the install or update is refused, and an admin labels it only if it really is your tool's ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)). A CRD's group and name can't change in place either: a new group is a new API, and the old CRD and its objects stay;
- the plugin ID, catalog id, namespace and the routes users bookmarked;
- a published release: tags, images and catalog rows are immutable; publish a new version.

**Failures.** Any error stops the apply. Objects that attempt created are deleted again, unless it had already updated an existing object: then nothing is deleted and running the update again finishes it. The install is recorded, and the plugin enabled, only after everything applied.

**Moving an existing tool to module-owned bundles.** Keep `catalog/deploy/oct-<name>.yaml` and its `BUNDLED_DEPLOY` entry as they are: older versions still install from them, and `validate-catalog.sh` compares the file with the newest row without a manifest of its own. Release the next version with a bundle ([3.7](#37-release-images-bundle-tag-catalog-pull-request)); a release whose `deploy/` matches the frozen file needs no new review (it inherits the tool's baseline and review entries). The repository must be in `openshift-community-tools`.

## 6. Checklist

For an agent: do these in order, and stop at the first failure. Don't apply anything to a cluster, push images or push tags unless the person you work for asked you to.

**Repository**

- [ ] Repository, plugin ID, namespace, image repositories and catalog id are all `oct-<name>`; started from `oct-hello-world` plus `docs/extension-template/`.
- [ ] `console-extensions.json` registers only the tool's routes, under `/community-tools/<category>/<name>`; no Community Tools navigation.
- [ ] PatternFly 6, no PatternFly CSS imports, translations through `t()`, the community disclaimer on every page.
- [ ] `AGENTS.md`, `README.md` and `SECURITY.md` present and filled in; companion images listed in `AGENTS.md`.
- [ ] No environment-specific values in code, manifests or docs.
- [ ] Issues turned on in the repository `spec.git` names (the tile's **Report an issue** opens a new issue there).
- [ ] `package.json` `consolePlugin.name` is the catalog's `spec.consolePlugin`, and `consolePlugin.dependencies` accepts every minor you list (`"@console/pluginAPI": "*"` does).
- [ ] `yarn verify` and `CHECK_REPO_SECURITY=error yarn check-repo` pass.
- [ ] With a `deploy/`: the module CI job in `.github/workflows/ci.yml` (also on `v*` tags) passes; a new tool keeps its draft `catalog/tools/oct-<name>.yaml`.

**Backend and manifests** (skip for a plugin-only tool)

- [ ] Backend on `backend-security-kit` v0.3.0: every route in the table with its checks (`auth.Fixed(namespace)` for its own namespace, from `POD_NAMESPACE`); credential and streaming routes `Sensitive`; `Public` only where no user exists; GET handlers change nothing; API calls with `DoAsUser`; inputs validated.
- [ ] The plugin calls the backend with `consoleFetchJSON` (and its `.post`, `.put`, `.patch`, `.delete`), never a plain `fetch()` write.
- [ ] `deploy/` uses only supported kinds, fixed names, the tool's own namespace (or namespaces every cluster that can use the tool has), no StorageClass, no Secret data, hardened containers, the plugin Deployment named after the plugin with container `plugin`; CRDs, if any, in an API group of your own; admission objects, if any, only for the bundle's own CRDs, through its own Services.
- [ ] Backend Deployment: `AUTH_MODE=enforce` (new backend) listed in `communitytools.io/preserve-env`; ConsolePlugin proxy `authorization: UserToken`; console-only NetworkPolicy; serving certificate and probes on 8080.
- [ ] Selectors and binding `roleRef`s are final.

**Release**

- [ ] `package.json` (both fields) and `deploy/` images bumped and merged.
- [ ] A plugin-only tool: the row names your release image pinned (`registry/repo:tag@sha256:<digest>`), listing every minor the build supports. Otherwise every image public, tagged `<x.y.z>-ocp4.21`, `-ocp4.22` and `-ocp5.0` on one digest (only the minors within `spec.minOpenShift`/`maxOpenShift`, if set); no published tag overwritten. A packaged upstream project's upstream images are public too.
- [ ] Bundle rendered, committed alone, merged; rendered again on the release commit to print the rows.
- [ ] `v<x.y.z>` tagged (annotated) on that commit and pushed; `curl ... | sha256sum` prints the row's sha; module CI passed on the tag.

**Catalog pull request** (in this repository)

- [ ] Rows pasted at the top of `spec.versions` in `catalog/tools/oct-<name>.yaml`, one per OpenShift minor the tool supports; `spec.href` is a registered route; `spec.security` describes the bundle and fits older versions; a packaged upstream project has `spec.upstream` (a plugin-only tool may set it as credit).
- [ ] New tool: original SVG in `src/assets/tiles/`, registered in `src/utils/tile-icons.ts`, `spec.icon` set.
- [ ] Existing tool with a `catalog/deploy/oct-<name>.yaml` and no module-owned rows: its plugin image bumped to the new `-ocp4.22` tag.
- [ ] `python3 scripts/gen-catalog.py` run; `catalog/community.yaml` committed with the tool's file.
- [ ] `yarn security-check --strict --local-bundles` passes; `--mark-reviewed oct-<name>` recorded when it asks; no unexplained baseline additions.
- [ ] `scripts/validate-catalog.sh` and `yarn verify` pass.
- [ ] Tested on a cluster ([section 4](#4-testing-before-a-release)): pods Running, Open works, a non-admin user's pages behave, update from the previous release works. If you couldn't, say so in the pull request.

## 7. Common mistakes and how CI reports them

| Mistake | What happens | How it is reported |
| --- | --- | --- |
| Edited `catalog/community.yaml` by hand, or forgot to regenerate it | CI fails | `catalog/community.yaml is out of date; run scripts/gen-catalog.py` |
| Tool file named differently from `metadata.name`, or two documents in it | CI fails | `metadata.name is ...; the file must be named after the tool`, `must hold exactly one document` |
| Image private, or tag never published | Add succeeds, plugin never Ready, Open 404s | `Tag does not exist or is not public` (validate-catalog); `can't resolve <image> without credentials` (security-check); render: `does not exist or is not public` |
| A plugin-only image that doesn't serve HTTPS on 9443, or has no `plugin-manifest.json` at its root (generated manifests) | Add succeeds; the plugin pod runs but never becomes Ready (storefront 1.9.2 and later; before, it showed Ready), and the console can't load the plugin. On an Update or Change version to such an image, the old pod keeps serving, but the storefront records and shows the new version (a known limit: it doesn't wait for the rollout) | Not checked by CI: `oc -n oct-<name> get pods` shows the new pod `0/1`, its events show the readiness probe failing, and `oc -n oct-<name> rollout status deployment/oct-<name>` stays waiting. Fix the image and release a new version, or Change version back |
| A pinned plugin image whose tag was moved to another build | The row no longer says which build it installs | `now resolves to ..., not the pinned ... (a published tag was overwritten)` (validate-catalog, nightly) |
| A plugin-only row whose tag isn't its version (`:2.0.0-ocp4.22` on the `1.0.0` row), or has no tag, and isn't pinned | The storefront installs `<repo>:<version>-ocp<minor>` anyway, which may not exist | `a plugin-only row names the plugin by the tag 1.0.0-ocp4.22 (the storefront installs <repo>:<version>-ocp<minor>)` |
| A row without a manifest of its own next to rows with one (a module-owned tool adding a plugin-only row), for a tool without a `catalog/deploy` file | The storefront refuses that version ("has no install manifest in this catalog"); CI fails | `has no manifest of its own while the tool's other rows bring theirs, and the storefront has no catalog/deploy file for it` |
| Only one minor published or listed, for a tool that supports both | Clusters on the other minor can't install | `has no openshift 4.21 row`, `should end with -ocp4.21`; render: `publish every minor the release serves` (set `spec.minOpenShift`/`maxOpenShift` and `--minors` if the tool supports only some) |
| A row for a minor outside `spec.minOpenShift`/`maxOpenShift` | CI fails | `has an openshift 4.21 row, outside the tool's spec.minOpenShift/maxOpenShift` |
| Different builds for the minors | Render refuses | `are different builds ... tag one build for each` |
| `:latest`, no tag, or no registry in `deploy/` | Render refuses | `:latest is not a release`, `no tag`, `name the registry` |
| Bundle edited after rendering, or a `--preview` bundle released | CI fails | sha mismatch: `has sha256 ..., but the row's deploySHA256 is ...`; `a --preview bundle is not a release bundle` |
| Tag not pushed yet when CI runs | CI fails | `has no tag v0.1.0 (push it before the catalog pull request)` |
| Tag on another commit, or a branch named like the tag | CI fails | `tag v0.1.0 ... names commit ..., but the row's deployURL is at ...`; `has a branch named v0.1.0` |
| `deployURL` on a branch or tag name instead of the commit | CI fails | `URL ref ... is not a commit` |
| Repository outside `openshift-community-tools`, or `spec.git` doesn't match the URL | CI fails | `not a file in an openshift-community-tools module repository`; `spec.git ... is not https://github.com/openshift-community-tools/<repo>` |
| `AUTH_MODE` not in `communitytools.io/preserve-env` | An update would undo an admin's auth mode | `sets AUTH_MODE but doesn't list it in communitytools.io/preserve-env` |
| A kind the storefront can't apply (Job, DaemonSet, SCC...) | Install refused | `kind Job is not one the storefront can apply` |
| A webhook or admission policy on pods, Secrets or anything but the bundle's own CRDs, a webhook `url`, a webhook Service outside the bundle, `sideEffects: Some` | Install refused; CI fails | `API group "" (the core group: pods, Secrets, ConfigMaps...) is not the group of a CustomResourceDefinition in this bundle`, `clientConfig.url sends admission requests to an address outside the bundle`, `sideEffects Some; set sideEffects: None` |
| An admission object named like one already on the cluster, or like the admission policy pack's | Install refused (CI too, for the pack's names) | `already exists and isn't labelled as this tool's. A tool never takes over an existing admission object`; `the name oct-image-rules belongs to the storefront's admission policy pack` |
| A CRD in a reserved group (`*.openshift.io`, `*.k8s.io`...), even one nothing checks | Install refused; CI fails | `CustomResourceDefinition/...: API group "route.openshift.io" is reserved for Kubernetes, OpenShift, a platform operator or the storefront, and a tool never ships a CustomResourceDefinition in it` |
| A webhook on a CRD in a reserved group | Install refused; CI fails | `API group "route.openshift.io" is reserved for Kubernetes, OpenShift or a platform operator` |
| A CRD that is already on the cluster and isn't labelled as the tool's (another tool's, an operator's, or the tool's own installed by hand) | Install and update refused | `CustomResourceDefinition/... already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install`, then `Nothing on the cluster shows it is this tool's` with the `oc label crd ...` command for a CRD the admin installed for this very tool; with a webhook on it: `This tool's admission objects or conversion webhook would also check resources it doesn't own` |
| RBAC that creates or changes CustomResourceDefinitions cluster-wide | Rated privileged and shown on the review; catalog CI fails it as a new finding (strict) | `rbac-cluster-crd-write ... Can create, change or delete CustomResourceDefinitions` |
| A webhook or conversion webhook Service that is ExternalName, NodePort or without a selector | Install refused; CI fails | `Service ... is type ExternalName ..., which can send admission requests out of the cluster`; `has no selector` |
| A packaged upstream project's row image written as the tag alone | CI fails | `a packaged upstream project's row names the plugin pinned as registry/repo:tag@sha256:<digest>`; `is not the bundle's plugin image` |
| A packaged upstream project's row without `deployURL` and `deploySHA256` (it is then a plugin-only row, where `spec.upstream` is credit only), or a plugin-only row of a tool with `spec.upstream` that names a pinned or upstream-tagged image | CI fails | `should end with -ocp4.22 (spec.upstream is credit only on a plugin-only row, ...)`; next to the tool's module-owned rows also `has no manifest of its own while the tool's other rows bring theirs ...`; with only some of the fields: `a row of a tool with spec.upstream is module-owned (deployURL and deploySHA256) or plugin-only ...`; a blank field counts as none; `spec.deployURL` or `spec.deployYAML` on the tool: `a tool with spec.upstream sets its manifests on its rows ...` |
| Object in a namespace that may not exist | Install refused on clusters without it | module CI: `... is in namespace ..., which the manifests don't create`; storefront: `Namespace ... does not exist on this cluster ... Nothing was applied.` |
| RBAC the declaration doesn't list | Module CI fails | `RBAC not in spec.security.rbac.rules: ClusterRole/... (cluster-wide): core/secrets list` |
| A binding to `admin`, `edit`, `view` or another role the bundle doesn't define | Module CI fails | `RoleBinding/... binds ClusterRole admin in namespace ..., whose rules aren't in the bundle` |
| Bundle not rendered from the tagged `deploy/`, or the tag isn't the plugin's version | Module CI fails on the tag | `deploy/bundle.yaml is not what ... render to`; `the bundle's plugin image ... is not version ... (the tag)` |
| Declared level too low, or a Route not declared | CI fails (strict) | `declares level ..., but the bundle needs ...`; `Route ... is not listed in spec.security.network.routes` |
| New tool or changed `deploy/` without a review | CI fails (strict) | `declaration never marked as reviewed against this bundle`, `bundle changed since its declaration was last reviewed` |
| A new finding | CI fails (strict) | `+ new: <finding> <object>` under `New findings` |
| A secret in the bundle | CI fails, always | `secret-with-data ... (never ship credentials in a manifest ...)` |
| Module rows without `spec.security` | CI fails | `module-owned rows need spec.security` |
| The rows of a release differ | CI fails | `its rows differ in deployURL` (or `deploySHA256`, `minStorefront`) |
| Row image not the bundle's plugin build | CI fails | `the row's image ... resolves to ..., but the bundle pins the plugin at ...`; `the bundle's plugin image ... is not version ...` |
| A released row changed | CI fails | `a published release changed its deployURL or deploySHA256 ... publish a new version instead` |
| Published tag overwritten | Nightly fails | `now resolves to ..., not the pinned ... (a published tag was overwritten)` |
| Released an existing bundled tool without bumping `catalog/deploy/oct-<name>.yaml` | CI fails | `oct-<name>: deploy=<old image> vs catalog=<new image> (newest row without its own manifest)` |
| `spec.href` not a plugin route | Open shows a 404 | Not checked by CI: check it yourself |
| `spec.consolePlugin` differs from `package.json` `consolePlugin.name` | Add succeeds; the console refuses the plugin ("not allowed to be loaded") | `plugin-manifest.json names the plugin '...', spec.consolePlugin is '...'` (validate-catalog) |
| A `@console/pluginAPI` range that excludes a minor you list, such as `<4.23.0-0` with a 5.0 row | Add succeeds; the console refuses the plugin on that minor ("Custom dependency @console/pluginAPI not met") | `@console/pluginAPI '...' excludes OpenShift 5.0` (validate-catalog) |
| `spec.git` not a GitHub repository URL, and no `spec.upstream.issues` | The tile has no **Report an issue** link; CI fails | `has nowhere to report issues: spec.git must be its GitHub repository` (validate-catalog) |
| Issues turned off in the repository | **Report an issue** opens a GitHub error page | Not checked by CI: keep Issues on |
| A released plugin renamed | Clusters get a second tool; the old plugin stays enabled and the console keeps showing its update banner | Not checked by CI: never rename ([3.1](#31-create-the-repository)) |
| Changed a binding's `roleRef` or a Deployment selector | Update skips the binding, or is refused | storefront: `skipped RoleBinding/...: roleRef differs`; `its spec.selector ... differs ... Delete the Deployment` |

## 8. Constraints and reference

### 8.1 Storefront versions

| Storefront | What it means for extensions |
| --- | --- |
| before 1.6.0 | Ignores `minStorefront` (known limit): it would offer a newer release and install it with its older engine. Clusters should update the storefront first. |
| 1.6.0 | Applies NetworkPolicies and honours `minStorefront`. Rows whose inline manifest has a NetworkPolicy need `minStorefront: "1.6.0"`. |
| 1.7.0 | Installs and updates from a row's own `deployURL`, and converges the whole bundle on update (preserve list, ownership checks). **Module-owned rows need `minStorefront: "1.7.0"`.** It ignores `deploySHA256` and runs the plugin by the row's tag, which is why CI checks that the tag resolves to the bundle's plugin digest. |
| 1.8.0 | **Verifies `deploySHA256`** before the review (a mismatch is a hard stop no policy relaxes) and applies the bundle unchanged, so every image runs as pinned. A fetched manifest without a sha gets the review reason "not pinned by sha256". |
| 1.9.0 | Applies **admission objects** (MutatingWebhookConfiguration, ValidatingWebhookConfiguration, ValidatingAdmissionPolicy, ValidatingAdmissionPolicyBinding) that check only the bundle's own CRDs ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)); rows whose bundle has one need `minStorefront: "1.9.0"`. Shows a packaged upstream project's author and issues link ([section 2](#packaged-upstream-projects)); older storefronts install such a tool the same way, without them. |
| 1.9.1 | Refuses a bundle with a **CRD in a reserved API group**, and never redefines an existing CRD that isn't labelled as the tool's, installed tool or not ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)); CRDs storefronts before 1.6.0 created for Shift-on-Shift are adopted on the review screen. Rates RBAC that writes CRDs cluster-wide `privileged` (`rbac-cluster-crd-write`). |
| 1.9.2 | The manifests it **generates** for a plugin-only tool have a readiness probe (HTTPS GET `/plugin-manifest.json` on 9443): the plugin is Ready only once it serves, and an update keeps the old pod until the new one does. Installed tools get the probe on their next update ([section 2](#2-choosing-a-shape)). No row needs it as `minStorefront`. Installs and updates don't wait for the rollout: an update whose new pod never becomes Ready leaves the old pod serving while the tile shows the new version ([section 7](#7-common-mistakes-and-how-ci-reports-them)). From this release, catalog CI also accepts `spec.upstream` on plugin-only rows, as credit (storefronts from 1.9.0 show it on the tile), and the review screen says "By <author>" for those rows instead of "Packaged from an upstream project". |
| 1.10.0 | Every tile has **Report an issue** ([section 2](#report-an-issue)): GitHub's new-issue page for the tool's repository, filled in with the tool, its version, OpenShift and the storefront. The hub's OpenShift filter lists the minors the catalog's tools list (5.0 included). No row needs it as `minStorefront`. |

A row may not require a storefront newer than this repository's current version (`validate-catalog.sh`). A storefront that is too old for a row disables it and says "update the storefront first".

### 8.2 OpenShift minors

The catalog supports OpenShift 4.21, 4.22 and 5.0. Every `(tool, version)` needs a row for each, with the matching `-ocp<minor>` image or one pinned image for all of them (plugin-only, [3.3](#33-images)), unless the tool supports only some of them: set `spec.minOpenShift` and/or `spec.maxOpenShift` (for example `minOpenShift: "4.22"` for a plugin built against a newer console SDK). CI then requires rows and image tags only for the catalog minors in that range, and refuses rows outside it. Render with `--minors` set to the same minors; module CI takes them from the catalog entry. On a cluster outside the range, the tile still shows, but Add finds no version for that OpenShift minor and says so (the hubs' OpenShift filter honours the range). When the catalog adds a minor, a tool with a `maxOpenShift` below it keeps working without rows for the new one. OpenShift 5.0 rolls in per tool: CI requires a 5.0 row from a tool's first version that lists 5.0 on, older versions are not backfilled, and a tool with no 5.0 row yet is only noted. Until a tool has one, a cluster on 5.0 finds no version for it: Add says so, and an installed copy shows no update. `main` of your repository tracks the newest minor; keep an `ocp-4.21` branch only if the code must differ (PatternFly major, console APIs), and never mix PatternFly majors on one branch. Add picks the newest **stable** version whose `openshift` list includes the cluster's minor. The console checks your plugin's `@console/pluginAPI` range against the cluster version, 5.0.x on OpenShift 5.0 ([3.2](#32-the-plugin-its-routes-and-spechref)).

### 8.3 Plugin-only, module-owned and bundled tools

- **Plugin-only** rows have no manifest. For a new tool without a file in `catalog/deploy/`, the storefront generates one per install ([section 2](#2-choosing-a-shape)) and sets the row's image (from 1.9.2 with a readiness probe, which an installed tool gets on its next update); an existing tool with such a file installs from it, with the row's image (next item). A plugin-only tool may set `spec.upstream`, as credit only: its rows stay plugin-only rows, images included ([section 2](#packaged-upstream-projects)).
- **Module-owned** rows (`deployURL` + `deploySHA256`) install the module's own bundle, version by version, and need no storefront release. Downgrades between module-owned releases install exactly that release.
- **Bundled** tools (older ones, the plugin-only ones included) have `catalog/deploy/oct-<name>.yaml` compiled into the storefront. Without companions, any version installs from it with its row's plugin image, and the catalog pull request of a release bumps the file's plugin image (`validate-catalog.sh` step 5); a manifest change needs a storefront release. With companions, the file matches one release, and the storefront refuses to install another version from it ("update the storefront first" for a newer one). These files are frozen once the tool moves to module-owned rows, as every catalog tool with one has except Must-Gather; they only serve the older rows. A tool whose other rows bring manifests refuses a row without one, rather than installing generated plugin-only manifests over the rest of the tool; `validate-catalog.sh` fails such a row unless the tool has a file in `catalog/deploy/` (or sets `spec.deployURL`/`spec.deployYAML` for every row).

### 8.4 Tiers: catalog tools and external tools

- **Catalog tools** (`source: community`) are listed in this repository, reviewed by maintainers and checked by CI, and reach every cluster through the public API and storefront releases.
- **External tools** are added on one cluster by someone pasting or uploading a `CommunityTool` (**Add external extension**). They are labelled as added on this cluster, reviewed before install under the default policy (the policy's `external` setting can also block them), can't use a catalog tool's name or plugin, and fetch a `deployURL` only over HTTPS from `raw.githubusercontent.com`, `gitlab.com`, `codeberg.org`, the catalog API's host, or hosts the admin allows. Use them for testing ([4.2](#42-install-a-local-bundle-on-a-test-cluster-a-new-tool)) or for tools that won't be public. Inline `deployYAML` works there, but never in the public catalog: the API can't carry it.
- **What applies to external tools** is the same apply engine and the same review as for catalog tools, with these differences:
  - CI never sees them, so the review screen is the only check: everything the storefront refuses before applying (kinds, admission objects, namespaces, CRDs) is refused there.
  - CRDs (1.9.1 and later): a bundle CRD in a reserved group is refused ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)). An existing CRD must carry the label the storefront writes for the tool's name, `communitytools.io/extension=<name>` (a name that isn't a valid label value is written with its other characters replaced by `-`, so `My Tool!` becomes `My-Tool`). Its own new CRDs, and CRDs it installed earlier through the storefront, work as for any tool. A CRD installed by hand is refused until the admin labels it. The pre-1.6.0 exception never applies to an external tool.
  - Plugin-only external tools (an image, with manifests the storefront generates) have no CRDs, and nothing about them changed.
  - An external tool can't take over an existing ConsolePlugin that isn't its own, or a catalog tool's name or plugin.

### 8.5 The cluster policy and your tool

Admins can restrict what installs ([security-model.md](security-model.md#cluster-policy)). Design so the defaults work and stricter settings fail clearly:

- `maxLevel`, `allowRoutes: false`, `requireNetworkPolicy`: keep the level low, avoid Routes, ship a NetworkPolicy.
- `allowedRegistries` (for example only `quay.io/openshift-community-tools`, where org-hosted tools' release images live) and `requireDigest`: module bundles pin every image; a plugin-only tool without a bundle of its own runs the row's tag (generated manifests, or a bundled file with the row's image swapped in), so it doesn't meet `requireDigest`. A packaged upstream project runs the upstream's images, so a cluster that allows only the organization's registry refuses it; the review screen names the registry an admin would add (globally or with `perTool.<id>.allowedRegistries`).
- `publicCatalog: metadata-only` drops `deployURL` and the sha from public rows: module-owned releases newer than the cluster's storefront can't install there. `off` also hides public-only tools.
- `backends.<id>.authMode` switches your backend's read checks at runtime.

### 8.6 No environment hardcoding

OCT must run on any OpenShift cluster. Never hardcode StorageClass names, networks (VLANs, CIDRs, bond or bridge names, MTU, DNS, proxies, domains), node names, lab hostnames, or cluster API and console URLs, in code, manifests, catalog entries or docs. Omit the field to get the cluster default, read the live object, or use the value the user chose. An optional override (env var, annotation) defaults to empty, never to one lab's value. Your own names (`oct-<name>`) and platform API contracts (`openshift-machine-api`, `storageclass.kubernetes.io/is-default-class`) are fine.

### 8.7 Cluster settings a tool needs

If your tool needs a cluster setting changed, change it from the browser with the user's credentials, and when that is forbidden show the error and the `oc` command an admin can run. Never give a ServiceAccount cluster-admin (or broad write access) for it. The storefront has one such case built in: adding Bare Metal Hosts checks Metal3's `provisioning-configuration` `spec.watchAllNamespaces` and offers to set it with the user's credentials.

### 8.8 Catalog fields

`CommunityTool` (`apiVersion: communitytools.io/v1alpha1`); the types are in `src/utils/catalog-types.ts`.

| Field | Required | Notes |
| --- | --- | --- |
| `metadata.name` | yes | `oct-<name>`; the file name, the stats key, the policy key |
| `spec.displayName`, `spec.description` | yes | Never claim Red Hat support |
| `spec.category` | yes | `compute`, `storage`, `network` or `management` |
| `spec.source` | yes | `community` in the catalog (the storefront forces `external` for pasted tools) |
| `spec.git` | yes | The repository, `https://github.com/<owner>/<repo>`, where the tile's **Report an issue** opens a new issue ([section 2](#report-an-issue)); for module-owned rows `https://github.com/openshift-community-tools/<repo>` |
| `spec.consolePlugin` | yes | The ConsolePlugin name, `oct-<name>` |
| `spec.href` | yes | A route your plugin registers |
| `spec.icon` | recommended | `tiles/oct-<name>.svg`, bundled in the storefront; not a URL |
| `spec.defaultChannel`, `spec.channels` | no | Default `stable` |
| `spec.minOpenShift`, `spec.maxOpenShift` | no | e.g. `"4.22"`: the OpenShift minors the tool supports; CI requires rows only for the catalog minors in that range ([8.2](#82-openshift-minors)) |
| `spec.image` | no | Fallback plugin image, used only when the row has none; still a combined tag |
| `spec.pinVersion` | no | The version Add suggests by default (the user can still pick another); alias `spec.version` |
| `spec.storageClassName` | no | Suggested StorageClass for the bundle's PVCs; empty means the cluster default |
| `spec.security` | module rows: yes | [3.6](#36-declare-specsecurity) |
| `spec.upstream` | packaged upstream projects; optional credit on a plugin-only tool | `{ git, author, issues }`, all required: the upstream repository (https), the author's name (the tile's `by <author>`, at most 100 characters, no control or invisible formatting characters such as bidi overrides) and the bug tracker (https, the tile's "Report an issue"). Changes the plugin image rules of module-owned rows only; on plugin-only rows it is credit only ([section 2](#packaged-upstream-projects)). Not with `spec.deployURL` or `spec.deployYAML` |
| `spec.versions[]` | yes | One row per (version, OpenShift minor), newest first |
| `versions[].version` | yes | Semver, e.g. `"0.1.0"` |
| `versions[].channel` | yes | `stable` (or another channel name) |
| `versions[].openshift` | yes | `["4.21"]` or `["4.22"]`, within `spec.minOpenShift`/`maxOpenShift` |
| `versions[].image` | yes | The plugin image, public. On a plugin-only row: the author's release pinned, `registry/repo:tag@sha256:<digest>`, installed as written for every minor the row lists (recommended), or exactly `<repo>:<version>-ocp<minor>`, the tag the storefront installs. Otherwise `<repo>:<version>-ocp<minor>`, the tag must exist. A packaged upstream project's module-owned row: the bundle's plugin image as it pins it, `registry/repo:tag@sha256:<digest>` |
| `versions[].gitRef` | yes | `v<version>` |
| `versions[].deployURL` | module rows | `https://raw.githubusercontent.com/openshift-community-tools/<repo>/<40-hex commit>/deploy/bundle.yaml` |
| `versions[].deploySHA256` | module rows | sha256 of that file, 64 lowercase hex |
| `versions[].minStorefront` | module rows | `"1.7.0"` or newer; also for rows that need a newer kind (`"1.6.0"` NetworkPolicy, `"1.9.0"` admission objects) |
| `versions[].deployYAML` | no | Inline manifest; never together with `deployURL`. Not carried by the public API |
| `versions[].security` | no | Replaces `spec.security` for that row (CI doesn't check per-row declarations yet) |

`validatedOn` is derived from `versions[].openshift` when omitted. Old rows without `version` still parse.

## Security

Every extension is installed with a cluster admin's credentials, so keep what it can do small and say why it needs each thing. The model is in [security-model.md](security-model.md); what admins see and set is in [security-guide.md](security-guide.md).

- **Declare** `spec.security` with a `why` for every RBAC rule, Route, egress host and runtime-created object ([3.6](#36-declare-specsecurity)).
- **Least privilege:** prefer a Role in your namespace to a ClusterRole. No wildcards, `escalate`/`bind`/`impersonate`, cluster-wide Secret reads, or bindings to cluster-admin/admin/edit. What the user does in the browser uses the user's own permissions: give the backend no RBAC for it. Admission objects only for your own CRDs ([3.4](#34-write-deploy-manifests-the-storefront-can-apply)).
- **Backends** use `backend-security-kit` with `authorization: UserToken` on the proxy and `AUTH_MODE=enforce` for new backends ([3.5](#35-a-backend-with-backend-security-kit)).
- **Network:** console-only by default, with a NetworkPolicy. A Route exposes only the path that needs it, on its own listener, declared with a reason; the API stays behind the console proxy. Anything served publicly is marked `Public` in the route table and listed in `spec.security.backend.publicPaths` and `network.routes`.
- **Runtime objects:** objects the tool creates from its page or backend outside its own namespace, cluster-scoped objects and RBAC grants (an SCC, a Subscription, a NodeNetworkConfigurationPolicy, a RoleBinding in another namespace) are labelled `communitytools.io/extension: <id>` and listed in `spec.security.privileged.runtimeCreates` with their cleanup ([3.6](#36-declare-specsecurity)). Objects it creates in its own namespace need no entry: they go with the namespace. Routes and SCCs created that way need the admin's approval in the admission pack (`approvedRoutes`, `approvedSCCs`); say so in your README.
- **No credentials** in manifests, images, ConfigMaps, logs or catalog entries.
- **Containers:** hardened as in [3.4](#34-write-deploy-manifests-the-storefront-can-apply); version tags, never `:latest`; release images pinned by digest (the bundle does that).
- **Checks:** `yarn check-repo` warns on CORS `*` in shipped config, disabled TLS verification, `chmod 777`, `sh -c` in Go, `:latest`, deploy URLs on `main`, RBAC wildcards and code that creates SCCs; `CHECK_REPO_SECURITY=error` makes them fail.
- **Vulnerabilities** are reported privately through GitHub security advisories ([SECURITY.md](../SECURITY.md)); copy SECURITY.md into your repository.

### Migrating an existing extension

For tools that predate the security framework: one pull request per repository, plus the catalog pull request. Admins see the result on the review screen.

**Every extension**

- [ ] **Declaration:** `spec.security` with `level` (at least what `yarn security-check` derives), `summary`, `contact`, and a `why` for every RBAC rule, Route, egress host and runtime-created object.
- [ ] **Containers:** `runAsNonRoot`, `allowPrivilegeEscalation: false`, `capabilities: { drop: [ALL] }`, `seccompProfile: RuntimeDefault`, `readOnlyRootFilesystem: true` with an emptyDir for every path the process writes (for the nginx plugin image, `/tmp` and `/var/cache/nginx`; without them nginx crash-loops).
- [ ] **No ServiceAccount token** where the pod doesn't call the API: `automountServiceAccountToken: false` (the plugin never needs one).
- [ ] **NetworkPolicy:** console-only ingress for the plugin and any backend ([`backend-security-kit/manifests/networkpolicy-console-only.yaml`](../backend-security-kit/manifests/networkpolicy-console-only.yaml)); rows with an inline manifest that has one set `minStorefront: "1.6.0"`.
- [ ] **RBAC:** least privilege, as above.
- [ ] **Runtime objects** outside the tool's namespace, cluster-scoped ones and RBAC grants: labelled and listed in `runtimeCreates`.
- [ ] **Images:** version tags, never `:latest`.
- [ ] **SECURITY.md** copied and pointed at your repository's advisories.
- [ ] `CHECK_REPO_SECURITY=error yarn check-repo` passes.

**Extensions with a backend**

- [ ] `authorization: UserToken` on the ConsolePlugin proxy.
- [ ] **Adopt the kit** ([README](../backend-security-kit/README.md#adopting-it)): the permission table, `authz.Handler()`, `auth.NewPolicySource`.
- [ ] **Ship `AUTH_MODE=audit`** and `spec.security.backend.authModeDefault: audit`: an existing backend stays in audit until a cluster admin enables enforce for it (`backends.<tool>.authMode`); don't change its default yourself. Its writes are checked from the start, so get the write routes' checks right.
- [ ] **Act as the caller** with `DoAsUser`; the ServiceAccount only after the check, recording `communitytools.io/requested-by`.
- [ ] **No public API:** anything published with a Route serves only what must be public, on its own port.
- [ ] **Validate inputs** with the kit's `validate` package; never log tokens.
- [ ] **Test as a non-admin user** in audit, then try enforce through the policy ([4.4](#44-test-it-like-a-user)).

**Catalog pull request**

- [ ] The tool's bundle: either the next release as a module-owned bundle ([3.7](#37-release-images-bundle-tag-catalog-pull-request)), or, for a tool that still ships a bundled file and can't move yet, `catalog/deploy/<tool>.yaml` identical to the repository's manifests, with a storefront release.
- [ ] `yarn security-check --strict` passes. Findings you fixed leave the baseline (`--update-baseline`, committing only the removals). Record the review with `--mark-reviewed <tool>`.
- [ ] `scripts/validate-catalog.sh` passes.
