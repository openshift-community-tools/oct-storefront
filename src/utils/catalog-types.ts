/** CommunityTool YAML / JSON schema. Keep in sync with docs/extension-standard.md and AGENTS.md. */
import type { SecurityLevel } from './security-profile';
import type { SecuritySpec } from './security-spec';

export const COMMUNITY_TOOL_API = 'communitytools.io/v1alpha1';
/** @deprecated alias — same value as COMMUNITY_TOOL_API */
export const COMMUNITY_TOOL_API_ALIAS = COMMUNITY_TOOL_API;
export const STOREFRONT_NS = 'oct-storefront';
export const CACHE_CONFIGMAP = 'community-tools-cache';
export const EXTERNAL_CONFIGMAP = 'community-tools-external';
export const PLUGIN_ID = 'oct-storefront';
/** Running storefront version — single source of truth. Must match package.json consolePlugin.version. */
export const STOREFRONT_VERSION = '1.10.0';
export const CATALOG_PROXY = '/api/proxy/plugin/oct-storefront/catalog-service';
export const DEFAULT_CHANNEL = 'stable';

export type ToolCategory = 'compute' | 'storage' | 'network' | 'management';

/**
 * A packaged upstream project (spec.upstream): the code lives in its author's repository,
 * and an OCT packaging repository releases it as a module-owned bundle. On a tool with
 * plugin-only rows it is credit only (the tile's author and issues link). Every field is
 * required; URLs are https (parseUpstream drops the block otherwise).
 */
export type UpstreamProject = {
  /** The upstream project's repository. */
  git: string;
  /** Who wrote it, as the tile shows it ("by <author>"). */
  author: string;
  /** Where users report bugs (the tile's "Report an issue" link). */
  issues: string;
};
export type ToolSource = 'community' | 'external';
export type CatalogSort = 'name' | 'downloads' | 'rating';

export type CommunityToolSpec = {
  displayName: string;
  description: string;
  category: ToolCategory;
  /** Bundled catalog entries are community; user-injected entries are always external. */
  source: ToolSource;
  git?: string;
  image?: string;
  /** ConsolePlugin CR name and consoles.operator.openshift.io spec.plugins entry. */
  consolePlugin: string;
  /** Console route opened by the Open link when the plugin is enabled. */
  href?: string;
  /**
   * Catalog tile mark. Prefer a bundled key (`tiles/oct-<name>.svg`) resolved by
   * the storefront webpack map — not a GitHub-raw or lab URL. Data URLs are OK
   * for external YAML. Plugin id is a fallback when this is omitted.
   */
  icon?: string;
  /** OpenShift versions this extension was validated on (e.g. "4.22"). Derived from versions[] when omitted. */
  validatedOn: string[];
  minOpenShift?: string;
  maxOpenShift?: string;
  deployURL?: string;
  deployYAML?: string;
  /**
   * Optional StorageClass for PVCs in the install bundle (Add UI default).
   * Empty / omitted uses the cluster default. PVC annotation
   * `communitytools.io/storage-class` is the YAML-level equivalent.
   */
  storageClassName?: string;
  /** Channel used when Add does not pin a semver. Default: stable. */
  defaultChannel?: string;
  /** Optional YAML pin. Add installs this semver if it matches the cluster OCP. */
  pinVersion?: string;
  /** Channel names (metadata). Selection uses versions[].channel. */
  channels?: Record<string, Record<string, unknown>>;
  /**
   * Two axes: extension semver (`version`) and OpenShift minors (`openshift`).
   * Image tags are `<semver>-ocp<major.minor>`. Add defaults to the newest stable
   * semver whose openshift list includes the cluster, then pulls that row's image.
   * Pinning `version` / `pinVersion` is the Add default, not a lock: the user can
   * still pick another compatible semver in the tile version menu.
   */
  versions?: ToolVersion[];
  /**
   * Optional security declaration (docs/security-model.md). Advisory: the storefront
   * derives the real profile from the manifests. Missing means "Not declared".
   */
  security?: SecuritySpec;
  /**
   * Set for a packaged upstream project: its module-owned rows' plugin image is the
   * upstream's own, named by the `plugin` container of the Deployment named after
   * consolePlugin and pinned by digest in the row (docs/extension-standard.md, "Packaged
   * upstream projects"). On plugin-only rows it is credit only; their images follow the
   * usual rules.
   */
  upstream?: UpstreamProject;
  /**
   * In memory only, never serialized: set when the catalog is read if the tool is
   * not in this storefront's bundled catalog (it came only from the public API).
   */
  publicOnly?: boolean;
};

