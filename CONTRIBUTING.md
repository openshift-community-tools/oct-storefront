# Contributing to the OCT Storefront

Thanks for helping. The storefront is the catalog and installer of OpenShift
Community Tools (OCT), a community project that is not officially supported by
Red Hat. Pick your path:

- **Add or update an extension** (most common): your tool lives in its own
  repository, and its catalog entry is one file here, `catalog/tools/oct-<name>.yaml`.
  Follow **[Building an OCT extension](docs/extension-standard.md)**, which covers
  everything from an empty repository to an installed, updatable tool: the plugin,
  images, manifests, backends, `spec.security`, the release bundle, the catalog pull
  request and what CI checks. Start from
  [`docs/extension-template/`](docs/extension-template/).
- **Change the storefront itself**: the plugin UI under `src/`, the
  `catalog-service/` Go service, `backend-security-kit/`, the scripts and CI. Read
  [AGENTS.md](AGENTS.md), which describes the design in detail, then
  [Changing the storefront](#changing-the-storefront) below.

For larger changes, open an issue first so we can agree on the approach.

## Setup

Requirements: Node.js 20, Corepack (it provides the Yarn version pinned in
`package.json`), Python 3 with PyYAML and `skopeo` for the catalog checks, and Go
(version in `catalog-service/go.mod`) for the catalog service and the kit.

```bash
corepack enable
yarn install
yarn verify                    # type check, translation keys, repository rules, unit tests, production build
yarn security-check --strict   # the security ratchet over every bundle the catalog installs
scripts/validate-catalog.sh    # catalog consistency, including that every listed image tag is public
cd catalog-service && go vet ./... && go test ./...
```

The same checks run in GitHub Actions on every pull request. A pull request
can be merged when they pass and a maintainer has reviewed it.

## Adding or updating an extension

The guide is [docs/extension-standard.md](docs/extension-standard.md); its
[checklist](docs/extension-standard.md#6-checklist) is what reviewers check. In short:

- Your extension lives in its own repository, named `oct-<name>`. A plugin-only tool
  can live anywhere. A tool with a backend or companions (CRDs, more Deployments, RBAC)
  releases its own install bundle from the `openshift-community-tools` organization:
  develop and test it in your own repository, with images in a public registry of your
  own; when it is ready, open an issue here asking for hosting. A maintainer creates the
  repository in `openshift-community-tools` and gives you write access; push your history
  there (pushed commits keep their SHAs). A GitHub transfer also works if you want to keep
  issues and stars; a maintainer arranges the permission it needs. The maintainer also
  creates its Quay repositories under `quay.io/openshift-community-tools`. Pushing release
  images there and merging the catalog pull request need the organization's access: a
  maintainer does them, or you where you have been given it. Render the real bundle and
  tag only once the repository is in the organization.
- Open the catalog pull request from your fork of this repository.
- **Images are public**, tagged `<semver>-ocp4.21`, `<semver>-ocp4.22` and `<semver>-ocp5.0` on one
  build (a tool that supports only some OpenShift minors sets `spec.minOpenShift` or
  `spec.maxOpenShift` and publishes those). Community Add has no pull secret.
- A project whose code stays in its author's repository can be offered as a
  **packaged upstream project**: a packaging repository in the organization releases it,
  and its catalog entry names the upstream with `spec.upstream` (the guide's section 2).
  A plugin-only tool may set `spec.upstream` too, as credit only (the tile's author and
  "Report an issue" link): its rows stay plain plugin-only rows.
- The catalog pull request changes your tool's file, `catalog/tools/oct-<name>.yaml`
  (rows printed by `scripts/render-module-bundle.sh` for a tool with a bundle), and
  the regenerated `catalog/community.yaml` (`python3 scripts/gen-catalog.py`; never
  edit it by hand). A new tool also adds its original tile icon to
  `src/assets/tiles/` and registers it in `src/utils/tile-icons.ts`.
- Run `yarn security-check --strict --local-bundles` and `scripts/validate-catalog.sh`
  before opening the pull request.
- A release of your tool needs no storefront release. An existing tool that installs
  from a file in `catalog/deploy/` (every existing plugin-only tool) bumps that file's
  plugin image in the same pull request; other changes to the file wait for a
  storefront release. After the merge, a maintainer seeds the public API.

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
and hard-reload the console. The cache re-seeds from the catalog in the image only
when the running `STOREFRONT_VERSION` is newer than the cache's `bundled-version`, so
to see catalog changes in a dev build of the same version, remove the cached catalog
(stats and installed versions are kept):
`oc -n oct-storefront patch configmap community-tools-cache --type json -p '[{"op":"remove","path":"/data/community.yaml"}]'`.
Only `oct-storefront` serves the UI and the bundled catalog; `catalog-service` is a
separate Deployment and restarts only when its own image changes.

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
  [docs/security-model.md](docs/security-model.md) and the
  [Security section](docs/extension-standard.md#security) of the extension guide. Report vulnerabilities
  privately ([SECURITY.md](SECURITY.md)), not in public issues.
- **Stats fail open:** download counts and ratings must never block browsing or installing.
- **Wording:** this is a community project; do not describe it as official Red Hat software.
- [AGENTS.md](AGENTS.md) describes the storefront's design in detail and is the guide
  for AI coding assistants changing the storefront; for extensions, point them at
  [docs/extension-standard.md](docs/extension-standard.md). Assistants are welcome;
  please review what they produce.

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
