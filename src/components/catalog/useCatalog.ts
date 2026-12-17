import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { K8sResourceCommon, useK8sWatchResource } from '@openshift-console/dynamic-plugin-sdk';
import {
  CACHE_CONFIGMAP,
  CatalogItem,
  CatalogSort,
  CommunityTool,
  EXTERNAL_CONFIGMAP,
  PLUGIN_ID,
  STOREFRONT_NS,
    SyncStatus,
  ToolCategory,
  ToolVersion,
  downloadCount,
  compareMinorsDesc,
  matchesOpenShift,
  openshiftMinors,
  ratingAverage,
  detectWindowOpenShiftVersion,
  pickToolVersion,
  pickAvailableUpdate,
  compatibleSemvers,
} from '../../utils/catalog-types';
import {
  addExtension,
  AddExtensionOpts,
  AddExtensionResult,
  bundledCommunityTools,
  countsAsInstalled,
  loadPolicy,
  peekDeployYaml,
  PolicyState,
  prepareInstall,
  telemetryPolicy,
  PreparedInstall,
  detectInstalledVersion,
  enableExtension,
  installBlock,
  addVersionFor,
  CATALOG_LOADING_CAP_MS,
  CATALOG_LOADING_MOUNT_CAP_MS,
  loadingStep,
  ensureCacheSeeded,
  externalToolsFromCache,
  installedFromCache,
  refreshPublicCatalogIntoCache,
  removeExtension,
  removeExternalTool,
  saveExternalTool,
  setClusterRating,
  statsFor,
  statsFromCache,
  syncFromCache,
  ownsStorefrontNamespace,
  cacheReadError,
  storefrontTileVersion,
  tileInstalledVersion,
  storefrontVersionOf,
  visibleCommunityTools,
} from '../../utils/catalog-actions';
import { deriveProfile, SecurityLevel } from '../../utils/security-profile';
import { catalogClash, saveBeforeEnable, splitExternal } from '../../utils/external-tools';

type ConfigMapKind = K8sResourceCommon & { data?: Record<string, string> };
type ConsoleKind = K8sResourceCommon & { spec?: { plugins?: string[] } };
type PluginKind = K8sResourceCommon;
type ClusterVersionKind = K8sResourceCommon & {
  status?: { desired?: { version?: string }; history?: Array<{ version?: string; state?: string }> };
};

function clusterVersionString(cv?: ClusterVersionKind): string {
  const desired = cv?.status?.desired?.version || '';
  const completed = cv?.status?.history?.find((h) => h.state === 'Completed')?.version || '';
  const raw = desired || completed;
  const m = raw.match(/^(\d+\.\d+)/);
  return m ? m[1] : '';
}

/** The cluster's full OpenShift version (5.0.4), for the "Report an issue" text; '' when unknown. */
function clusterReleaseString(cv?: ClusterVersionKind): string {
  const desired = cv?.status?.desired?.version || '';
  const completed = cv?.status?.history?.find((h) => h.state === 'Completed')?.version || '';
  const m = (desired || completed).match(/^\d+\.\d+\.\d+/);
  return m ? m[0] : '';
}

// Tile labels derive a profile per tool; bundles rarely change, so cache by YAML text.
const levelCache = new Map<string, SecurityLevel | undefined>();
function levelOf(yaml: string, ownsStorefrontNs = false): SecurityLevel | undefined {
  if (!yaml) return undefined;
  const key = `${ownsStorefrontNs ? 'own:' : ''}${yaml}`;
  if (!levelCache.has(key)) {
    let level: SecurityLevel | undefined;
    try {
      level = deriveProfile(yaml, { ownsStorefrontNamespace: ownsStorefrontNs }).level;
    } catch {
      level = undefined;
    }
    levelCache.set(key, level);
  }
  return levelCache.get(key);
}

