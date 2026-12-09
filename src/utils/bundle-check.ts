import { loadAll } from 'js-yaml';
import { compareSemver } from './catalog-types';

/**
 * `quay.io/org/oct-x:1.2.3-ocp4.22` -> `1.2.3`.
 * A digest-pinned reference keeps its tag for humans and tooling
 * (`quay.io/org/oct-x:1.2.3-ocp4.22@sha256:...` -> `1.2.3`); a digest with no
 * tag (`quay.io/org/oct-x@sha256:...`) has no version and returns undefined.
 */
export function semverFromImage(image: string): string | undefined {
  const ref = image.split('@')[0];
  if (ref.lastIndexOf(':') <= ref.lastIndexOf('/')) return undefined;
  const tag = ref.slice(ref.lastIndexOf(':') + 1);
  const m = tag.match(/^v?(\d+\.\d+\.\d+)(?:-ocp\d+\.\d+)?$/);
  return m ? m[1] : undefined;
}

type BundleDoc = {
  kind?: string;
  metadata?: { name?: string };
  spec?: { template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } } };
};

function bundleDocs(yaml: string): BundleDoc[] {
  try {
    return (loadAll(yaml || '') as BundleDoc[]).filter((d) => d && typeof d === 'object');
  } catch {
    return [];
  }
}

/** The plugin image in a deploy bundle: the `plugin` (else first) container of the Deployment named after the plugin. */
export function bundlePluginImage(yaml: string, pluginName: string): string {
  const dep = bundleDocs(yaml).find((d) => d.kind === 'Deployment' && d.metadata?.name === pluginName);
  const containers = dep?.spec?.template?.spec?.containers || [];
  return (containers.find((c) => c.name === 'plugin') || containers[0])?.image || '';
}

/**
 * The image of the container named `plugin` in the one Deployment named after the plugin,
 * or '' (none, or more than one of either: ambiguous). How a packaged upstream project's
 * plugin image is found (its repository isn't named after the tool): no fallback to another
 * container, as render-module-bundle.sh --upstream.
 */
export function pluginContainerImage(yaml: string, pluginName: string): string {
  const deps = bundleDocs(yaml).filter((d) => d.kind === 'Deployment' && d.metadata?.name === pluginName);
  if (deps.length !== 1) return '';
  const plugins = (deps[0].spec?.template?.spec?.containers || []).filter((c) => c?.name === 'plugin');
  return plugins.length === 1 ? plugins[0].image || '' : '';
}

/** Semver of the plugin image in a deploy bundle. */
export function bundleVersion(yaml: string, pluginName: string): string | undefined {
  const image = bundlePluginImage(yaml, pluginName);
  return image ? semverFromImage(image) : undefined;
}

/**
 * True when a bundle carries more than the plugin: a companion Deployment
 * (orchestrator, discovery service, ...) or a CRD. Installing another version
 * from such a bundle only swaps the plugin image, so the companions stay at
 * the bundle's version.
 */
export function bundleHasCompanions(yaml: string, pluginName: string): boolean {
  return bundleDocs(yaml).some(
    (d) => d.kind === 'CustomResourceDefinition' || (d.kind === 'Deployment' && d.metadata?.name !== pluginName),
  );
}

/**
 * Why `version` cannot be installed from this bundle, or '' when it can.
 * A bundle with companions matches one tool release. Installing any other
 * version from it only swaps the plugin image: a newer version would run the
 * new plugin against old companions and RBAC, an older one the old plugin
 * against new ones, and either is recorded as done. Plugin-only tools are
 * unaffected, in both directions.
 */
export function bundleBlocker(displayName: string, pluginName: string, bundled: string, version?: string): string {
  if (!version || !bundleHasCompanions(bundled, pluginName)) return '';
  const have = bundleVersion(bundled, pluginName);
  const cmp = have ? compareSemver(version, have) : 0;
  if (cmp > 0) {
    return `${displayName} ${version} needs a newer Community Tools Storefront: this one only has the ${have} manifests. Update the storefront first.`;
  }
  if (cmp < 0) {
    return `${displayName} ${version} can't be installed by this storefront: it only has the ${have} manifests, and installing another version would mix versions.`;
  }
  return '';
}

/** A row's deploySHA256: 64 hex characters (CI writes lowercase). */
export const SHA256_HEX = /^[0-9a-f]{64}$/i;

/**
 * sha256 (lowercase hex) of a manifest's text as UTF-8 bytes, with Web Crypto. For a
 * file that is valid UTF-8 these are exactly the file's bytes: catalog-service returns
 * them as a JSON string and the browser decodes it (see verifyBundleSha256). Throws when
 * Web Crypto is unavailable (it needs a secure context, and the console is served over HTTPS).
 */
export async function bundleSha256(text: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("This browser can't compute sha256 (Web Crypto needs the console to be served over HTTPS), so the manifest can't be verified.");
  }
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Throws unless `text`, the manifest fetched from `url`, has sha256 `want` (the row's
 * deploySHA256). Hash the text as fetched, before anything parses or re-serializes it.
 *
 * The bytes: catalog-service reads the file (Go's transport undoes gzip; nothing else
 * changes the body) and returns it as a JSON string. Go's encoder keeps valid UTF-8 as it is
 * (CR, LF, a BOM and `<>&` survive, escaped or not, and JSON.parse restores them) and
 * replaces invalid bytes with U+FFFD. The browser decodes the JSON as UTF-8, and the BOM it
 * strips can only be at the start of the body, which is `{`. So for a valid UTF-8 file,
 * TextEncoder gives back exactly the file's bytes, and the hash equals `sha256sum` of the
 * file, which is what CI and the render script compute (CI also requires valid UTF-8). A
 * file that isn't valid UTF-8 comes back altered and fails here: closed, never applied.
 */
export async function verifyBundleSha256(text: string, want: string, url: string): Promise<void> {
  const expected = want.trim().toLowerCase();
  if (!SHA256_HEX.test(expected)) {
    throw new Error(`The catalog's deploySHA256 for ${url} is not a sha256 (64 hex characters): "${want}". Nothing was installed.`);
  }
  const got = await bundleSha256(text);
  if (got !== expected) {
    throw new Error(
      `The manifest at ${url} has sha256 ${got}, but the catalog pins ${expected}. It isn't the reviewed file, so nothing was installed.`,
    );
  }
}

/**
 * Why this storefront is too old for a catalog row that sets `minStorefront`, or ''.
 * Rows use it when their manifest needs something only newer storefronts can apply
 * (for example a NetworkPolicy). Older storefronts ignore the field entirely.
 */
export function storefrontBlocker(displayName: string, running: string, minStorefront?: string): string {
  const min = (minStorefront || '').trim();
  if (!min || compareSemver(running, min) >= 0) return '';
  return `${displayName} needs storefront ${min} or newer (this is ${running}). Update the storefront first.`;
}