export type ToolVersion = {
  /** Extension semver, e.g. "1.1.0". Empty on legacy OCP-only rows. */
  version?: string;
  /** Release channel. Default: stable. */
  channel?: string;
  /** OpenShift minor(s) this image supports. String or list. */
  openshift: string | string[];
  minOpenShift?: string;
  maxOpenShift?: string;
  image?: string;
  gitRef?: string;
  deployURL?: string;
  /**
   * sha256 (64 lowercase hex) of the file at deployURL. Set on module-owned rows, whose
   * deployURL is a bundle the module publishes at its own release tag (AGENTS.md
   * "Module-owned bundles"); CI fetches the file and checks it. From 1.8.0 the storefront
   * verifies it too (resolveDeployYaml) and installs the bundle without the plugin image
   * swap, with the images it pins; 1.7.0 ignores the field. Paired with deployURL: never one
   * without the other's source.
   */
  deploySHA256?: string;
  deployYAML?: string;
  /** Oldest storefront that can install this row (e.g. it needs a newer kind). */
  minStorefront?: string;
  /** Per-version security declaration; replaces spec.security for this row. */
  security?: SecuritySpec;
};

export type CommunityTool = {
  apiVersion: typeof COMMUNITY_TOOL_API | string;
  kind: 'CommunityTool' | string;
  metadata: { name: string };
  spec: CommunityToolSpec;
};

export type ExtensionStats = {
  downloads: number;
  ratingSum: number;
  ratingCount: number;
  clusterRating?: number;
  publicDownloads?: number;
  publicRatingAverage?: number;
  publicRatingCount?: number;
};

export type StatsMap = Record<string, ExtensionStats>;

export type SyncStatus = {
  ok: boolean;
  source: 'public' | 'cache' | 'bundled';
  checkedAt?: string;
  message?: string;
};

export type InstalledRecord = {
  version: string;
  channel?: string;
  image?: string;
};

export type InstalledMap = Record<string, InstalledRecord>;

export type PublicCatalogExtension = {
  id: string;
  displayName?: string;
  description?: string;
  category?: ToolCategory;
  source?: ToolSource;
  git?: string;
  image?: string;
  consolePlugin?: string;
  href?: string;
  icon?: string;
  validatedOn?: string[];
  minOpenShift?: string;
  maxOpenShift?: string;
  defaultChannel?: string;
  pinVersion?: string;
  storageClassName?: string;
  versions?: ToolVersion[];
  /** Raw declaration from the API; parsed with parseSecurity before use. */
  security?: unknown;
  /** Raw spec.upstream from the API; parsed with parseUpstream before use. */
  upstream?: unknown;
  downloads?: number;
  rating?: { average?: number; count?: number };
};

export type PublicCatalog = {
  apiVersion?: string;
  kind?: string;
  generatedAt?: string;
  extensions?: PublicCatalogExtension[];
};

export type CatalogItem = {
  id: string;
  tool: CommunityTool;
  stats: ExtensionStats;
  installed: boolean;
  enabled: boolean;
  /** The Console config can't be read, so whether an installed tool is enabled is unknown. */
  enabledUnknown?: boolean;
  installedVersion?: string;
  updateAvailable?: ToolVersion;
  /**
   * Newer version this storefront cannot install (see installBlock). storefrontFix: a
   * newer storefront would install it (the tile says "update the storefront first").
   */
  updateBlocked?: { version: string; reason: string; storefrontFix: boolean };
  /** Distinct compatible semvers for this cluster, newest first. */
  compatibleSemvers?: string[];
  /**
   * For a tool that isn't installed: the version one-click Add would install on this
   * cluster, and whether it is the newest compatible one (addVersionFor).
   */
  addVersion?: { version: string; latest: boolean };
  /**
   * Derived privilege level of the default install manifest, when it is known
   * without fetching (bundled or inline YAML). Advisory, for the tile label.
   */
  securityLevel?: SecurityLevel;
  /** From the public catalog only, not in this storefront's bundled catalog. */
  publicOnly?: boolean;
};

export const CATEGORIES: ToolCategory[] = ['compute', 'storage', 'network', 'management'];

export function emptyStats(): ExtensionStats {
  return { downloads: 0, ratingSum: 0, ratingCount: 0 };
}

