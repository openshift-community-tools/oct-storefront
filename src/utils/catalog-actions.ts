import {
  k8sCreate,
  k8sGet,
  k8sListItems,
  k8sPatch,
  K8sResourceCommon,
} from '@openshift-console/dynamic-plugin-sdk';
import bundledCommunityYaml from '../../catalog/community.yaml';
import bmhDeployYaml from '../../catalog/deploy/oct-baremetal.yaml';
import bondDeployYaml from '../../catalog/deploy/oct-network-bond.yaml';
import bannerDeployYaml from '../../catalog/deploy/oct-banner.yaml';
import windowsBuilderDeployYaml from '../../catalog/deploy/oct-windows-builder.yaml';
import storageBenchDeployYaml from '../../catalog/deploy/oct-storage-bench.yaml';
import odfMacvlansDeployYaml from '../../catalog/deploy/oct-odf-macvlans.yaml';
import helloWorldDeployYaml from '../../catalog/deploy/oct-hello-world.yaml';
import bridgeDeployYaml from '../../catalog/deploy/oct-network-bridge.yaml';
import dhcpDeployYaml from '../../catalog/deploy/oct-network-dhcp.yaml';
import vlanDeployYaml from '../../catalog/deploy/oct-network-vlan.yaml';
import shiftOnShiftVirtDeployYaml from '../../catalog/deploy/oct-shift-on-shift-virt.yaml';
import mustGatherDeployYaml from '../../catalog/deploy/oct-must-gather.yaml';
import {
  ConfigMapModel,
  ConsoleOperatorModel,
  DeploymentModel,
  modelForKind,
  ValidatingAdmissionPolicyBindingModel,
} from './k8s-models';
import { ADMISSION_PARAMS_CONFIGMAP, AdmissionBinding, AdmissionParams, parseAdmissionParams } from './policy-view';
import {
  bundleBlocker,
  bundlePluginImage,
  bundleVersion,
  semverFromImage,
  SHA256_HEX,
  storefrontBlocker,
  verifyBundleSha256,
} from './bundle-check';
import {
  CACHE_CONFIGMAP,
  CommunityTool,
  DEFAULT_CHANNEL,
  emptyStats,
  EXTERNAL_CONFIGMAP,
  ExtensionStats,
  InstalledMap,
  InstalledRecord,
  PLUGIN_ID,
  PublicCatalogExtension,
  StatsMap,
  STOREFRONT_NS,
  STOREFRONT_VERSION,
  SyncStatus,
  ToolVersion,
  compareSemver,
  compatibleSemvers,
  findToolVersion,
  findVersionForSemver,
  imageForRow,
  openshiftList,
  pickToolVersion,
  upstreamRole,
} from './catalog-types';
import {
  mergePublicIntoTool,
  parseToolList,
  toCommunityYaml,
  toolFromPublic,
} from './parse-tools';
import { ADMISSION_KINDS, admissionProblems } from './admission';
import { adoptedCrdNote, crdOwnershipProblems, CrdState, preLabelCrds } from './crd-rules';
import {
  applyYaml,
  applyVersionImage,
  EXTENSION_LABEL,
  extensionLabelValue,
  generatePluginManifests,
  missingNamespaces,
  RETRY_BACKOFF_MS,
  sleep,
  splitYamlDocs,
  updatesExisting,
} from './apply-yaml';
import {
  DEFAULT_POLICY,
  Decision,
  evaluate,
  parsePolicy,
  Policy,
  POLICY_CONFIGMAP,
  POLICY_KEY,
  telemetryAllows,
} from './policy';
import { deriveProfile, rbacDiff, SecurityProfile } from './security-profile';
import type { SecuritySpec } from './security-spec';
import { fetchDeployYaml, fetchPublicCatalog, postPublicDownload, postPublicRating } from './public-catalog';
import {
  ensureProvisioningWatchAllNamespaces,
  formatWatchAllNamespacesPatchError,
  isBareMetalHostsTool,
  SKIP_WATCH_ALL_NAMESPACES_WARNING,
} from './metal3-provisioning';

const BUNDLED_DEPLOY: Record<string, string> = {
  'oct-baremetal': bmhDeployYaml,
  'oct-network-bond': bondDeployYaml,
  'oct-banner': bannerDeployYaml,
  'oct-windows-builder': windowsBuilderDeployYaml,
  'oct-storage-bench': storageBenchDeployYaml,
  'oct-odf-macvlans': odfMacvlansDeployYaml,
  'oct-hello-world': helloWorldDeployYaml,
  'oct-network-bridge': bridgeDeployYaml,
  'oct-network-dhcp': dhcpDeployYaml,
  'oct-network-vlan': vlanDeployYaml,
  'oct-shift-on-shift-virt': shiftOnShiftVirtDeployYaml,
  'oct-must-gather': mustGatherDeployYaml,
};

type ConfigMapKind = K8sResourceCommon & { data?: Record<string, string> };
type ConsoleKind = K8sResourceCommon & { spec?: { plugins?: string[] } };

function parseStats(raw?: string): StatsMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as StatsMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function parseSync(raw?: string): SyncStatus {
  if (!raw) return { ok: false, source: 'bundled' };
  try {
    return JSON.parse(raw) as SyncStatus;
  } catch {
    return { ok: false, source: 'bundled' };
  }
}

export function bundledCommunityTools(): CommunityTool[] {
  return parseToolList(bundledCommunityYaml, 'community');
}

function firstLine(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0];
}

/**
 * The community catalog from the cache ConfigMap. A corrupt community.yaml falls
 * back to the bundled catalog and adds a warning instead of throwing: this runs
 * while rendering, so an exception would take the hub pages down.
 */
export function toolsFromCache(cm?: ConfigMapKind, warnings?: string[]): CommunityTool[] {
  const yaml = cm?.data?.['community.yaml'];
  if (!yaml) return bundledCommunityTools();
  let parsed: CommunityTool[] = [];
  try {
    parsed = parseToolList(yaml, 'community');
  } catch (e) {
    warnings?.push(
      `The cached catalog (ConfigMap ${CACHE_CONFIGMAP}, key community.yaml) can't be read, so the bundled catalog is shown: ${firstLine(e)}`,
    );
  }
  return parsed.length ? parsed : bundledCommunityTools();
}

/**
 * The community catalog the hub shows (toolsFromCache). With publicCatalog: off it leaves
 * out tools that came only from the public catalog, even if an earlier sync left them in
 * the cache.
 */
export function visibleCommunityTools(cm: ConfigMapKind | undefined, publicCatalog: Policy['publicCatalog'] | undefined, warnings?: string[]): CommunityTool[] {
  const tools = toolsFromCache(cm, warnings);
  if (publicCatalog !== 'off') return tools;
  const bundledIds = new Set(bundledCommunityTools().map((t) => t.metadata.name));
  return tools.filter((t) => bundledIds.has(t.metadata.name));
}

/** Externally added tools; throws on a corrupt tools.yaml (the write paths must not overwrite it). */
function parseExternalTools(cm?: ConfigMapKind | null): CommunityTool[] {
  return parseToolList(cm?.data?.['tools.yaml'] || '', 'external').map((t) => ({
    ...t,
    spec: { ...t.spec, source: 'external' as const },
  }));
}

/** Externally added tools for display: a corrupt tools.yaml shows none, with a warning. */
export function externalToolsFromCache(cm?: ConfigMapKind, warnings?: string[]): CommunityTool[] {
  try {
    return parseExternalTools(cm);
  } catch (e) {
    warnings?.push(
      `The external tools list (ConfigMap ${EXTERNAL_CONFIGMAP}, key tools.yaml) can't be read, so external tools are hidden: ${firstLine(e)}`,
    );
    return [];
  }
}

export function statsFromCache(cm?: ConfigMapKind): StatsMap {
  return parseStats(cm?.data?.['stats.json']);
}

export function syncFromCache(cm?: ConfigMapKind): SyncStatus {
  return parseSync(cm?.data?.['sync.json']);
}