/** An install waiting for the user to confirm the review screen. */
export type PendingReview = {
  prep: PreparedInstall;
  confirm: () => void;
};

async function sha256(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function useCatalog(category: ToolCategory) {
  const [cacheCm, cacheLoaded, cacheLoadError] = useK8sWatchResource<ConfigMapKind>({
    groupVersionKind: { version: 'v1', kind: 'ConfigMap' },
    name: CACHE_CONFIGMAP,
    namespace: STOREFRONT_NS,
  });
  const [externalCm] = useK8sWatchResource<ConfigMapKind>({
    groupVersionKind: { version: 'v1', kind: 'ConfigMap' },
    name: EXTERNAL_CONFIGMAP,
    namespace: STOREFRONT_NS,
  });
  const [consoleCr, , consoleLoadError] = useK8sWatchResource<ConsoleKind>({
    groupVersionKind: { group: 'operator.openshift.io', version: 'v1', kind: 'Console' },
    name: 'cluster',
  });
  // The deployed storefront version (its image tag) is what the cluster runs, whatever
  // installed.json says (an oc apply upgrade doesn't update the record).
  const [storefrontDeployment] = useK8sWatchResource<K8sResourceCommon>({
    groupVersionKind: { group: 'apps', version: 'v1', kind: 'Deployment' },
    name: PLUGIN_ID,
    namespace: STOREFRONT_NS,
  });
  const deployedStorefrontVersion = storefrontVersionOf(storefrontDeployment)?.version;
  const [plugins, pluginsLoaded, pluginsLoadError] = useK8sWatchResource<PluginKind[]>({
    groupVersionKind: { group: 'console.openshift.io', version: 'v1', kind: 'ConsolePlugin' },
    isList: true,
  });
  const [cv] = useK8sWatchResource<ClusterVersionKind>({
    groupVersionKind: { group: 'config.openshift.io', version: 'v1', kind: 'ClusterVersion' },
    name: 'version',
  });

  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<CatalogSort>('name');
  const [versionFilter, setVersionFilter] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [review, setReview] = useState<PendingReview | null>(null);
  const [policyState, setPolicyState] = useState<PolicyState | null>(null);
  useEffect(() => {
    let cancelled = false;
    loadPolicy().then((p) => {
      if (!cancelled) setPolicyState(p);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Cluster hash for public rating dedup (SHA-256 of ClusterVersion UID)
  const clusterHashRef = useRef<string>('');
  useEffect(() => {
    const uid = cv?.metadata?.uid;
    if (uid && !clusterHashRef.current) {
      sha256(uid).then((hash) => {
        clusterHashRef.current = hash;
      });
    }
  }, [cv]);

  // The mount sync: seed the cache if needed, then refresh it from the public catalog when
  // the last sync is old. Its outcome tells catalogLoading when the synced catalog is in.
  const [startup, setStartup] = useState<{ pending: boolean; status?: SyncStatus }>({ pending: true });
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let status: SyncStatus | undefined;
      try {
        await ensureCacheSeeded();
        if (!cancelled) {
          status = await refreshPublicCatalogIntoCache();
        }
      } catch {
        /* fail-open */
      }
      if (!cancelled) setStartup({ pending: false, status });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const clusterVersion = clusterVersionString(cv) || detectWindowOpenShiftVersion();
  const clusterRelease = clusterReleaseString(cv);
  const enabledPlugins = consoleCr?.spec?.plugins || [];
  const pluginNames = new Set(
    (Array.isArray(plugins) ? plugins : []).map((p) => p.metadata?.name).filter(Boolean) as string[],
  );
  const stats = statsFromCache(cacheCm);
  const sync: SyncStatus = syncFromCache(cacheCm);
  const installedMap = useMemo(() => installedFromCache(cacheCm), [cacheCm]);
  const preferPublic = Boolean(sync.ok && sync.source === 'public');
  const cacheError = cacheReadError(cacheLoadError);
  // Until the synced catalog is in, the tiles show the bundled one: version actions wait.
  // Latched (once false after the mount sync, false for this page) and capped
  // CATALOG_LOADING_CAP_MS after the mount sync finished, or CATALOG_LOADING_MOUNT_CAP_MS
  // after mount if it never does, so nothing can leave the actions disabled until a reload.
  const [loadingCapped, setLoadingCapped] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLoadingCapped(true), CATALOG_LOADING_MOUNT_CAP_MS);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (startup.pending) return undefined;
    const timer = setTimeout(() => setLoadingCapped(true), CATALOG_LOADING_CAP_MS);
    return () => clearTimeout(timer);
  }, [startup.pending]);
  const [loadingSettled, setLoadingSettled] = useState(false);
  const { loading, settled: settledNow } = loadingStep(loadingSettled, {
    cacheLoaded: Boolean(cacheLoaded) || Boolean(cacheLoadError),
    cacheError,
    sync,
    startupPending: startup.pending,
    startupStatus: startup.status,
    capped: loadingCapped,
  });
  useEffect(() => {
    if (settledNow && !loadingSettled) setLoadingSettled(true);
  }, [settledNow, loadingSettled]);

  // The cache's catalog, as the tiles show it. A corrupt cache falls back to the bundled
  // catalog with a warning; publicCatalog: off hides tools that came only from the public catalog.
  const publicCatalog = policyState?.policy.publicCatalog;
  const community = useMemo(() => {
    const warnings: string[] = [];
    return { tools: visibleCommunityTools(cacheCm, publicCatalog, warnings), warning: warnings.join(' ') };
  }, [cacheCm, publicCatalog]);

  // An external tool never replaces a catalog tool (same id or console plugin): it is
  // skipped and named in a warning. The bundled list counts even if a sync dropped a tool.
  // A corrupt tools.yaml shows no external tools, with a warning.
  const catalogTools = useMemo(() => [...community.tools, ...bundledCommunityTools()], [community]);
  const externalSplit = useMemo(() => {
    const externalWarnings: string[] = [];
    const split = splitExternal(externalToolsFromCache(externalCm, externalWarnings), catalogTools);
    return { ...split, cacheWarning: externalWarnings.join(' ') };
  }, [externalCm, catalogTools]);

  // Versions read from running Deployments for installs without an
  // installed.json record (see detectInstalledVersion).
  const [detected, setDetected] = useState<Record<string, string>>({});
  useEffect(() => {
    let cancelled = false;
    const list = Array.isArray(plugins) ? plugins : [];
    const tools = [...community.tools, ...externalSplit.tools];
    (async () => {
      const found: Record<string, string> = {};
      for (const t of tools) {
        if (t.metadata.name === PLUGIN_ID || installedMap[t.metadata.name]?.version) continue;
        const plugin = list.find((p) => p.metadata?.name === t.spec.consolePlugin);
        if (!plugin) continue;
        const v = await detectInstalledVersion(t, plugin);
        if (v) found[t.metadata.name] = v;
      }
      if (!cancelled) {
        setDetected((prev) => (JSON.stringify(prev) === JSON.stringify(found) ? prev : found));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [plugins, community, externalSplit, installedMap]);

  const { items, cacheWarning, catalogMinors } = useMemo(() => {
    const cacheWarnings = [community.warning, externalSplit.cacheWarning].filter(Boolean);
    const external = externalSplit.tools;
    const bundledIds = new Set(bundledCommunityTools().map((t) => t.metadata.name));
    const merged = new Map<string, CommunityTool>();
    for (const t of community.tools) merged.set(t.metadata.name, t);
    for (const t of external) merged.set(t.metadata.name, t);
    // The hub's OpenShift filter offers the minors this hub's tools list, before any filter.
    const minors = Array.from(
      new Set(
        Array.from(merged.values())
          .filter((t) => t.spec.category === category)
          .flatMap((t) => openshiftMinors(t.spec))
          .filter((m) => /^\d+\.\d+$/.test(m)),
      ),
    ).sort(compareMinorsDesc);

    const q = query.trim().toLowerCase();
    const list: CatalogItem[] = Array.from(merged.values())
      .filter((t) => t.spec.category === category)
      .filter((t) => {
        if (!q) return true;
        const hay = [t.spec.displayName, t.spec.description, t.spec.consolePlugin, t.spec.git || '']
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      })
      .filter((t) => matchesOpenShift(t.spec, versionFilter))
      .map((t) => {
        const plugin = t.spec.consolePlugin;
        const enabled = enabledPlugins.includes(plugin);
        const installed = enabled || pluginNames.has(plugin);
        const installedVersion =
          t.metadata.name === PLUGIN_ID && installed
            ? storefrontTileVersion(deployedStorefrontVersion, installedMap[PLUGIN_ID]?.version)
            : tileInstalledVersion({
                installed,
                pluginsKnown: Boolean(pluginsLoaded) && !pluginsLoadError,
                record: installedMap[t.metadata.name]?.version,
                detected: detected[t.metadata.name],
              });
        const newer = pickAvailableUpdate(t.spec, installedVersion, clusterVersion);
        const blocked = newer ? installBlock(t, newer) : undefined;
        const picked = pickToolVersion(t.spec, clusterVersion);
        // Without the Console config and a readable plugin list (a typical non-admin),
        // "not installed" is only a guess: show no Add version then. The storefront is installed.
        const installUnknown =
          Boolean(consoleLoadError) && (Boolean(pluginsLoadError) || pluginNames.size === 0);
        return {
          id: t.metadata.name,
          tool: t,
          stats: statsFor(t.metadata.name, stats),
          installed,
          enabled,
          enabledUnknown: Boolean(consoleLoadError) && !enabled,
          installedVersion,
          updateAvailable: blocked ? undefined : newer,
          updateBlocked: blocked && newer?.version ? { version: newer.version, ...blocked } : undefined,
          compatibleSemvers: compatibleSemvers(t.spec, clusterVersion),
          addVersion:
            installed || installUnknown || t.metadata.name === PLUGIN_ID ? undefined : addVersionFor(t, clusterVersion),
          securityLevel: levelOf(peekDeployYaml(t, picked.version), ownsStorefrontNamespace(t)),
          publicOnly: t.spec.source === 'community' && !bundledIds.has(t.metadata.name),
        };
      });

    list.sort((a, b) => {
      if (sort === 'downloads') {
        return downloadCount(b.stats, preferPublic) - downloadCount(a.stats, preferPublic);
      }
      if (sort === 'rating') {
        return ratingAverage(b.stats, preferPublic) - ratingAverage(a.stats, preferPublic);
      }
      return a.tool.spec.displayName.localeCompare(b.tool.spec.displayName);
    });
    return { items: list, cacheWarning: cacheWarnings.join(' '), catalogMinors: minors };
  }, [
    community,
    externalSplit,
    category,
    query,
    versionFilter,
    sort,
    stats,
    enabledPlugins,
    pluginNames,
    preferPublic,
    installedMap,
    detected,
    clusterVersion,
    consoleLoadError,
    pluginsLoaded,
    pluginsLoadError,
    deployedStorefrontVersion,
  ]);

  const run = useCallback(async (id: string, fn: () => Promise<unknown>, okMessage: string) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    setWarning(null);
    try {
      const result = await fn();
      setNotice(okMessage);
      if (result && typeof result === 'object' && 'warnings' in result) {
        const warnings = (result as { warnings?: string[] }).warnings;
        if (warnings?.length) setWarning(warnings.join(' '));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  }, []);

  /**
   * Every install goes through here: resolve and evaluate first, then either apply
   * straight away (plugin-only tools under the default policy: today's one click)
   * or open the review screen and apply only after the user confirms.
   * Returns the error when the install couldn't be prepared (also set as `error`).
   */
  const gated = useCallback(
    async (
      id: string,
      tool: CommunityTool,
      version: ToolVersion | undefined,
      action: 'add' | 'update',
      apply: (prep: PreparedInstall) => Promise<AddExtensionResult>,
      okMessage: string,
    ): Promise<string | undefined> => {
      setBusyId(id);
      setError(null);
      setNotice(null);
      setWarning(null);
      let prep: PreparedInstall;
      try {
        prep = await prepareInstall(tool, version, clusterVersion, action);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        setError(message);
        setBusyId(null);
        return message;
      }
      const go = () =>
        run(
          id,
          async () => {
            const result = await apply(prep);
            // Reasons that didn't need a review are still worth showing afterwards.
            const notes = prep.decision.reasons.map((r) => r.message);
            return { ...result, warnings: [...prep.policyWarnings, ...notes, ...result.warnings] };
          },
          okMessage,
        );
      if (!prep.decision.review && prep.decision.outcome !== 'block' && prep.problems.length === 0) {
        await go();
        return undefined;
      }
      setBusyId(null);
      setReview({
        prep,
        confirm: () => {
          setReview(null);
          void go();
        },
      });
      return undefined;
    },
    [run, clusterVersion],
  );

  const cancelReview = useCallback(() => setReview(null), []);

  const add = useCallback(
    (item: CatalogItem, version?: ToolVersion, opts?: AddExtensionOpts) =>
      gated(
        item.id,
        item.tool,
        version,
        'add',
        (prep) => addExtension(item.tool, version, clusterVersion, { ...opts, reviewedYaml: prep.yaml, adoptCrds: prep.adoptCrds, action: 'add', policy: telemetryPolicy(prep), clusterHash: clusterHashRef.current }),
        `Added ${item.tool.spec.displayName}${version?.version ? ` ${version.version}` : ''}. Refresh the console to load the plugin.`,
      ),
    [gated, clusterVersion],
  );

  const enable = useCallback(
    (item: CatalogItem) =>
      run(item.id, () => enableExtension(item.tool), `Enabled ${item.tool.spec.displayName} (running image unchanged).`),
    [run],
  );

  const update = useCallback(
    (item: CatalogItem, version?: ToolVersion) => {
      const next = version || item.updateAvailable;
      return gated(
        item.id,
        item.tool,
        next,
        'update',
        (prep) => addExtension(item.tool, next, clusterVersion, { reviewedYaml: prep.yaml, adoptCrds: prep.adoptCrds, action: 'update', policy: telemetryPolicy(prep) }),
        `Updated ${item.tool.spec.displayName} to ${next?.version || 'the latest compatible release'}. Refresh the console.`,
      );
    },
    [gated, clusterVersion],
  );

  const remove = useCallback(
    (item: CatalogItem) =>
      run(
        item.id,
        () => removeExtension(item.tool),
        `Removed ${item.tool.spec.displayName} from the console: only its plugin was disabled. ` +
          'Its Deployments, permissions (ServiceAccounts, roles and bindings) and Routes are still on the cluster, and its backends keep running. ' +
          `To remove them, delete the tool's namespace and its cluster-wide roles and bindings (newer installs label them communitytools.io/extension=${item.id}).`,
      ),
    [run],
  );

  const removeFromCatalog = useCallback(
    (item: CatalogItem) =>
      run(
        item.id,
        () => removeExternalTool(item.id),
        `Removed ${item.tool.spec.displayName} from the external catalog and disabled the plugin.`,
      ),
    [run],
  );

  const rate = useCallback(async (item: CatalogItem, stars: number) => {
    try {
      // Nothing is sent until the policy is loaded, or when it couldn't be read.
      const known = policyState && policyState.source !== 'error' ? policyState.policy : undefined;
      await setClusterRating(item.id, stars, item.tool.spec.source, clusterHashRef.current, known);
      // Show the new public average now instead of after the hourly sync.
      if (known && item.tool.spec.source === 'community') void refreshPublicCatalogIntoCache(true).catch(() => undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [policyState]);

  /**
   * Throws when the tool can't be added, so the modal stays open with the error and the
   * pasted YAML. Resolves once the install has run or the review screen is open.
   */
  const addExternal = useCallback(
    async (tool: CommunityTool) => {
      setError(null);
      const clash = catalogClash(tool, catalogTools);
      if (clash) throw new Error(clash);
      const picked = pickToolVersion(tool.spec, clusterVersion);
      if (picked.status === 'unsupported' || picked.status === 'pinned-incompatible') {
        throw new Error(
          `No compatible spec.versions entry for OpenShift ${picked.clusterMinor}. Available: ${picked.available.join(', ') || 'none'}.`,
        );
      }
      if (picked.status === 'choose') {
        throw new Error(
          'Cluster OpenShift version is unknown. Provide a single spec.versions entry (or pinVersion) matching this cluster.',
        );
      }
      // Already installed: an update, so the review compares RBAC with the cluster. A
      // same-named ConsolePlugin this tool didn't install doesn't count (the preflight refuses it).
      const livePlugin = (Array.isArray(plugins) ? plugins : []).find((p) => p.metadata?.name === tool.spec.consolePlugin);
      const action = countsAsInstalled(tool, livePlugin, installedMap) ? 'update' : 'add';
      let installError: string | undefined;
      const prepError = await gated(
        tool.metadata.name,
        tool,
        picked.version,
        action,
        async (prep) => {
          try {
            // Saved to the external catalog only after the apply succeeds, before the plugin is enabled.
            return await addExtension(tool, picked.version, clusterVersion, {
              storageClassName: tool.spec.storageClassName,
              reviewedYaml: prep.yaml,
              adoptCrds: prep.adoptCrds,
              action,
              policy: telemetryPolicy(prep),
              // "Already enabled" only for an update of a tool whose plugin is on.
              beforeEnable: saveBeforeEnable(
                tool.spec.displayName,
                () => saveExternalTool(tool),
                action === 'update' && enabledPlugins.includes(tool.spec.consolePlugin),
              ),
            });
          } catch (e) {
            installError = e instanceof Error ? e.message : String(e);
            throw e;
          }
        },
        `${action === 'update' ? 'Updated' : 'Added'} external extension ${tool.spec.displayName}.`,
      );
      // Preparing failed, or the install ran straight away (no review) and failed:
      // show it in the modal instead of behind it.
      const failure = prepError || installError;
      if (failure) {
        setError(null);
        throw new Error(failure);
      }
    },
    [catalogTools, clusterVersion, plugins, installedMap, enabledPlugins, gated],
  );

  /** Check the public catalog now instead of waiting for the hourly sync. */
  const checkNow = async () => {
    setChecking(true);
    setError(null);
    try {
      const status = await refreshPublicCatalogIntoCache(true);
      if (!status.ok) setWarning(status.message || 'Public catalog unreachable.');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  return {
    items,
    checking,
    checkNow,
    query,
    setQuery,
    sort,
    setSort,
    versionFilter,
    setVersionFilter,
    clusterVersion,
    clusterRelease,
    catalogMinors,
    sync,
    preferPublic,
    busyId,
    error,
    notice,
    warning: [cacheWarning, warning, externalSplit.warning].filter(Boolean).join(' ') || null,
    add,
    enable,
    update,
    remove,
    removeFromCatalog,
    rate,
    addExternal,
    review,
    cancelReview,
    policyState,
    /** Why the catalog cache can't be read (for example no access), or ''. */
    cacheError,
    /** The synced catalog isn't in yet (catalogLoading): Add, Update and the version pickers wait. */
    loading,
  };
}