export function ratingAverage(stats: ExtensionStats, preferPublic: boolean): number {
  if (preferPublic && stats.publicRatingCount && stats.publicRatingCount > 0) {
    return stats.publicRatingAverage || 0;
  }
  if (stats.ratingCount <= 0) return 0;
  return stats.ratingSum / stats.ratingCount;
}

export function downloadCount(stats: ExtensionStats, preferPublic: boolean): number {
  if (preferPublic && typeof stats.publicDownloads === 'number') {
    return stats.publicDownloads;
  }
  return stats.downloads;
}

export function parseVersionFilter(version: string): string {
  const m = version.trim().match(/^(\d+\.\d+)/);
  return m ? m[1] : version.trim();
}

export function openshiftList(row: ToolVersion): string[] {
  const raw = row.openshift;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map(parseVersionFilter).filter(Boolean);
}

export function versionLabel(row: ToolVersion): string {
  const ocp = openshiftList(row).join(', ');
  if (row.version) return ocp ? `${row.version} (OpenShift ${ocp})` : row.version;
  return ocp || row.image || 'default';
}

export function versionKey(row: ToolVersion): string {
  const ocp = openshiftList(row).join(',');
  if (row.version && ocp) return `${row.version}+ocp${ocp}`;
  return row.version || ocp || row.image || '';
}

/** Canonical registry tag: `<semver>-ocp<major.minor>` (e.g. `1.1.0-ocp4.22`). */
/**
 * What spec.upstream means for one row: 'packaged' when the row brings its own manifest
 * (deployURL or deployYAML, on the row or the tool: a packaged upstream project's
 * release, whose bundle runs the upstream's images), 'credit' on a plugin-only row (no
 * manifest of its own: generated manifests or a bundled file, running the row's image),
 * undefined without spec.upstream. The review and the policy word it per row.
 */
export function upstreamRole(tool: CommunityTool, row?: ToolVersion): 'packaged' | 'credit' | undefined {
  if (!tool.spec.upstream) return undefined;
  const own = row?.deployURL?.trim() || row?.deployYAML?.trim() || tool.spec.deployURL?.trim() || tool.spec.deployYAML?.trim();
  return own ? 'packaged' : 'credit';
}

export function combinedImageTag(semver: string, ocpMinor: string): string {
  const v = (semver || '').replace(/^v/, '').trim();
  const ocp = parseVersionFilter(ocpMinor);
  if (!v || !ocp) return '';
  return `${v}-ocp${ocp}`;
}

/**
 * Catalog/install image for a versions[] row.
 * Uses the catalog image when it is already the combined tag; otherwise rewrites a
 * bare `:1.1.0` / `:4.22` alias to `<semver>-ocp<minor>` using the cluster minor
 * when that minor is in the row's openshift list (else the row's only minor).
 */
export function imageForRow(
  row: ToolVersion | undefined,
  clusterMinor?: string,
  fallback?: string,
): string {
  const image = row?.image || fallback || '';
  if (!image || image.includes('@sha256:')) return image;
  const semver = (row?.version || '').replace(/^v/, '').trim();
  if (!semver) return image;
  const listed = row ? openshiftList(row) : [];
  const cluster = parseVersionFilter(clusterMinor || '');
  let ocp = '';
  if (cluster && (listed.length === 0 || listed.includes(cluster))) ocp = cluster;
  else if (listed.length === 1) ocp = listed[0];
  const wanted = combinedImageTag(semver, ocp);
  if (!wanted) return image;
  const lastSlash = image.lastIndexOf('/');
  const lastColon = image.lastIndexOf(':');
  if (lastColon <= lastSlash) return `${image}:${wanted}`;
  return `${image.slice(0, lastColon)}:${wanted}`;
}

/** Newest first: 5.0, 4.22, 4.21. */
export function compareMinorsDesc(a: string, b: string): number {
  const [am, an] = a.split('.').map(Number);
  const [bm, bn] = b.split('.').map(Number);
  return bm - am || bn - an;
}

export function openshiftMinors(spec: CommunityToolSpec): string[] {
  const fromVersions = (spec.versions || []).flatMap((x) => openshiftList(x));
  const fromValidated = (spec.validatedOn || []).map(parseVersionFilter);
  return Array.from(new Set([...fromVersions, ...fromValidated].filter(Boolean)));
}