export function installedFromCache(cm?: ConfigMapKind): InstalledMap {
  const raw = cm?.data?.['installed.json'];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as InstalledMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function recordInstalled(id: string, rec: InstalledRecord): Promise<void> {
  const cm = await getConfigMap(CACHE_CONFIGMAP);
  const map = installedFromCache(cm || undefined);
  map[id] = rec;
  await writeConfigMap(CACHE_CONFIGMAP, { 'installed.json': JSON.stringify(map) });
}

/** A storefront ConfigMap, or null when it doesn't exist. Other errors (403, ...) throw. */
async function getConfigMap(name: string): Promise<ConfigMapKind | null> {
  try {
    return (await k8sGet({ model: ConfigMapModel, name, ns: STOREFRONT_NS })) as ConfigMapKind;
  } catch (e) {
    if (httpCode(e) === 404) return null;
    throw e;
  }
}

export type PolicyState = {
  policy: Policy;
  /** default: no policy ConfigMap; configmap: read it; error: couldn't read it (defaults apply). */
  source: 'default' | 'configmap' | 'error';
  /** Problems to show in a banner (unreadable policy, invalid values). */
  warnings: string[];
};

/**
 * Read the cluster policy. Fails open: any problem yields the defaults plus a
 * warning, never an exception, so a broken policy can't take the catalog down.
 */
export async function loadPolicy(): Promise<PolicyState> {
  try {
    const cm = (await k8sGet({ model: ConfigMapModel, name: POLICY_CONFIGMAP, ns: STOREFRONT_NS })) as ConfigMapKind;
    const warnings: string[] = [];
    const policy = parsePolicy(cm?.data?.[POLICY_KEY], warnings);
    return { policy, source: 'configmap', warnings };
  } catch (err) {
    const e = err as { json?: { code?: number; reason?: string }; code?: number; message?: string };
    if (e?.json?.code === 404 || e?.json?.reason === 'NotFound' || e?.code === 404) {
      return { policy: { ...DEFAULT_POLICY }, source: 'default', warnings: [] };
    }
    const why = e?.message || String(err);
    return {
      policy: { ...DEFAULT_POLICY },
      source: 'error',
      warnings: [`Could not read the cluster policy (${why}); using the defaults.`],
    };
  }
}

function httpCode(err: unknown): number | undefined {
  const e = err as { json?: { code?: number }; code?: number; response?: { status?: number } };
  return e?.json?.code ?? e?.response?.status ?? (typeof e?.code === 'number' ? e.code : undefined);
}

export type PolicyView = PolicyState & {
  /** null when the user may not list ValidatingAdmissionPolicyBindings (cluster-scoped). */
  admissionBindings: AdmissionBinding[] | null;
  /** present: settings read; missing: no ConfigMap (rules that need it are skipped); hidden: no access. */
  admissionParams: { state: 'present' | 'missing' | 'hidden'; params?: AdmissionParams };
};

/**
 * Everything the read-only Cluster policy page shows. Like loadPolicy it never
 * throws: what the user can't read is reported as unknown/hidden.
 */
export async function loadPolicyView(): Promise<PolicyView> {
  const [policyState, bindings, params] = await Promise.all([
    loadPolicy(),
    k8sListItems<K8sResourceCommon & { spec?: { policyName?: string; validationActions?: string[] } }>({
      model: ValidatingAdmissionPolicyBindingModel,
      queryParams: {},
    }).then(
      (items) =>
        items.map((b) => ({ policyName: b.spec?.policyName || '', validationActions: b.spec?.validationActions || [], labels: b.metadata?.labels || {} })),
      () => null,
    ),
    k8sGet({ model: ConfigMapModel, name: ADMISSION_PARAMS_CONFIGMAP, ns: STOREFRONT_NS }).then(
      (cm) => ({ state: 'present' as const, params: parseAdmissionParams((cm as ConfigMapKind)?.data) }),
      (err) => ({ state: httpCode(err) === 404 ? ('missing' as const) : ('hidden' as const) }),
    ),
  ]);
  return { ...policyState, admissionBindings: bindings, admissionParams: params };
}

async function writeConfigMap(name: string, data: Record<string, string>): Promise<void> {
  const existing = await getConfigMap(name);
  if (!existing) {
    await k8sCreate({
      model: ConfigMapModel,
      data: {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name,
          namespace: STOREFRONT_NS,
          labels: { 'app.kubernetes.io/part-of': 'oct-storefront' },
        },
        data,
      },
    });
    return;
  }
  if (!existing.data) {
    await k8sPatch({
      model: ConfigMapModel,
      resource: existing,
      data: [{ op: 'add', path: '/data', value: data }],
    });
    return;
  }
  const patches = Object.keys(data).map((key) => ({
    op: existing.data?.[key] === undefined ? 'add' : 'replace',
    path: `/data/${key.replace(/\//g, '~1')}`,
    value: data[key],
  }));
  await k8sPatch({ model: ConfigMapModel, resource: existing, data: patches });
}

export async function ensureCacheSeeded(): Promise<void> {
  const existing = await getConfigMap(CACHE_CONFIGMAP);
  const cachedVersion = existing?.data?.['bundled-version'];
  const needsSeed = !existing?.data?.['community.yaml'];
  // Only an upgrade re-seeds. A tab still running an older storefront must not
  // put its older catalog back (the two would re-seed back and forth).
  const needsReseed = !needsSeed && compareSemver(STOREFRONT_VERSION, cachedVersion || '') > 0;

  if (!needsSeed && !needsReseed) return;

  const data: Record<string, string> = {
    'community.yaml': bundledCommunityYaml,
    'bundled-version': STOREFRONT_VERSION,
    'sync.json': JSON.stringify({
      ok: false,
      source: 'bundled',
      checkedAt: new Date().toISOString(),
      message: needsReseed
        ? `Re-seeded: storefront upgraded ${cachedVersion || 'unknown'} → ${STOREFRONT_VERSION}.`
        : 'Seeded from the plugin bundle.',
    } as SyncStatus),
  };
  // Only a cache without stats gets empty ones: re-applying deploy/install.yaml over a cache
  // an older install.yaml created removes community.yaml (so this seeds again), but the
  // local download counts and ratings in stats.json must survive that.
  if (!existing?.data?.['stats.json']) {
    data['stats.json'] = '{}';
  }
  if (needsReseed && existing?.data?.['installed.json']) {
    data['installed.json'] = existing.data['installed.json'];
  }
  try {
    await writeConfigMap(CACHE_CONFIGMAP, data);
  } catch (e) {
    // No cache yet and the create says it exists: another tab seeded it meanwhile.
    if (!existing && httpCode(e) === 409) return;
    throw e;
  }
}

// New releases must reach clusters the same day: an hour keeps the
// "Update available" lag short while reads stay cheap (unthrottled, cached at the edge).
const SYNC_TTL_MS = 60 * 60 * 1000; // 1 hour

/** force skips the SYNC_TTL_MS wait (the hub's "Check for updates"). */
export async function refreshPublicCatalogIntoCache(force = false): Promise<SyncStatus> {
  const { policy } = await loadPolicy();
  if (policy.publicCatalog === 'off') {
    return {
      ok: true,
      source: 'cache',
      checkedAt: new Date().toISOString(),
      message: 'Public catalog sync is turned off by the cluster policy.',
    };
  }
  // Skip sync if the last successful check is younger than SYNC_TTL_MS
  try {
    if (force) throw new Error('forced');
    const cm = await getConfigMap(CACHE_CONFIGMAP);
    const lastSync = syncFromCache(cm || undefined);
    if (lastSync.ok && lastSync.checkedAt) {
      const age = Date.now() - new Date(lastSync.checkedAt).getTime();
      if (age < SYNC_TTL_MS) {
        return lastSync;
      }
    }
  } catch {
    /* proceed with sync */
  }

  const result = await fetchPublicCatalog();
  const checkedAt = new Date().toISOString();
  if (!result.ok || !result.catalog) {
    const status: SyncStatus = {
      ok: false,
      source: 'cache',
      checkedAt,
      message: result.reason || 'Public catalog unreachable.',
    };
    try {
      await writeConfigMap(CACHE_CONFIGMAP, { 'sync.json': JSON.stringify(status) });
    } catch {
      /* fail-open */
    }
    return status;
  }

  const cache = (await getConfigMap(CACHE_CONFIGMAP)) || undefined;
  const current = statsFromCache(cache);
  for (const ext of result.catalog.extensions || []) {
    const id = ext.id || ext.consolePlugin;
    if (!id) continue;
    const prev = current[id] || emptyStats();
    current[id] = {
      ...prev,
      publicDownloads: ext.downloads,
      publicRatingAverage: ext.rating?.average,
      publicRatingCount: ext.rating?.count,
    };
  }

  const status: SyncStatus = {
    ok: true,
    source: 'public',
    checkedAt,
    message: result.catalog.generatedAt
      ? `Public catalog generatedAt ${result.catalog.generatedAt}`
      : 'Synced from public catalog.',
  };

  const data: Record<string, string> = {
    'stats.json': JSON.stringify(current),
    'sync.json': JSON.stringify(status),
  };
  // A tab still running an older storefront than the cluster's must not put its older
  // bundled catalog back (like ensureCacheSeeded); it only updates the stats. The cluster's
  // version is the deployed one (the storefront Deployment's image tag); when that is
  // unknown, the storefront's installed.json record (Change version can go back to an
  // older storefront), else the one that seeded the cache.
  const deployed = await deployedStorefront();
  const clusterVersion = deployed?.version || installedFromCache(cache)[PLUGIN_ID]?.version || cache?.data?.['bundled-version'] || '';
  if (compareSemver(STOREFRONT_VERSION, clusterVersion) >= 0) {
    const byId = new Map(bundledCommunityTools().map((t) => [t.metadata.name, t]));
    for (const raw of result.catalog.extensions || []) {
      const ext = policy.publicCatalog === 'metadata-only' ? withoutRemoteManifests(raw) : raw;
      const id = ext.id || ext.consolePlugin;
      if (!id) continue;
      const existing = byId.get(id);
      const next = existing ? mergePublicIntoTool(existing, ext) : toolFromPublic(ext);
      if (next) byId.set(id, next);
    }
    data['community.yaml'] = toCommunityYaml(Array.from(byId.values()));
  }
  await writeConfigMap(CACHE_CONFIGMAP, data);
  // Best effort: users who may not write the cache still get the sync.
  if (deployed) await refreshStorefrontRecord(deployed).catch(() => undefined);
  return status;
}

