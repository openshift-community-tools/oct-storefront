# OpenShift Community Tools (OCT storefront)

**Community project. Not officially supported by Red Hat.** Unofficial catalog for OpenShift Console extensions.

This repository is the **storefront**: left-nav **Community Tools** and category hubs (Compute, Storage, Network, Management). Extensions such as Bare Metal Hosts (`oct-baremetal`), Network Bond (`oct-network-bond`), Banner (`oct-banner`), and Windows Builder (`oct-windows-builder`) are separate ConsolePlugins.

- **Plugin ID:** `oct-storefront`
- **OpenShift:** 4.22 (PatternFly 6)
- **Images:** `quay.io/openshift-community-tools/oct-storefront:1.8.0-ocp4.22` (plugin UI; also publish `:1.8.0-ocp4.21`) and `quay.io/openshift-community-tools/oct-storefront-catalog:1.2.0-ocp4.22` / `-ocp4.21` (catalog-service; no webpack UI)

## Install (one command)

Cluster-admin.

```bash
oc apply -f https://raw.githubusercontent.com/openshift-community-tools/oct-storefront/main/deploy/install.yaml
```

Then:

1. **Hard-refresh** the OpenShift Console (Ctrl+Shift+R on Linux/Windows, Cmd+Shift+R on macOS). Dynamic plugins are cached; a normal reload is often not enough.
2. Open **Community Tools** in the Administrator left nav.
3. Use **Add** on a tile to install that extension.

This apply installs **only** the storefront. It does **not** install `oct-baremetal` or `oct-network-bond`.

Apply creates ConfigMaps `community-tools-cache` and `community-tools-external` empty: the storefront seeds the cache on the first hub load from the catalog bundled in its image and refreshes it from the public catalog, and writes the external tools list when you add one, so re-applying changes neither the tile list nor your external tools. Re-applying over a storefront installed with an older `install.yaml` (before 1.8.0) removes, once, the keys that file set: the catalog cache is seeded again (download counts, ratings and installed versions are kept), but the external tools list is emptied. To keep it, first run `oc -n oct-storefront annotate configmap community-tools-external kubectl.kubernetes.io/last-applied-configuration-`. **Plugin code** (Choose version, tile icons, copy) lives in the webpack image and changes only when the Deployment **image tag** in `install.yaml` changes. Keep `imagePullPolicy` IfNotPresent. Do not retag the only install tag to ship new JS — bump storefront semver and point `install.yaml` at a new combined tag (for example `1.2.3-ocp4.22`). A catalog-only commit reaches clusters through the public catalog once it is seeded (within the 1 h sync), not through apply, and never changes storefront **chrome**.

## Architecture

| Component | Description |
| --- | --- |
| Plugin UI (`src/`, `console-extensions.json`) | Four hub pages (Compute, Storage, Network, Management) registered as `console.page/route`. Tiles rendered by `CategoryHubPage` → `ExtensionTile`. |
| Catalog-service (`catalog-service/`, Go 1.22) | In-cluster HTTP(S) sidecar proxying public catalog and stats. Proxy: `/api/proxy/plugin/oct-storefront/catalog-service`. |
| ConfigMap `community-tools-cache` | Seeded from bundled `catalog/community.yaml`; refreshed from public catalog. Fail-open: cached/bundled on error. Keys: `community.yaml`, `stats.json`, `sync.json`, `installed.json`. |
| Tile icons (`src/utils/tile-icons.ts`) | Bundled SVGs resolved by `spec.icon` → `metadata.name` → `consolePlugin`. |

Navigation uses `useNavigate` from `react-router-dom-v5-compat` (React Router v6 bridge over the Console's v5 host). Hub routes registered via `console-extensions.json`; tile **Open** calls `navigate(tool.spec.href)`.

## Add an extension

1. Copy [`docs/extension-template/`](docs/extension-template/) into a new repo named `oct-<name>`.
2. Publish **public** container images whose tags are `<semver>-ocp<major.minor>` (for example `:1.1.0-ocp4.22`) **and the matching `-ocp4.21` tag**. List those exact tags on `spec.versions[].image`. Always publish both OpenShift minors (same digest if bits match). Do not catalog `:1.1.0` if only `:4.22` exists. Bare `:4.22` / `:1.1.0` may stay as extra aliases.
3. Set `spec.href` to a route from the extension `console-extensions.json`. If Add needs more than Namespace/Deployment/Service/ConsolePlugin, put the full YAML in `catalog/deploy/oct-<name>.yaml` — including **every required PVC** (created before Deployments). Omit PVC `storageClassName` to use the cluster default; Add lets the installer pick a StorageClass. Optional CommunityTool `spec.storageClassName` or PVC annotation `communitytools.io/storage-class`.
4. **Bare Metal Hosts:** Add checks Metal3 `watchAllNamespaces` and can enable it with the user’s console credentials (recommended switch). Inventory warns if it is still false and hosts sit outside `openshift-machine-api`.
5. Open a PR in this repo that adds your tool's file, `catalog/tools/oct-<name>.yaml`, and the regenerated [`catalog/community.yaml`](catalog/community.yaml) (`python3 scripts/gen-catalog.py`; never edit `community.yaml` by hand). Ship an original tile SVG in `src/assets/tiles/`, register it in `src/utils/tile-icons.ts`, and set `spec.icon` in your tool's file.

**Add can succeed while the plugin never becomes Ready** (Open then 404s). Confirm the plugin Deployment is Running. Canonical checklist: [docs/extension-standard.md](docs/extension-standard.md).

## Security

Extensions are installed with a cluster admin's credentials, so the storefront shows what each one will create before you install it (the **review screen**: privilege level, permissions with the author's reasons, Routes, images, findings) and applies exactly what you reviewed. Everything else is opt-in:

- **For cluster admins:** [docs/security-guide.md](docs/security-guide.md): reading the review screen, the **Cluster policy** page (Community Tools → any hub → View the cluster policy), policy examples, turning on backend permission checks per extension, rolling out the admission policy pack (warn → watch → enforce), and troubleshooting.
- **For extension authors:** [docs/extension-standard.md](docs/extension-standard.md#security), including a migration checklist for existing extensions, and [`backend-security-kit`](backend-security-kit/README.md) for backends.
- **How it works:** [docs/security-model.md](docs/security-model.md). **Reporting a vulnerability:** [SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): setup, `yarn verify`, testing on your own cluster, the project rules and what maintainers do at release.

Do **not** hardcode environment-specific values (StorageClass names, VLANs/CIDRs, lab domains, node names, cluster URLs). Omit the field for the cluster default, read the live object, or use the value chosen at **Add**. Agents: `.cursor/rules/oct-no-env-hardcoding.mdc`.

## Public images (required)

Every catalog `spec.versions[].image` — and any related discovery or sidecar image the extension pulls — must be **public** (for example a public Quay repository) **and the listed combined tag must exist**.

Private or unpublished tags break `oc apply` and tile **Add** on other clusters: those clusters cannot pull your image. Community Add has no pull secret. Do not ship a catalog tile that points at a private repo or a tag that was never published.

## Quick start (developers)

```bash
yarn install
yarn build
```