export function matchesOpenShift(spec: CommunityToolSpec, version: string): boolean {
  if (!version) return true;
  const v = parseVersionFilter(version);
  if (openshiftMinors(spec).includes(v)) return true;
  if (spec.minOpenShift || spec.maxOpenShift) {
    const min = spec.minOpenShift ? parseVersionFilter(spec.minOpenShift) : '';
    const max = spec.maxOpenShift ? parseVersionFilter(spec.maxOpenShift) : '';
    if (min && compareMinor(v, min) < 0) return false;
    if (max && compareMinor(v, max) > 0) return false;
    if (min || max) return true;
  }
  return false;
}

export function versionMatchesCluster(row: ToolVersion, clusterMinor: string): boolean {
  if (!clusterMinor) return true;
  const v = parseVersionFilter(clusterMinor);
  const list = openshiftList(row);
  if (list.includes(v)) return true;
  const min = row.minOpenShift ? parseVersionFilter(row.minOpenShift) : '';
  const max = row.maxOpenShift ? parseVersionFilter(row.maxOpenShift) : '';
  if (min || max) {
    if (min && compareMinor(v, min) < 0) return false;
    if (max && compareMinor(v, max) > 0) return false;
    return Boolean(min || max);
  }
  return list.length === 0;
}

/**
 * SemVer 2.0 precedence: `1.2.0-rc.1 < 1.2.0 < 1.2.1`. Pre-release identifiers
 * compare one by one (numbers numerically and below text); build metadata
 * (`+...`) is ignored. A string that isn't a semver counts as 0.0.0.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  return comparePrerelease(pa.pre, pb.pre);
}

function parseSemver(v: string): { core: [number, number, number]; pre: string[] } {
  const m = (v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return { core: [0, 0, 0], pre: [] };
  return {
    core: [parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0, parseInt(m[3], 10) || 0],
    pre: m[4] ? m[4].split('.') : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  // A release (no pre-release) is newer than any of its pre-releases.
  if (!a.length || !b.length) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const an = /^\d+$/.test(a[i]);
    const bn = /^\d+$/.test(b[i]);
    if (an && bn && Number(a[i]) !== Number(b[i])) return Number(a[i]) - Number(b[i]);
    if (a[i] === b[i] || (an && bn)) continue;
    if (an !== bn) return an ? -1 : 1;
    return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

export function toolVersions(spec: CommunityToolSpec): ToolVersion[] {
  if (spec.versions?.length) return spec.versions;
  const validated = spec.validatedOn || [];
  if (validated.length) {
    return validated.map((openshift) => ({
      openshift,
      image: spec.image,
      deployURL: spec.deployURL,
      deployYAML: spec.deployYAML,
      channel: DEFAULT_CHANNEL,
    }));
  }
  if (spec.image || spec.deployURL || spec.deployYAML) {
    return [
      {
        openshift: '',
        image: spec.image,
        deployURL: spec.deployURL,
        deployYAML: spec.deployYAML,
        channel: DEFAULT_CHANNEL,
      },
    ];
  }
  return [];
}

export type VersionPick =
  | { status: 'matched' | 'single'; version: ToolVersion; clusterMinor: string; available: string[] }
  | {
      status: 'choose' | 'unsupported' | 'pinned-incompatible';
      version?: ToolVersion;
      clusterMinor: string;
      available: string[];
    };

export type PickVersionOpts = {
  channel?: string;
  pinVersion?: string;
};

/**
 * Pick a catalog row for Add.
 * Default: newest stable semver whose openshift list includes the cluster minor.
 * Never auto-select an OCP-incompatible row when cluster version is known.
 * pinVersion (or spec.pinVersion) is the default selection, not a lock.
 */