/**
 * Brings the storefront's own installed.json entry to the deployed version (an oc apply
 * upgrade doesn't update it). Read right before the write, and written only if the
 * ConfigMap is unchanged since (resourceVersion); a conflict reads it again once.
 */
async function refreshStorefrontRecord(deployed: { version: string; image: string }): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const cm = await getConfigMap(CACHE_CONFIGMAP);
    const installed = installedFromCache(cm || undefined);
    const record = installed[PLUGIN_ID];
    if (!cm || !record || record.version === deployed.version) return;
    try {
      await k8sPatch({
        model: ConfigMapModel,
        resource: cm,
        data: [
          { op: 'test', path: '/metadata/resourceVersion', value: cm.metadata?.resourceVersion },
          {
            op: 'replace',
            path: '/data/installed.json',
            value: JSON.stringify({ ...installed, [PLUGIN_ID]: { ...record, version: deployed.version, image: deployed.image } }),
          },
        ],
      });
      return;
    } catch (e) {
      const code = httpCode(e);
      if ((code !== 409 && code !== 422) || attempt > 0) throw e;
    }
  }
}

type DeploymentLike = K8sResourceCommon & { spec?: { template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } } } };

/** Version and image of a storefront Deployment's plugin container; undefined when its tag has no version (a dev image). */
export function storefrontVersionOf(dep?: DeploymentLike): { version: string; image: string } | undefined {
  const containers = dep?.spec?.template?.spec?.containers || [];
  const image = (containers.find((c) => c.name === 'plugin') || containers[0])?.image || '';
  const version = image ? semverFromImage(image) : undefined;
  return version ? { version, image } : undefined;
}

/** The storefront tile's installed version: the deployed one, else its own record, else this tab's. */
export function storefrontTileVersion(deployed: string | undefined, record: string | undefined): string {
  return deployed || record || STOREFRONT_VERSION;
}

/**
 * The installed version a tile shows for a tool other than the storefront: its installed.json
 * record, else the version read from its running Deployment. When the ConsolePlugin list is
 * readable, only for a tool that is installed (its ConsolePlugin exists or is enabled): a
 * tool deleted by hand keeps its installed.json record but isn't installed. When the list
 * can't be read (not yet loaded, or no access), the record is shown as before.
 */
export function tileInstalledVersion(s: { installed: boolean; pluginsKnown: boolean; record?: string; detected?: string }): string | undefined {
  if (s.pluginsKnown && !s.installed) return undefined;
  return s.record || (s.installed ? s.detected : undefined);
}

/** Why a watched storefront ConfigMap can't be read, or '' (also when it doesn't exist yet: not seeded). */
export function cacheReadError(err: unknown): string {
  if (!err || httpCode(err) === 404) return '';
  const e = err as { message?: string; json?: { message?: string } };
  return e?.json?.message || e?.message || String(err);
}

/** The storefront version deployed on the cluster, or undefined when it can't be read. */
async function deployedStorefront(): Promise<{ version: string; image: string } | undefined> {
  try {
    return storefrontVersionOf((await k8sGet({ model: DeploymentModel, name: PLUGIN_ID, ns: STOREFRONT_NS })) as DeploymentLike);
  } catch {
    return undefined;
  }
}

async function patchStats(mutator: (stats: StatsMap) => void): Promise<void> {
  const cm = await getConfigMap(CACHE_CONFIGMAP);
  const stats = statsFromCache(cm || undefined);
  mutator(stats);
  await writeConfigMap(CACHE_CONFIGMAP, { 'stats.json': JSON.stringify(stats) });
}

/**
 * Count an Add (never an Update). The public counter only gets community tools,
 * and only when the cluster policy's telemetry setting allows it.
 */
/** Telemetry is off until the policy is known (a missing policy argument means unknown). */
const NO_TELEMETRY: Policy = { ...DEFAULT_POLICY, telemetry: 'off' };

export async function incrementDownloads(
  id: string,
  source: 'community' | 'external',
  policy: Policy = NO_TELEMETRY,
  clusterHash?: string,
): Promise<void> {
  await patchStats((stats) => {
    const cur = stats[id] || emptyStats();
    cur.downloads = (cur.downloads || 0) + 1;
    stats[id] = cur;
  });
  if (source === 'community' && telemetryAllows(policy, 'download')) {
    void postPublicDownload(id, clusterHash);
  }
}

export async function setClusterRating(
  id: string,
  rating: number,
  source: 'community' | 'external',
  clusterHash?: string,
  policy: Policy = NO_TELEMETRY,
): Promise<void> {
  const stars = Math.min(5, Math.max(1, Math.round(rating)));
  await patchStats((stats) => {
    const cur = stats[id] || emptyStats();
    if (cur.clusterRating) {
      cur.ratingSum = Math.max(0, (cur.ratingSum || 0) - cur.clusterRating + stars);
    } else {
      cur.ratingSum = (cur.ratingSum || 0) + stars;
      cur.ratingCount = (cur.ratingCount || 0) + 1;
    }
    cur.clusterRating = stars;
    stats[id] = cur;
  });
  if (source === 'community' && clusterHash && telemetryAllows(policy, 'rating')) {
    // Awaited (bounded by its timeout, errors ignored) so the caller can refresh the
    // public average right after.
    await postPublicRating(id, stars, clusterHash);
  }
}

export async function saveExternalTool(tool: CommunityTool): Promise<void> {
  const nextTool: CommunityTool = {
    ...tool,
    spec: { ...tool.spec, source: 'external' },
  };
  const cm = await getConfigMap(EXTERNAL_CONFIGMAP);
  const existing = parseExternalTools(cm);
  const next = [...existing.filter((t) => t.metadata.name !== nextTool.metadata.name), nextTool];
  await writeConfigMap(EXTERNAL_CONFIGMAP, { 'tools.yaml': toCommunityYaml(next) });
}

/**
 * Add or remove one plugin in the Console's spec.plugins. The patch only applies
 * if spec.plugins is unchanged since it was read (JSON-patch test), so a concurrent
 * change by another admin or an operator is never overwritten: on a conflict it is
 * read again and retried (RETRY_BACKOFF_MS). Status writes (frequent during a plugin rollout) don't
 * conflict. A Console without spec.plugins yet must be wholly unchanged (resourceVersion).
 */
export async function setPluginEnabled(pluginName: string, enabled: boolean): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const cons = (await k8sGet({
      model: ConsoleOperatorModel,
      name: 'cluster',
    })) as ConsoleKind;
    const plugins = cons.spec?.plugins;
    const current = plugins || [];
    const next = enabled
      ? Array.from(new Set([...current, pluginName]))
      : current.filter((p) => p !== pluginName);
    try {
      await k8sPatch({
        model: ConsoleOperatorModel,
        resource: cons,
        data: Array.isArray(plugins)
          ? [
              { op: 'test', path: '/spec/plugins', value: plugins },
              { op: 'replace', path: '/spec/plugins', value: next },
            ]
          : [
              { op: 'test', path: '/metadata/resourceVersion', value: cons.metadata?.resourceVersion },
              { op: 'add', path: '/spec/plugins', value: next },
            ],
      });
      return;
    } catch (e) {
      // 409 Conflict, or 422 when the test op failed: the Console changed meanwhile.
      const code = httpCode(e);
      if ((code !== 409 && code !== 422) || attempt >= RETRY_BACKOFF_MS.length) throw e;
      await sleep(RETRY_BACKOFF_MS[attempt]);
    }
  }
}

