# Contributing to the OCT Storefront

Thanks for helping. The storefront is the catalog and installer of OpenShift
Community Tools (OCT), a community project that is not officially supported by
Red Hat. There are two kinds of contributions:

1. **Adding or updating your extension in the catalog** (most common).
2. **Changing the storefront itself** (plugin UI under `src/`, the
   `catalog-service/` Go service, scripts).

For larger changes, open an issue first so we can agree on the approach.

## Setup

Requirements: Node.js 20, Corepack (it provides the Yarn version pinned in
`package.json`), Python 3 with PyYAML and `skopeo` for the catalog checks, and Go
(version in `catalog-service/go.mod`) for the catalog service.

```bash
corepack enable
yarn install
yarn verify                    # type check, translation keys, repository rules, production build
scripts/validate-catalog.sh    # catalog consistency, including that every listed image tag is public
cd catalog-service && go vet ./... && go test ./...
```

The same checks run in GitHub Actions on every pull request. A pull request
can be merged when they pass and a maintainer has reviewed it.

## Adding your extension to the catalog

Start from [docs/extension-template/](docs/extension-template/) and follow the
checklist in [docs/extension-standard.md](docs/extension-standard.md). In short:

- Your extension lives in its own repository, named `oct-<name>`.
- **Images must be public** and tagged `<semver>-ocp<major.minor>`. Publish both
  OpenShift minors (`-ocp4.22` and `-ocp4.21`) and list those exact tags in
  `spec.versions[].image`. Community **Add** has no pull secret: a private or
  missing tag installs a plugin that never becomes Ready.
- Your tool's catalog entry is its own file, `catalog/tools/oct-<name>.yaml` (one
  CommunityTool, named after `metadata.name`). Add one `versions` row per OpenShift
  minor there, then run `python3 scripts/gen-catalog.py` and commit both files:
  `catalog/community.yaml` is generated from `catalog/tools/` (never edit it by hand),
  and CI fails when it is out of date. `spec.href` must match a route in your
  `console-extensions.json`.