export function pickToolVersion(
  spec: CommunityToolSpec,
  clusterMinor: string,
  opts: PickVersionOpts = {},
): VersionPick {
  const versions = toolVersions(spec);
  const cluster = parseVersionFilter(clusterMinor);
  const channel = opts.channel || spec.defaultChannel || DEFAULT_CHANNEL;
  const pin = opts.pinVersion || spec.pinVersion || '';
  const available = versions.map(versionLabel);

  if (pin) {
    const pinnedRows = versions.filter((row) => row.version === pin);
    if (!pinnedRows.length) {
      return { status: 'unsupported', clusterMinor: cluster, available };
    }
    const pinned =
      (cluster && pinnedRows.find((row) => versionMatchesCluster(row, cluster))) || pinnedRows[0];
    if (cluster && !versionMatchesCluster(pinned, cluster)) {
      return { status: 'pinned-incompatible', version: pinned, clusterMinor: cluster, available };
    }
    return { status: 'matched', version: pinned, clusterMinor: cluster, available };
  }

  const compatible = versions.filter((row) => versionMatchesCluster(row, cluster));
  const onChannel = compatible.filter((row) => (row.channel || DEFAULT_CHANNEL) === channel);
  const pool = onChannel.length ? onChannel : compatible;

  if (cluster && pool.length === 0) {
    return { status: 'unsupported', clusterMinor: cluster, available };
  }

  if (!cluster && versions.length > 1 && pool.length !== 1) {
    return { status: 'choose', clusterMinor: '', available };
  }

  const chosen = newestRelease(pool.length ? pool : versions);
  if (!chosen) {
    return {
      status: 'single',
      version: { openshift: '', image: spec.image, deployURL: spec.deployURL, deployYAML: spec.deployYAML },
      clusterMinor: cluster,
      available,
    };
  }
  return {
    status: pool.length === 1 && !cluster ? 'single' : 'matched',
    version: chosen,
    clusterMinor: cluster,
    available,
  };
}

/** Newest compatible stable (or defaultChannel) newer than the installed semver. Does not auto-apply. */
export function pickAvailableUpdate(
  spec: CommunityToolSpec,
  installedVersion: string | undefined,
  clusterMinor: string,
): ToolVersion | undefined {
  if (!installedVersion) return undefined;
  const picked = pickToolVersion(spec, clusterMinor);
  if (picked.status !== 'matched' && picked.status !== 'single') return undefined;
  const newest = picked.version;
  if (!newest?.version) return undefined;
  if (compareSemver(newest.version, installedVersion) > 0) return newest;
  return undefined;
}

/**
 * Distinct semvers compatible with this cluster (default channel), newest first.
 * Used by the tile version picker. Same pool as Add's default pick.
 */
export function compatibleSemvers(spec: CommunityToolSpec, clusterMinor: string): string[] {
  const versions = toolVersions(spec);
  const cluster = parseVersionFilter(clusterMinor);
  const channel = spec.defaultChannel || DEFAULT_CHANNEL;
  const compatible = versions.filter((row) => versionMatchesCluster(row, cluster));
  const onChannel = compatible.filter((row) => (row.channel || DEFAULT_CHANNEL) === channel);
  const pool = onChannel.length ? onChannel : compatible;
  const unique = Array.from(new Set(pool.map((row) => row.version).filter(Boolean))) as string[];
  unique.sort((a, b) => compareSemver(b, a));
  return unique;
}

/** Catalog row for a semver on this cluster (the matching openshift list). */
export function findVersionForSemver(
  spec: CommunityToolSpec,
  semver: string,
  clusterMinor: string,
): ToolVersion | undefined {
  if (!semver) return undefined;
  const matches = toolVersions(spec).filter((row) => row.version === semver);
  if (!matches.length) return undefined;
  const cluster = parseVersionFilter(clusterMinor);
  if (cluster) {
    const hit = matches.find((row) => versionMatchesCluster(row, cluster));
    if (hit) return hit;
  }
  return matches[0];
}

export function findToolVersion(spec: CommunityToolSpec, key: string): ToolVersion | undefined {
  return toolVersions(spec).find(
    (row) =>
      versionKey(row) === key ||
      versionLabel(row) === key ||
      row.version === key,
  );
}

export function detectWindowOpenShiftVersion(): string {
  try {
    const flags = (window as unknown as { SERVER_FLAGS?: { releaseVersion?: string } }).SERVER_FLAGS;
    return parseVersionFilter(flags?.releaseVersion || '');
  } catch {
    return '';
  }
}

function newestRelease(rows: ToolVersion[]): ToolVersion | undefined {
  if (!rows.length) return undefined;
  return [...rows].sort((a, b) => {
    const sem = compareSemver(b.version || '', a.version || '');
    if (sem !== 0) return sem;
    const ao = openshiftList(a)[0] || '';
    const bo = openshiftList(b)[0] || '';
    return compareMinor(bo, ao);
  })[0];
}

function compareMinor(a: string, b: string): number {
  const [am, ai] = a.split('.').map((n) => parseInt(n, 10) || 0);
  const [bm, bi] = b.split('.').map((n) => parseInt(n, 10) || 0);
  if (am !== bm) return am - bm;
  return ai - bi;
}