/**
 * Why this storefront cannot install `version` correctly, or '' when it can.
 * A tool whose bundle has companions can only be installed at the bundle's
 * version: any other version would only swap the plugin image and leave the
 * companions and RBAC at the bundle's version (and record it as done). Such a
 * version needs its own manifest on the catalog row; a newer one can also
 * come from a newer storefront. Plugin-only tools are unaffected.
 */
export function installBlocker(tool: CommunityTool, version?: ToolVersion): string {
  return installBlock(tool, version)?.reason || '';
}

/** Why installBlocker refuses a version, and whether a newer storefront is the fix (the tile then says so). */
export type InstallBlock = { reason: string; storefrontFix: boolean };

/** installBlocker's reason, with whether updating the storefront would help; undefined when it can install it. */
export function installBlock(tool: CommunityTool, version?: ToolVersion): InstallBlock | undefined {
  if (!version) return undefined;
  const tooOld = storefrontBlocker(tool.spec.displayName, STOREFRONT_VERSION, version.minStorefront);
  if (tooOld) return { reason: tooOld, storefrontFix: true };
  const unpinnable = pinProblem(tool, version);
  if (unpinnable) return { reason: unpinnable, storefrontFix: false };
  if (version.deployYAML?.trim() || version.deployURL) return undefined;
  const bundled = BUNDLED_DEPLOY[tool.metadata.name] || BUNDLED_DEPLOY[tool.spec.consolePlugin];
  if (bundled) {
    const reason = bundleBlocker(tool.spec.displayName, tool.spec.consolePlugin, bundled, version.version);
    // Only a version newer than the bundle can come from a newer storefront.
    const have = bundleVersion(bundled, tool.spec.consolePlugin);
    return reason ? { reason, storefrontFix: !have || compareSemver(version.version || '', have) > 0 } : undefined;
  }
  return withoutOwnManifest(tool, version);
}

/**
 * A row with no manifest of its own when the storefront has no bundled file for the tool
 * either. If the tool's other rows bring manifests (a module that releases its own
 * bundles, say), generated plugin-only manifests would run this version's plugin against
 * the rest of the tool at another version, so it is refused. A tool-level deployYAML or
 * deployURL is every row's own manifest. External tools, whose authors may list
 * plugin-only versions next to fuller ones, and the storefront itself (whose rows the
 * policy can strip: manifestsWithheld explains that on the review screen) are left alone.
 * A newer storefront can only help a tool in its bundled catalog, not a public-only one.
 */
function withoutOwnManifest(tool: CommunityTool, version: ToolVersion): InstallBlock | undefined {
  if (tool.spec.source === 'external' || tool.metadata.name === PLUGIN_ID) return undefined;
  if (tool.spec.deployYAML?.trim() || tool.spec.deployURL) return undefined;
  // This row has none, so any row with a manifest is another version's (or another minor's).
  if (!(tool.spec.versions || []).some((v) => v.deployYAML?.trim() || v.deployURL)) return undefined;
  const storefrontFix = bundledCommunityTools().some((t) => t.metadata.name === tool.metadata.name);
  const name = `${tool.spec.displayName}${version.version ? ` ${version.version}` : ''}`;
  return {
    reason: `${name} has no install manifest in this catalog, while the tool's other versions bring their own, so the storefront won't install it from generated plugin-only manifests. ${storefrontFix ? 'Install another version, or update the storefront first.' : 'Install another version.'}`,
    storefrontFix,
  };
}

/**
 * The version picker's choices that installBlocker refuses, keyed by choice (a semver on
 * this cluster, or a row label when the cluster version is unknown), and one note per
 * distinct reason, for the picker to disable and explain them.
 */
export function pickerBlockers(
  tool: CommunityTool,
  choices: string[],
  clusterMinor: string,
  byLabel = false,
): { blocked: Record<string, string>; notes: string[] } {
  const blocked: Record<string, string> = {};
  const groups = new Map<string, { reason: string; others: string[] }>();
  for (const choice of choices) {
    const row = byLabel ? findToolVersion(tool.spec, choice) : findVersionForSemver(tool.spec, choice, clusterMinor);
    const reason = installBlocker(tool, row);
    if (!reason) continue;
    blocked[choice] = reason;
    // Reasons that differ only in the version they name make one note.
    const key = row?.version ? reason.replace(` ${row.version} `, ' ') : reason;
    const group = groups.get(key);
    if (group) group.others.push(choice);
    else groups.set(key, { reason, others: [] });
  }
  const notes = Array.from(groups.values()).map((g) =>
    g.others.length ? `${g.reason} The same applies to ${g.others.join(', ')}.` : g.reason,
  );
  return { blocked, notes };
}

/**
 * The version one-click Add installs: `picked` (the default pick), or, when
 * installBlocker refuses it, the newest compatible version this storefront can
 * install. null when none can (the picker then shows why).
 */
export function installableDefault(tool: CommunityTool, picked: ToolVersion | undefined, clusterMinor: string): ToolVersion | undefined | null {
  if (!installBlocker(tool, picked)) return picked;
  for (const semver of compatibleSemvers(tool.spec, clusterMinor)) {
    const row = findVersionForSemver(tool.spec, semver, clusterMinor);
    if (row && !installBlocker(tool, row)) return row;
  }
  return null;
}

/**
 * The version a tile shows for a tool that isn't installed: the one one-click Add would
 * install on this cluster (the default pick, through installableDefault, as the hub's
 * requestAdd does), and whether it is the newest compatible one ("Latest") or not (a
 * pinVersion, or newer versions this storefront can't install). undefined when Add would
 * open the picker without a default (cluster version unknown with several rows, none for
 * this OpenShift minor, a pin that doesn't fit) or nothing is installable.
 */
export function addVersionFor(tool: CommunityTool, clusterMinor: string): { version: string; latest: boolean } | undefined {
  const picked = pickToolVersion(tool.spec, clusterMinor);
  if (picked.status !== 'matched' && picked.status !== 'single') return undefined;
  const row = installableDefault(tool, picked.version, clusterMinor);
  if (!row?.version) return undefined;
  return { version: row.version, latest: row.version === compatibleSemvers(tool.spec, clusterMinor)[0] };
}

/** What catalogLoading decides from. */
export type CatalogLoadingInput = {
  /** The cache ConfigMap watch has answered (the ConfigMap, or an error such as 404). */
  cacheLoaded: boolean;
  /** cacheReadError: an unreadable cache never loads, so nothing waits for it. */
  cacheError: string;
  /** The watched cache's sync.json. */
  sync: SyncStatus;
  /** The hub's mount sync (ensureCacheSeeded, then refreshPublicCatalogIntoCache) is still running. */
  startupPending: boolean;
  /** What that sync returned (undefined when it failed). */
  startupStatus?: SyncStatus;
};

/**
 * Whether the hub is still loading the synced catalog, so the actions that read versions
 * from it (Add, Update, Choose version, Change version) and the tiles' version lines wait.
 * Until then the tiles show the bundled catalog (toolsFromCache's fallback), and a picker
 * opened then would offer only the bundled versions.
 *
 * Only a cache that holds the bundled seed (sync source "bundled": just seeded, or
 * re-seeded after a storefront upgrade, or no cache yet) waits: while the mount sync runs,
 * and after it synced from the public catalog until the watch has delivered what it
 * wrote. A cache an earlier sync filled never waits, so routine hourly syncs don't
 * disable anything. Everything else fails open: the cache's catalog is what there is.
 * The hub latches the answer (loadingStep): once false, it stays false for the page.
 */
export function catalogLoading(s: CatalogLoadingInput): boolean {
  if (s.cacheError) return false;
  if (!s.cacheLoaded) return true;
  if (s.sync.source !== 'bundled') return false;
  if (s.startupPending) return true;
  const done = s.startupStatus;
  const wrote = done?.ok && done.source === 'public' && done.checkedAt ? Date.parse(done.checkedAt) : NaN;
  if (Number.isNaN(wrote)) return false;
  const seen = s.sync.checkedAt ? Date.parse(s.sync.checkedAt) : NaN;
  return !(seen >= wrote);
}

/** How long after the mount sync finished the hub waits for the synced catalog at most. */
export const CATALOG_LOADING_CAP_MS = 15000;

/** How long after the hub mounted it waits at most, even if the mount sync never finishes. */
export const CATALOG_LOADING_MOUNT_CAP_MS = 60000;

/**
 * One step of the hub's loading latch. settled: loading was already false once on this
 * page after the mount sync; capped: CATALOG_LOADING_CAP_MS have passed since the mount
 * sync finished, or CATALOG_LOADING_MOUNT_CAP_MS since the hub mounted. Once settled, later
 * cache contents (a sync.json with an older checkedAt from a tab whose clock is behind,
 * out-of-order writes, a removed sync.json) never disable the actions again. It never
 * settles while the mount sync runs: on the first load after a storefront upgrade the
 * watch first delivers the old cache, which the mount sync then re-seeds, and that seed
 * must wait.
 */