- If Add needs more than Namespace/Deployment/Service/ConsolePlugin (PVCs, RBAC,
  sidecars), put the complete YAML in `catalog/deploy/oct-<name>.yaml` and
  register it in `BUNDLED_DEPLOY`. Omit `storageClassName` so the cluster default
  (or the user's choice at Add) is used.
- Tile icons must be your own original artwork: add the SVG to
  `src/assets/tiles/`, register it in `src/utils/tile-icons.ts` and set `spec.icon`.
- Run `scripts/validate-catalog.sh` before opening the pull request.

### Releasing a module with its own bundle

Modules in the `openshift-community-tools` organization can release a version with
companions (CRDs, backend Deployments, RBAC) without a storefront release: the module
publishes one rendered bundle at its release, and its catalog rows point at it (details in
[AGENTS.md](AGENTS.md), "Module-owned bundles"). After the release images for both minors
are public, from the module's checkout:

```bash
<storefront>/scripts/render-module-bundle.sh --tool oct-<name> --version <x.y.z> \
  deploy/namespace.yaml deploy/rbac.yaml deploy/deployment.yaml ...   # in apply order
```

It writes `deploy/bundle.yaml` with every container image pinned to `tag@sha256` and prints
the file's sha256. It refuses images that are missing or not public, `-ocp4.21`/`-ocp4.22`
tags that are different builds, a plugin image of another version, a `v<x.y.z>` tag on
another commit and uncommitted manifests (`--preview` only warns about the last three, and
marks its output as a preview, which CI refuses). It needs git, Python 3 with PyYAML and
`skopeo`, and never pushes, commits or tags.

Then:

1. Commit `deploy/bundle.yaml` alone and run the same command again: it prints the two
   catalog rows, whose `deployURL` is that commit.
2. On a storefront branch, add the rows at the top of `versions` in
   `catalog/tools/oct-<name>.yaml`, run `python3 scripts/gen-catalog.py`, then run
   `yarn security-check --strict --local-bundles` (it reads the bundle the script copied to
   `.cache/oct-bundles/`). If it says the declaration needs a review, check `spec.security`
   still describes the bundle and run `yarn security-check --mark-reviewed oct-<name>`.
3. Tag `v<x.y.z>` on the bundle's commit and push the tag. Never move it, and never create a
   branch with the same name.
4. Open the storefront pull request with the tool's file and the regenerated
   `catalog/community.yaml`. CI checks that the tag names the commit,
   the file's sha256, the pinned images and that each row's image tag is the bundle's plugin
   build, and runs the usual security checks. A published release never changes: fix a
   mistake with a new version.

Keep `catalog/deploy/oct-<name>.yaml` as it is: older versions still install from it.

Storefront 1.8 and later check the bundle's sha256 before installing it and run the images it
pins, the plugin's included. Storefront 1.7.0 doesn't check the sha and runs the plugin by the
row's tag, which is why CI checks that the tag resolves to the bundle's plugin digest.

## Changing the storefront

Build your image and push it to a registry you own (public, or add a pull secret):

```bash
podman build -t quay.io/<you>/oct-storefront:dev -f Containerfile .
podman push quay.io/<you>/oct-storefront:dev
```

On a lab cluster with the storefront installed, swap in your image:

```bash
oc set image deploy/oct-storefront -n oct-storefront plugin=quay.io/<you>/oct-storefront:dev
```

or deploy `deploy/install.yaml` with your image (`sed 's|quay.io/openshift-community-tools/oct-storefront:[^ ]*|quay.io/<you>/oct-storefront:dev|' deploy/install.yaml | oc apply -f -`).

**Catalog service** (`catalog-service/`): build it with
`podman build -t quay.io/<you>/oct-storefront-catalog:dev -f catalog-service/Containerfile catalog-service/`
and swap it with `oc set image deploy/catalog-service -n oct-storefront catalog-service=quay.io/<you>/oct-storefront-catalog:dev`.

The storefront is at **Community Tools** in the console. After pushing a new
`:dev` image, restart the pod (`oc rollout restart deploy/oct-storefront -n oct-storefront`)
and reload the console.

Not able to test on a cluster? Say so in the pull request and describe what you
checked instead. A maintainer tests it before the release.

## Rules

- **PatternFly 6** components only. Do not import PatternFly CSS; the console provides it.
- **Translations:** every UI string goes through `t('...')` and has an entry in
  `locales/en/plugin__oct-storefront.json`. `yarn check-i18n --fix` adds missing ones.
- **No environment-specific values:** no hostnames, IPs, StorageClasses, cluster
  URLs or tokens in code, catalog entries or docs.
- **Add and Update apply manifests with the signed-in user's credentials.** Do not
  give the storefront or the catalog service broader cluster permissions.
- **Security:** declare what an extension needs in `spec.security`, keep RBAC
  minimal, and use `backend-security-kit` for backends. See
  [docs/security-model.md](docs/security-model.md) and the Security section of
  [docs/extension-standard.md](docs/extension-standard.md). Report vulnerabilities
  privately ([SECURITY.md](SECURITY.md)), not in public issues.
- **Stats fail open:** download counts and ratings must never block browsing or installing.
- **Wording:** this is a community project; do not describe it as official Red Hat software.
- [AGENTS.md](AGENTS.md) describes the design in detail. It is also the guide
  for AI coding assistants, which are welcome; please review what they produce.

## Releases (maintainers)

Leave these to the maintainers. Do not change them in a pull request:

- the storefront version in `package.json` (both places), `src/utils/catalog-types.ts`,
  README, AGENTS.md, `deploy/install.yaml` and `deploy/upgrade.yaml`
- the storefront's own catalog rows (self rows, `catalog/tools/oct-storefront.yaml`) and
  `scripts/gen-upgrade-yaml.py` output
- storefront and catalog-service images (`<version>-ocp4.22` and `-ocp4.21`;
  published tags are never overwritten) and git tags

Catalog rows for your own extension's new versions are welcome in pull requests,
once their images are public.

## License

By contributing you agree that your contribution is licensed under the
[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0), the license of this project.