export function loadingStep(settled: boolean, input: CatalogLoadingInput & { capped: boolean }): { loading: boolean; settled: boolean } {
  if (settled || input.capped) return { loading: false, settled: true };
  const loading = catalogLoading(input);
  return { loading, settled: !loading && !input.startupPending };
}

/**
 * Why a row's deploySHA256 can't pin what would be installed, or '': inline deployYAML on
 * the row or the tool (which the sha doesn't cover), no deployURL of its own, or a value
 * that isn't a sha256.
 */
function pinProblem(tool: CommunityTool, version?: ToolVersion): string {
  const sha256 = version?.deploySHA256?.trim();
  if (!sha256) return '';
  const what = `${tool.spec.displayName}${version?.version ? ` ${version.version}` : ''} pins its manifest by deploySHA256`;
  if (version?.deployYAML?.trim()) return `${what} but its catalog row also carries deployYAML, which the sha256 doesn't cover.`;
  if (tool.spec.deployYAML?.trim()) return `${what} but the tool also carries deployYAML, which the sha256 doesn't cover.`;
  if (!version?.deployURL) return `${what} but its catalog row has no deployURL of its own.`;
  if (!SHA256_HEX.test(sha256)) return `${what} but "${sha256}" is not a sha256 (64 hex characters).`;
  return '';
}

/**
 * The manifest a row pins with deploySHA256: its own deployURL and the sha (lowercase).
 * undefined for a row without a sha. Throws for a row whose sha can't pin what would be
 * installed (installBlocker refuses those too, so pickers disable them).
 */
export function pinnedManifest(tool: CommunityTool, version?: ToolVersion): { url: string; sha256: string } | undefined {
  const problem = pinProblem(tool, version);
  if (problem) throw new Error(`${problem} Nothing was installed.`);
  const sha256 = version?.deploySHA256?.trim().toLowerCase();
  return sha256 && version?.deployURL ? { url: version.deployURL, sha256 } : undefined;
}

/** What an install applies, and where it was fetched from (`url`), with the sha it was verified against. */
export type ResolvedManifest = { yaml: string; url?: string; sha256?: string };

/**
 * The manifests an install applies (AGENTS.md "How Add and Update apply manifests").
 * From 1.8.0, a row with deploySHA256 installs exactly the file at its deployURL: the
 * fetched text is hashed before anything parses it, a mismatch throws (before any review;
 * no policy setting changes that), and the text is returned unchanged, without the plugin
 * image swap, so the images the bundle pins, the plugin's included, are what runs. Other
 * rows get the selected version's plugin image set on the plugin Deployment
 * (applyVersionImage), as before. prepareInstall takes `url` and `sha256` from here, so the
 * review and the policy see the source that was really used.
 */
export async function resolveDeployYaml(
  tool: CommunityTool,
  version?: ToolVersion,
  clusterMinor?: string,
): Promise<ResolvedManifest> {
  const image = imageForRow(version, clusterMinor, tool.spec.image);
  const deployYAML = version?.deployYAML || tool.spec.deployYAML;
  const deployURL = version?.deployURL || tool.spec.deployURL;
  const blocker = installBlocker(tool, version);
  if (blocker) throw new Error(blocker);
  const pinned = pinnedManifest(tool, version);
  if (pinned) {
    const fetched = await fetchDeployYaml(pinned.url);
    if (!fetched.ok || !fetched.yaml) throw new Error(fetched.reason || `Could not fetch deploy YAML from ${pinned.url}`);
    await verifyBundleSha256(fetched.yaml, pinned.sha256, pinned.url);
    return { yaml: fetched.yaml, url: pinned.url, sha256: pinned.sha256 };
  }
  // A row's own manifest is version-specific, so it wins over the bundle,
  // which only matches the release this storefront was built with.
  let yaml = '';
  let url: string | undefined;
  if (deployYAML?.trim()) yaml = deployYAML;
  else if (deployURL) {
    const fetched = await fetchDeployYaml(deployURL);
    if (fetched.ok && fetched.yaml) yaml = fetched.yaml;
    else throw new Error(fetched.reason || `Could not fetch deploy YAML from ${deployURL}`);
    url = deployURL;
  } else {
    const bundled = BUNDLED_DEPLOY[tool.metadata.name] || BUNDLED_DEPLOY[tool.spec.consolePlugin];
    if (bundled) yaml = bundled;
  }
  if (!yaml && image) {
    yaml = generatePluginManifests({
      consolePlugin: tool.spec.consolePlugin,
      image,
      displayName: tool.spec.displayName,
      version: version?.version,
    });
  }
  if (!yaml) {
    throw new Error('This extension has no deployYAML, deployURL, or image for the selected OpenShift version.');
  }
  return { yaml: applyVersionImage(yaml, tool.spec.consolePlugin, image), url };
}

/** Bundled or spec.deployYAML without fetching deployURL. Used to detect PVCs before Add. */
export function peekDeployYaml(tool: CommunityTool, version?: ToolVersion): string {
  const fromVersion = version?.deployYAML?.trim();
  if (fromVersion) return fromVersion;
  const fromSpec = tool.spec.deployYAML?.trim();
  if (fromSpec) return fromSpec;
  return BUNDLED_DEPLOY[tool.metadata.name] || BUNDLED_DEPLOY[tool.spec.consolePlugin] || '';
}

/** Public catalog entry without remote install manifests (policy publicCatalog: metadata-only). */
export function withoutRemoteManifests(ext: PublicCatalogExtension): PublicCatalogExtension {
  return {
    ...ext,
    versions: (ext.versions || []).map((v) => {
      const row = { ...(v as ToolVersion & { deployUrl?: string; deploySha256?: string }) };
      delete row.deployURL;
      delete row.deployYAML;
      delete row.deployUrl;
      // The sha pins the URL that just went: never leave one without the other.
      delete row.deploySHA256;
      delete row.deploySha256;
      return row;
    }),
  };
}

/** Everything the install review screen shows, and the YAML that will be applied. */
export type PreparedInstall = {
  tool: CommunityTool;
  version?: ToolVersion;
  action: 'add' | 'update';
  /** Exactly what will be applied after review. */
  yaml: string;
  /**
   * Where `yaml` was fetched from, when it was (resolveDeployYaml's source): the row's or
   * tool's deployURL, and the row's deploySHA256 when it pins the file (then verified).
   * `bundled`: the row is exactly the storefront's bundled catalog row (not synced,
   * public-only, edited or external), so its sha is the one this storefront shipped.
   */
  manifest?: { url: string; sha256?: string; bundled: boolean };
  profile: SecurityProfile;
  declared?: SecuritySpec;
  decision: Decision;
  policy: Policy;
  /** Where the policy came from; telemetry stays off when it couldn't be read. */
  policySource: PolicyState['source'];
  policyWarnings: string[];
  /** Rules added or removed compared with the Roles/ClusterRoles on the cluster (updates). */
  rbacChanges: { role: string; added: string[]; removed: string[] }[];
  /** Set when the cluster's current RBAC couldn't be read for the comparison. */
  rbacCompareError?: string;
  /** Why this can't be installed on this cluster at all (independent of policy). */
  problems: string[];
  publicOnly: boolean;
  /** Existing objects without this tool's label that the install takes over (always reviewed). */
  unlabelledExisting: OwnershipReport['unlabelled'];
  /**
   * Existing CustomResourceDefinitions without the label that this install adopts: listed in
   * PRE_LABEL_CRDS (what storefronts before 1.6.0 created) and part-of the tool on the cluster.
   * They are in unlabelledExisting too; addExtension passes them to applyYaml, which adopts no
   * others (and only those PRE_LABEL_CRDS lists for the tool).
   */
  adoptCrds: string[];
  /** Updates: objects labelled as this tool's that the new bundle no longer has. They stay. */
  leftInPlace: string[];
  /** Set when the objects left in place couldn't be listed. */
  leftInPlaceError?: string;
};

/** One object of a bundle and what the cluster has under its name (install preflight). */
export type LiveObject = {
  doc: K8sResourceCommon;
  /** The object on the cluster; unset when it doesn't exist. */
  live?: K8sResourceCommon;
  /** Set when it couldn't be read (anything but "not found"). */
  error?: string;
};

/** GET every object of the bundle. Nothing is changed. */
async function readLiveObjects(docs: K8sResourceCommon[]): Promise<LiveObject[]> {
  return Promise.all(
    docs.map(async (doc): Promise<LiveObject> => {
      const model = modelForKind(doc.kind || '');
      const name = doc.metadata?.name;
      if (!model || !name) return { doc };
      try {
        const ns = model.namespaced ? doc.metadata?.namespace : undefined;
        return { doc, live: (await k8sGet({ model, name, ns })) as K8sResourceCommon };
      } catch (e) {
        return httpCode(e) === 404 ? { doc } : { doc, error: e instanceof Error ? e.message : String(e) };
      }
    }),
  );
}

/**
 * new: doesn't exist yet; owned: labelled as this tool's; unlabelled: exists without
 * the label (for example installed before the storefront labelled objects);
 * other-tool: labelled as another tool's.
 */
export type Ownership = 'new' | 'owned' | 'unlabelled' | 'other-tool';

export function classifyOwnership(live: K8sResourceCommon | undefined, toolId: string): Ownership {
  if (!live) return 'new';
  const owner = live.metadata?.labels?.[EXTENSION_LABEL];
  if (!owner) return 'unlabelled';
  return owner === extensionLabelValue(toolId) ? 'owned' : 'other-tool';
}

/**
 * Whether the tool counts as installed (its unlabelled objects are then adopted quietly):
 * installed.json has it, or its ConsolePlugin exists and is labelled for it, or it is a
 * catalog tool whose ConsolePlugin exists (installs from before the label). An external
 * tool never claims a same-named ConsolePlugin it didn't install.
 */
export function countsAsInstalled(tool: CommunityTool, livePlugin: K8sResourceCommon | undefined, installedMap: InstalledMap): boolean {
  if (installedMap[tool.metadata.name]) return true;
  if (!livePlugin) return false;
  return tool.spec.source !== 'external' || classifyOwnership(livePlugin, tool.metadata.name) === 'owned';
}

function objectText(o: K8sResourceCommon): string {
  const ns = modelForKind(o.kind || '')?.namespaced ? o.metadata?.namespace : undefined;
  return `${o.kind}/${o.metadata?.name}${ns ? ` in ${ns}` : ''}`;
}

export type OwnershipReport = {
  /** Objects labelled as another tool's: the install is refused. */
  conflicts: string[];
  /**
   * Existing objects without the label that the install takes over; `updated` when it
   * changes them; `note` says why it may (a CRD that looks like one an older storefront left, prepareInstall).
   */
  unlabelled: { object: string; updated: boolean; note?: string }[];
  /** Namespaces the bundle has that already exist and aren't this tool's. */
  foreignNamespaces: string[];
};

/**
 * Who owns the bundle's objects that already exist:
 * - labelled as another tool's: a conflict, the install is refused;
 * - an admission object without this tool's label: a conflict too, even for an installed
 *   tool (a platform webhook configuration or the admission pack's binding of the same
 *   name would be replaced, switching its checks off);
 * - unlabelled and cluster-scoped, or outside the tool's own namespace: shown on the
 *   review screen (the install takes them over);
 * - unlabelled in the tool's own namespace, or any unlabelled object of a tool that is
 *   already installed: adopted quietly, so installs from before the label keep updating.
 * CustomResourceDefinitions aren't judged here: crdOwnershipProblems (crd-rules.ts) refuses
 * every existing one that isn't labelled for the tool, installed or not, and prepareInstall
 * lists the few it may adopt.
 * An existing Namespace is the tool's own when it has this tool's label, or no label and
 * the tool is installed; otherwise it is foreign.
 */
export function ownershipReport(objects: LiveObject[], toolId: string, installed: boolean): OwnershipReport {
  const report: OwnershipReport = { conflicts: [], unlabelled: [], foreignNamespaces: [] };
  const classes = objects.map((o) => (o.error ? undefined : classifyOwnership(o.live, toolId)));
  const bundleNamespaces = new Set<string>();
  objects.forEach((o, i) => {
    if (o.doc.kind !== 'Namespace' || !o.doc.metadata?.name) return;
    bundleNamespaces.add(o.doc.metadata.name);
    if (classes[i] === 'other-tool' || (classes[i] === 'unlabelled' && !installed)) {
      report.foreignNamespaces.push(o.doc.metadata.name);
    }
  });
  objects.forEach((o, i) => {
    const kind = o.doc.kind || '';
    if (kind === 'CustomResourceDefinition') return;
    if (classes[i] === 'other-tool') {
      const owner = o.live?.metadata?.labels?.[EXTENSION_LABEL];
      report.conflicts.push(
        `${objectText(o.doc)} already exists and belongs to another tool (${EXTENSION_LABEL}: ${owner}). Installing this would take it over.`,
      );
    } else if (classes[i] === 'unlabelled' && ADMISSION_KINDS.includes(kind)) {
      // No "label it" hint: following it would hand someone else's admission object (a
      // platform webhook configuration, the admission pack's binding) to the tool.
      report.conflicts.push(
        `${objectText(o.doc)} already exists and isn't labelled as this tool's. A tool never takes over an existing admission object: give it a name of its own.`,
      );
    } else if (classes[i] === 'unlabelled' && !installed) {
      const ns = modelForKind(kind)?.namespaced ? o.doc.metadata?.namespace : undefined;
      const inOwnNamespace = !!ns && bundleNamespaces.has(ns) && !report.foreignNamespaces.includes(ns);
      if (!inOwnNamespace) report.unlabelled.push({ object: objectText(o.doc), updated: updatesExisting(kind) });
    }
  });
  return report;
}

/**
 * Kinds checked for objects an update leaves behind. Admission objects too: a dropped
 * webhook keeps intercepting the tool's resources (with failurePolicy Fail, refusing them
 * once its Service is gone) until someone deletes it.
 */
const LEFT_IN_PLACE_KINDS = ['ClusterRole', 'ClusterRoleBinding', 'Role', 'RoleBinding', 'Deployment', 'Service', 'Route', 'NetworkPolicy', ...ADMISSION_KINDS];

/** Objects labelled as the tool's, in every namespace, of LEFT_IN_PLACE_KINDS. */
async function listLabelled(toolId: string): Promise<K8sResourceCommon[]> {
  const value = extensionLabelValue(toolId);
  if (!value) return [];
  const lists = await Promise.all(
    LEFT_IN_PLACE_KINDS.map(async (kind) => {
      const items = await k8sListItems<K8sResourceCommon>({
        model: modelForKind(kind)!,
        queryParams: { labelSelector: { matchLabels: { [EXTENSION_LABEL]: value } } },
      });
      return items.map((item) => ({ ...item, kind }));
    }),
  );
  return ([] as K8sResourceCommon[]).concat(...lists);
}

/** The labelled objects that aren't in the new bundle: an update leaves them on the cluster. */
export function leftInPlace(labelled: K8sResourceCommon[], docs: K8sResourceCommon[]): string[] {
  const inBundle = new Set(docs.map(objectText));
  return labelled
    .map(objectText)
    .filter((o) => !inBundle.has(o))
    .sort();
}

const RBAC_KINDS = ['ClusterRole', 'Role', 'ClusterRoleBinding', 'RoleBinding'];

/**
 * The bundle's roles and bindings as they exist on the cluster now (from the
 * preflight), as a YAML stream (JSON documents), so rbacDiff can compare them with
 * the bundle. Roles that don't exist yet are left out, so all of their rules count
 * as added. Throws when one couldn't be read.
 */
function liveRbacYaml(objects: LiveObject[]): string {
  const docs: string[] = [];
  for (const o of objects) {
    if (!RBAC_KINDS.includes(o.doc.kind || '')) continue;
    if (o.error) throw new Error(o.error);
    if (o.live) docs.push(JSON.stringify(o.live));
  }
  return docs.join('\n---\n');
}

/**
 * Resolve the manifests an install would apply, derive their security profile and
 * evaluate the cluster policy. Nothing is applied. Pass the result's `yaml` to
 * addExtension as `reviewedYaml` so the user gets exactly what they reviewed.
 */
/**
 * Whether what would be installed for this tool and version is exactly what this
 * storefront's bundled catalog says (same image and manifest fields, deploySHA256
 * included: a bundled row with a sha is verified at install, so it counts). The cache
 * ConfigMap the catalog is read from can be written by non-admins with the optional
 * storefront-user role, so anything else is treated as unverified.
 */
export function matchesBundledRow(tool: CommunityTool, version?: ToolVersion, clusterMinor = ''): boolean {
  const bundled = bundledCommunityTools().find((t) => t.metadata.name === tool.metadata.name);
  if (!bundled) return false;
  const same = (a?: string, b?: string) => (a || '').trim() === (b || '').trim();
  if (!same(tool.spec.deployYAML, bundled.spec.deployYAML) || !same(tool.spec.deployURL, bundled.spec.deployURL)) {
    return false;
  }
  if (!version) return same(tool.spec.image, bundled.spec.image);
  // Compare what would be installed on this cluster, not the row's shape: the synced
  // cache keeps one row per version for several minors, the bundle one per minor.
  const minor = clusterMinor || openshiftList(version)[0] || '';
  const candidates = (bundled.spec.versions || []).filter((v) => v.version === version.version);
  const row = candidates.find((v) => !minor || openshiftList(v).length === 0 || openshiftList(v).includes(minor)) || (minor ? undefined : candidates[0]);
  if (!row) return false;
  return (
    imageForRow(row, minor, bundled.spec.image) === imageForRow(version, minor, tool.spec.image) &&
    same(row.deployYAML, version.deployYAML) &&
    same(row.deployURL, version.deployURL) &&
    same(row.deploySHA256?.toLowerCase(), version.deploySHA256?.toLowerCase())
  );
}

/** Only the storefront's own catalog entry (never an external tool of the same name) owns oct-storefront. */
export function ownsStorefrontNamespace(tool: CommunityTool): boolean {
  return tool.metadata.name === 'oct-storefront' && tool.spec.source !== 'external';
}

/**
 * With publicCatalog other than full, a synced or public-only row has had its install
 * manifests removed. Generating plugin manifests instead would install something
 * other than the tool (for the storefront itself, a ConsolePlugin without its
 * catalog-service proxy). True when that would happen: the row has no manifest of
 * its own and no bundled one, and the tool normally ships manifests (its bundled rows
 * have them). A public-only tool can't be told apart from a plain plugin image that
 * never had manifests, so it keeps the earlier behaviour: generated plugin manifests,
 * with the public-catalog reason on the review screen (blocked in enforce).
 */
export function manifestsWithheld(
  tool: CommunityTool,
  version: ToolVersion | undefined,
  ctx: { publicOnly: boolean; unverifiedRow: boolean; publicCatalog: Policy['publicCatalog'] },
): boolean {
  if (ctx.publicCatalog === 'full' || (!ctx.publicOnly && !ctx.unverifiedRow)) return false;
  const hasManifests = Boolean(
    version?.deployYAML?.trim() ||
      tool.spec.deployYAML?.trim() ||
      version?.deployURL ||
      tool.spec.deployURL ||
      BUNDLED_DEPLOY[tool.metadata.name] ||
      BUNDLED_DEPLOY[tool.spec.consolePlugin],
  );
  if (hasManifests) return false;
  const bundledTool = bundledCommunityTools().find((t) => t.metadata.name === tool.metadata.name);
  return Boolean(
    bundledTool?.spec.deployYAML?.trim() ||
      bundledTool?.spec.deployURL ||
      bundledTool?.spec.versions?.some((v) => v.deployYAML?.trim() || v.deployURL),
  );
}

/**
 * Whether a ConsolePlugin looks like a platform's or an operator's, not an earlier OCT
 * install: its name doesn't start with oct-, or a manager label, an OLM label or an
 * owner reference says something else manages it.
 */
function managedElsewhere(plugin: K8sResourceCommon, name: string): boolean {
  const labels = plugin.metadata?.labels || {};
  return (
    !name.startsWith('oct-') ||
    'app.kubernetes.io/managed-by' in labels ||
    Object.keys(labels).some((k) => k === 'olm.managed' || k.startsWith('operators.coreos.com/')) ||
    (plugin.metadata?.ownerReferences?.length || 0) > 0
  );
}

export async function prepareInstall(
  tool: CommunityTool,
  version: ToolVersion | undefined,
  clusterMinor: string,
  action: 'add' | 'update',
): Promise<PreparedInstall> {
  const [{ policy, source: policySource, warnings: policyWarnings }, resolved] = await Promise.all([
    loadPolicy(),
    resolveDeployYaml(tool, version, clusterMinor),
  ]);
  // The source resolveDeployYaml really used: the policy (deploy host, pinning) and the
  // review judge that, never a re-derivation that could disagree with it.
  const { yaml, url: deployURL, sha256: deploySHA256 } = resolved;
  const docs = splitYamlDocs(yaml);
  const [objects, installedMap, labelled] = await Promise.all([
    readLiveObjects(docs),
    // Unreadable: nothing counts as installed (the preflight is then stricter, not looser).
    getConfigMap(CACHE_CONFIGMAP).then((cm) => installedFromCache(cm || undefined), () => ({}) as InstalledMap),
    action === 'update'
      ? listLabelled(tool.metadata.name).then(
          (items) => ({ items, error: undefined }),
          (e) => ({ items: [], error: e instanceof Error ? e.message : String(e) }),
        )
      : { items: [], error: undefined },
  ]);
  const pluginName = tool.spec.consolePlugin;
  // The plugin the install enables (and Remove disables), read even when the bundle doesn't ship it.
  const pluginObj =
    objects.find((o) => o.doc.kind === 'ConsolePlugin' && o.doc.metadata?.name === pluginName) ||
    (await readLiveObjects([{ kind: 'ConsolePlugin', metadata: { name: pluginName } }]))[0];
  const livePlugin = pluginObj.live;
  const installed = countsAsInstalled(tool, livePlugin, installedMap);
  const ownership = ownershipReport(objects, tool.metadata.name, installed);
  const profile = deriveProfile(yaml, {
    ownsStorefrontNamespace: ownsStorefrontNamespace(tool),
    foreignNamespaces: ownership.foreignNamespaces,
  });
  const declared = version?.security || tool.spec.security;
  const bundledIds = new Set(bundledCommunityTools().map((t) => t.metadata.name));
  const publicOnly = tool.spec.source === 'community' && !bundledIds.has(tool.metadata.name);
  const unverifiedRow = tool.spec.source === 'community' && !publicOnly && !matchesBundledRow(tool, version, clusterMinor);

  let rbacChanges: PreparedInstall['rbacChanges'] = [];
  let rbacCompareError: string | undefined;
  if (action === 'update') {
    try {
      rbacChanges = rbacDiff(liveRbacYaml(objects), yaml);
    } catch (e) {
      rbacCompareError = e instanceof Error ? e.message : String(e);
    }
  }
  const problems: string[] = [...ownership.conflicts];
  // An external tool may not take over a ConsolePlugin that is another tool's, or an
  // unlabelled one it has no installed.json record for (its own installs from before
  // the label have one).
  const pluginOwner = livePlugin ? classifyOwnership(livePlugin, tool.metadata.name) : 'new';
  if (tool.spec.source === 'external' && (pluginOwner === 'other-tool' || (pluginOwner === 'unlabelled' && !installedMap[tool.metadata.name]))) {
    const owner = livePlugin?.metadata?.labels?.[EXTENSION_LABEL];
    const refusal = `ConsolePlugin ${pluginName} already exists on this cluster and isn't this tool's${owner ? ` (${EXTENSION_LABEL}: ${owner})` : ''}. An external tool can't take over an existing console plugin: give it its own spec.consolePlugin.`;
    // The label hint only for what looks like an earlier OCT install, never for a platform or operator plugin.
    const hint =
      !owner && livePlugin && !managedElsewhere(livePlugin, pluginName)
        ? ` If this tool installed it before the storefront labelled its objects, label it first: oc label consoleplugin ${pluginName} ${EXTENSION_LABEL}=${extensionLabelValue(tool.metadata.name)}`
        : '';
    problems.push(refusal + hint);
  }
  if (manifestsWithheld(tool, version, { publicOnly, unverifiedRow, publicCatalog: policy.publicCatalog })) {
    problems.push(
      `The cluster policy (publicCatalog: ${policy.publicCatalog}) removed this version's install manifests, and the storefront doesn't generate replacements. Install a version from the storefront's bundled catalog, or ask a cluster admin to set publicCatalog: full.`,
    );
  }
  // The apply engine refuses these too, before applying anything (applyYaml).
  for (const p of admissionProblems(docs)) {
    problems.push(`${p}. Admission objects may check only the tool's own CustomResourceDefinitions.`);
  }
  // The bundle's CRDs: none in a reserved group, and every one that exists labelled for the
  // tool, except those created for it before the label, which the review lists as adopted.
  // applyYaml re-checks before the first write.
  const crdStates = new Map<string, CrdState>(
    objects.filter((o) => o.doc.kind === 'CustomResourceDefinition' && o.doc.metadata?.name).map((o) => [o.doc.metadata!.name!, { live: o.live, error: o.error }]),
  );
  const mine = extensionLabelValue(tool.metadata.name);
  const crds = crdOwnershipProblems(docs, crdStates, {
    mine,
    adoptable: preLabelCrds(tool.metadata.name, { catalogTool: tool.spec.source !== 'external', installed }),
  });
  problems.push(...crds.problems);
  const unlabelledExisting: PreparedInstall['unlabelledExisting'] = [
    ...ownership.unlabelled,
    ...crds.adopted.map((name) => ({ object: `CustomResourceDefinition/${name}`, updated: true, note: adoptedCrdNote(mine) })),
  ];
  const missing = await missingNamespaces(docs);
  if (missing.length) {
    problems.push(
      `Namespace ${missing.join(', ')} does not exist on this cluster, and this tool puts objects there. It may need an operator (for example ODF) installed first.`,
    );
  }
  let decision = evaluate(policy, {
    toolId: tool.metadata.name,
    source: tool.spec.source,
    publicOnly,
    action,
    profile,
    declared,
    deployURL,
    deploySHA256,
    unverifiedRow,
    rbacAdded: rbacChanges.map((r) => ({ role: r.role, added: r.added })),
    rbacCompareError,
    upstream: upstreamRole(tool, version) === 'packaged',
  });
  // Taking over objects that aren't this tool's is always shown, whatever the policy.
  if (unlabelledExisting.length && !decision.review) decision = { ...decision, review: true };
  return {
    tool,
    version,
    action,
    yaml,
    manifest: deployURL
      ? { url: deployURL, sha256: deploySHA256, bundled: tool.spec.source === 'community' && !publicOnly && !unverifiedRow }
      : undefined,
    profile,
    declared,
    decision,
    policy,
    policySource,
    policyWarnings,
    rbacChanges,
    rbacCompareError,
    problems,
    publicOnly,
    unlabelledExisting,
    adoptCrds: crds.adopted,
    leftInPlace: leftInPlace(labelled.items, docs),
    leftInPlaceError: labelled.error,
  };
}

/** The policy to pass for telemetry: none (nothing sent) when it couldn't be read. */
export function telemetryPolicy(prep: Pick<PreparedInstall, 'policy' | 'policySource'>): Policy | undefined {
  return prep.policySource === 'error' ? undefined : prep.policy;
}

export type AddExtensionOpts = {
  storageClassName?: string;
  /**
   * Bare Metal Hosts only. When true (default for that tile), patch
   * Provisioning spec.watchAllNamespaces with the user's console token.
   * When false, still install the plugin and return a warning.
   */
  enableWatchAllNamespaces?: boolean;
  /** Apply exactly this YAML (what the user reviewed) instead of resolving it again. */
  reviewedYaml?: string;
  /** The unlabelled CRDs the review showed as adopted (PreparedInstall.adoptCrds); no others are. */
  adoptCrds?: string[];
  /** add counts a download; update doesn't. Default add. */
  action?: 'add' | 'update';
  /** Cluster policy, for the telemetry setting. */
  policy?: Policy;
  /** Anonymous cluster hash: the public API counts each cluster once per tool. */
  clusterHash?: string;
  /**
   * Runs after the apply succeeded and before the plugin is enabled (for example saving
   * an external tool). A failure stops there: the plugin is not enabled.
   */
  beforeEnable?: () => Promise<void>;
};

export type AddExtensionResult = {
  log: string[];
  warnings: string[];
};

export async function addExtension(
  tool: CommunityTool,
  version?: ToolVersion,
  clusterMinor?: string,
  opts: AddExtensionOpts = {},
): Promise<AddExtensionResult> {
  const warnings: string[] = [];
  if (isBareMetalHostsTool(tool)) {
    if (opts.enableWatchAllNamespaces === false) {
      warnings.push(SKIP_WATCH_ALL_NAMESPACES_WARNING);
    } else {
      try {
        await ensureProvisioningWatchAllNamespaces();
      } catch (e) {
        warnings.push(formatWatchAllNamespacesPatchError(e));
      }
    }
  }
  const yaml = opts.reviewedYaml || (await resolveDeployYaml(tool, version, clusterMinor)).yaml;
  // A row pinned by deploySHA256 installs its bundle without the image swap: record the plugin image the
  // bundle pins (tag@sha256), which is what runs. Other rows run the version's combined tag.
  const image =
    (version?.deploySHA256 && bundlePluginImage(yaml, tool.spec.consolePlugin)) || imageForRow(version, clusterMinor, tool.spec.image);
  const storageClassName =
    opts.storageClassName !== undefined ? opts.storageClassName : tool.spec.storageClassName;
  const log = await applyYaml(yaml, { storageClassName, extensionId: tool.metadata.name, adoptCrds: opts.adoptCrds });
  // Every storefront write comes before enabling the plugin: enabling a new plugin rolls
  // the console within about a second, and console sessions are per pod, so later
  // requests from this page can fail (401). The bookkeeping writes never block the install.
  if ((opts.action || 'add') === 'add') {
    await incrementDownloads(tool.metadata.name, tool.spec.source, opts.policy, opts.clusterHash).catch((e) =>
      warnings.push(`The download wasn't counted: ${firstLine(e)}`),
    );
  }
  await recordInstalled(tool.metadata.name, {
    version: version?.version || '',
    channel: version?.channel || tool.spec.defaultChannel || DEFAULT_CHANNEL,
    image,
  }).catch((e) => warnings.push(`The installed version wasn't recorded (ConfigMap ${CACHE_CONFIGMAP}): ${firstLine(e)}`));
  if (opts.beforeEnable) await opts.beforeEnable();
  // Last: if this fails, the tile offers Enable.
  await setPluginEnabled(tool.spec.consolePlugin, true);
  return { log, warnings };
}

type PluginBackend = K8sResourceCommon & {
  spec?: { backend?: { service?: { name?: string; namespace?: string } } };
};

/**
 * Installed version of an extension the storefront has no installed.json
 * record for (added by hand, by `oc apply`, or before records existed):
 * read the image of the Deployment behind its ConsolePlugin. A catalog row
 * with that exact image wins; otherwise the `<semver>-ocp<minor>` tag is used.
 * Without this no update is ever offered for such installs.
 */
export async function detectInstalledVersion(
  tool: CommunityTool,
  plugin: PluginBackend,
): Promise<string | undefined> {
  const svc = plugin.spec?.backend?.service;
  if (!svc?.name || !svc.namespace) return undefined;
  try {
    const dep = (await k8sGet({ model: DeploymentModel, name: svc.name, ns: svc.namespace })) as K8sResourceCommon & {
      spec?: { template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } } };
    };
    const containers = dep.spec?.template?.spec?.containers || [];
    const image = (containers.find((c) => c.name === 'plugin') || containers[0])?.image || '';
    if (!image) return undefined;
    const row = (tool.spec.versions || []).find((v) => v.version && v.image === image);
    return row?.version || semverFromImage(image);
  } catch {
    return undefined;
  }
}

/** Re-enable without changing the running image (no auto-upgrade). */
export async function enableExtension(tool: CommunityTool): Promise<void> {
  await setPluginEnabled(tool.spec.consolePlugin, true);
}

/**
 * Default Remove: disable this ConsolePlugin only. Its Deployments, ServiceAccounts,
 * roles, bindings and Routes stay on the cluster; other tools are not touched.
 */
export async function removeExtension(tool: CommunityTool): Promise<void> {
  await setPluginEnabled(tool.spec.consolePlugin, false);
}

/** Remove an external tool from the external ConfigMap entirely (and disable the plugin). */
export async function removeExternalTool(toolId: string): Promise<void> {
  const cm = await getConfigMap(EXTERNAL_CONFIGMAP);
  const existing = parseExternalTools(cm);
  const match = existing.find((t) => t.metadata.name === toolId);
  const next = existing.filter((t) => t.metadata.name !== toolId);
  // Written first: disabling the plugin rolls the console, and later requests can fail (401).
  await writeConfigMap(EXTERNAL_CONFIGMAP, { 'tools.yaml': toCommunityYaml(next) });
  if (!match) return;
  try {
    await setPluginEnabled(match.spec.consolePlugin, false);
  } catch (e) {
    // Don't leave an enabled plugin without a tile: put the entry back (best effort).
    const restored = await writeConfigMap(EXTERNAL_CONFIGMAP, { 'tools.yaml': toCommunityYaml(existing) }).then(
      () => true,
      () => false,
    );
    throw new Error(
      `Could not disable console plugin ${match.spec.consolePlugin}: ${firstLine(e)}. ` +
        (restored
          ? `${match.spec.displayName} stays in the external catalog; try again.`
          : `${match.spec.displayName} was already removed from the external catalog: remove ${match.spec.consolePlugin} from spec.plugins of consoles.operator.openshift.io/cluster if it is still listed.`),
    );
  }
}

export function statsFor(id: string, stats: StatsMap): ExtensionStats {
  return stats[id] || emptyStats();
}
