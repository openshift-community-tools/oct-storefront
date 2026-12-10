/**
 * Storefront 1.8 (card P1-E): a catalog row with deploySHA256 installs exactly the file at
 * its deployURL. The sha is checked before any review, the bundle is applied unchanged (no
 * plugin image swap) and its pinned plugin image is recorded. Rows without a sha keep the
 * swap, and a fetched manifest without one is reviewed. Uses the bundled catalog's Storage
 * Bench 0.2.1 rows and the real bundle they pin.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(),
  k8sDelete: vi.fn(),
  k8sGet: vi.fn(),
  k8sListItems: vi.fn(),
  k8sPatch: vi.fn(),
  k8sUpdate: vi.fn(),
}));
vi.mock('../public-catalog', () => ({
  fetchDeployYaml: vi.fn(),
  fetchPublicCatalog: vi.fn(),
  postPublicDownload: vi.fn(),
  postPublicRating: vi.fn(),
}));
vi.mock('../apply-yaml', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../apply-yaml')>()),
  applyYaml: vi.fn(async () => ['applied']),
}));

// The catalog files are webpack-loaded YAML text in the app; give vitest the same text.
vi.mock('../../../catalog/community.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/community.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-storage-bench.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-storage-bench.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-baremetal.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-bond.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-banner.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-windows-builder.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-odf-macvlans.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-hello-world.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-bridge.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-dhcp.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-vlan.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-shift-on-shift-virt.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-must-gather.yaml', () => ({ default: '' }));

import { k8sCreate, k8sGet, k8sListItems, k8sPatch } from '@openshift-console/dynamic-plugin-sdk';
import { splitYamlDocs } from '../apply-yaml';
import { bundlePluginImage } from '../bundle-check';
import {
  addExtension,
  bundledCommunityTools,
  installableDefault,
  installBlock,
  installBlocker,
  pickerBlockers,
  pinnedManifest,
  prepareInstall,
  resolveDeployYaml,
  withoutRemoteManifests,
} from '../catalog-actions';
import { CommunityTool, findVersionForSemver, ToolVersion } from '../catalog-types';
import { fetchDeployYaml } from '../public-catalog';
import { buildReview } from '../review-model';

const SB_SHA = '3fa4d343a49625a6cc2eb202a24ad581e2746784b56a9a55dbe4201edf4d2a96';
const SB_BUNDLE = readFileSync(join(__dirname, 'fixtures', 'oct-storage-bench-0.2.1-bundle.yaml'), 'utf8');
const SB_PLUGIN = 'quay.io/openshift-community-tools/oct-storage-bench:0.2.1-ocp4.22@sha256:fdeb496b7d02ecae2426e6638882302f013fccf1aef13adc968ae15a64ccdecd';
const UPGRADE_YAML = readFileSync(join(__dirname, '../../../deploy/upgrade.yaml'), 'utf8');

const SB = bundledCommunityTools().find((t) => t.metadata.name === 'oct-storage-bench')!;
/** The bundled catalog's 0.2.1 row for OpenShift 4.21 (its image tag is -ocp4.21; the bundle pins -ocp4.22, one digest). */
const ROW = findVersionForSemver(SB.spec, '0.2.1', '4.21')!;
const unpinned = (): ToolVersion => ({ ...ROW, deploySHA256: undefined });

let policyYaml: string | undefined;
let served: Record<string, string>;
const notFound = () => Object.assign(new Error('not found'), { json: { code: 404 } });

beforeEach(() => {
  policyYaml = undefined;
  served = { [ROW.deployURL!]: SB_BUNDLE };
  vi.mocked(fetchDeployYaml).mockReset();
  vi.mocked(fetchDeployYaml).mockImplementation(async (url: string) =>
    url in served ? { ok: true, yaml: served[url] } : { ok: false, reason: `HTTP 404 for ${url}` },
  );
  vi.mocked(k8sCreate).mockReset();
  vi.mocked(k8sCreate).mockImplementation((async ({ data }: { data: unknown }) => data) as never);
  vi.mocked(k8sPatch).mockReset();
  vi.mocked(k8sPatch).mockImplementation((async () => ({})) as never);
  vi.mocked(k8sListItems).mockReset();
  vi.mocked(k8sListItems).mockImplementation((async () => []) as never);
  vi.mocked(k8sGet).mockReset();
  vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
    if (model.kind === 'ConfigMap' && name === 'community-tools-policy' && policyYaml) return { data: { 'policy.yaml': policyYaml } };
    if (model.kind === 'Namespace' && name === 'openshift-storage') return { metadata: { name } };
    if (model.kind === 'Console') return { metadata: { name, resourceVersion: '1' }, spec: { plugins: [] } };
    throw notFound();
  }) as never);
});

/** The plugin container's image in a YAML stream. */
const pluginImage = (yaml: string) => bundlePluginImage(yaml, 'oct-storage-bench');

describe('resolveDeployYaml: a row with deploySHA256', () => {
  it('installs the pinned bundle exactly as fetched, with the plugin image the bundle pins', async () => {
    const resolved = await resolveDeployYaml(SB, ROW, '4.21');
    expect(fetchDeployYaml).toHaveBeenCalledWith(ROW.deployURL);
    expect(resolved).toEqual({ yaml: SB_BUNDLE, url: ROW.deployURL, sha256: SB_SHA });
    expect(pluginImage(resolved.yaml)).toBe(SB_PLUGIN);
  });

  it('refuses a fetched file whose bytes differ: nothing to review, whatever the policy', async () => {
    served[ROW.deployURL!] = SB_BUNDLE.replace('replicas: 1', 'replicas: 2');
    await expect(resolveDeployYaml(SB, ROW, '4.21')).rejects.toThrow(`but the catalog pins ${SB_SHA}. It isn't the reviewed file`);
    policyYaml = 'mode: off\nreview: never\n';
    await expect(prepareInstall(SB, ROW, '4.21', 'update')).rejects.toThrow(/isn't the reviewed file/);
    served[ROW.deployURL!] = `${SB_BUNDLE}\n`;
    await expect(prepareInstall(SB, ROW, '4.21', 'add')).rejects.toThrow(/isn't the reviewed file/);
  });

  it('refuses a row whose sha was changed (for example in the cache)', async () => {
    await expect(resolveDeployYaml(SB, { ...ROW, deploySHA256: 'a'.repeat(64) }, '4.21')).rejects.toThrow(/isn't the reviewed file/);
    await expect(resolveDeployYaml(SB, { ...ROW, deploySHA256: 'not-a-sha' }, '4.21')).rejects.toThrow(/is not a sha256/);
  });

  it("refuses a sha that can't pin what would be installed, without fetching, and the pickers disable it", async () => {
    const inline = 'kind: Namespace\nmetadata: {name: x}\n';
    const withSpecYaml = { ...SB, spec: { ...SB.spec, deployYAML: inline } };
    const cases: [CommunityTool, ToolVersion, RegExp][] = [
      [SB, { ...ROW, deployYAML: inline }, /its catalog row also carries deployYAML/],
      [withSpecYaml, ROW, /the tool also carries deployYAML/],
      [SB, { ...ROW, deployURL: undefined }, /no deployURL of its own/],
      [SB, { ...ROW, deploySHA256: 'not-a-sha' }, /"not-a-sha" is not a sha256/],
    ];
    for (const [tool, row, why] of cases) {
      expect(() => pinnedManifest(tool, row)).toThrow(why);
      expect(installBlocker(tool, row)).toMatch(why);
      await expect(resolveDeployYaml(tool, row, '4.21')).rejects.toThrow(why);
      // The version picker disables it, and one-click Add skips to a version it can install.
      const bad = { ...tool, spec: { ...tool.spec, versions: [row, ...(tool.spec.versions || []).filter((v) => v.version !== '0.2.1')] } };
      expect(pickerBlockers(bad, ['0.2.1'], '4.21').blocked['0.2.1']).toMatch(why);
      expect(installableDefault(bad, row, '4.21')).not.toBe(row);
    }
    expect(fetchDeployYaml).not.toHaveBeenCalled();
    expect(pinnedManifest(SB, unpinned())).toBeUndefined();
    expect(pinnedManifest(SB, { ...ROW, deploySHA256: SB_SHA.toUpperCase() })).toEqual({ url: ROW.deployURL, sha256: SB_SHA });
  });

  it('a row without a sha keeps the image swap (the plugin runs the row tag)', async () => {
    const resolved = await resolveDeployYaml(SB, unpinned(), '4.21');
    expect(resolved.url).toBe(ROW.deployURL);
    expect(resolved.sha256).toBeUndefined();
    expect(pluginImage(resolved.yaml)).toBe('quay.io/openshift-community-tools/oct-storage-bench:0.2.1-ocp4.21');
    expect(resolved.yaml).toContain('oct-storage-bench-runner:0.2.1-ocp4.22@sha256:');
    expect(resolved.yaml).not.toBe(SB_BUNDLE);
  });

  it('fails when the file cannot be fetched', async () => {
    served = {};
    await expect(resolveDeployYaml(SB, ROW, '4.21')).rejects.toThrow(/HTTP 404/);
  });
});

describe('prepareInstall: the review of a fetched manifest', () => {
  it('a pinned bundled row: verified, counts as the bundled catalog, review line with the short sha', async () => {
    const prep = await prepareInstall(SB, ROW, '4.21', 'update');
    expect(prep.yaml).toBe(SB_BUNDLE);
    expect(prep.manifest).toEqual({ url: ROW.deployURL, sha256: SB_SHA, bundled: true });
    const ids = prep.decision.reasons.map((r) => r.id);
    expect(ids).not.toContain('synced-row');
    expect(ids).not.toContain('manifest-unpinned');
    expect(buildReview(prep).manifest).toEqual({ url: ROW.deployURL, sha256: SB_SHA.slice(0, 12), verified: true });
  });

  it('a pinned row that differs from the bundled catalog: its sha only "matches the catalog"', async () => {
    // A synced or edited row (another image, say): the bytes match its sha, but it isn't this storefront's row.
    const synced = { ...ROW, image: 'quay.io/someone/oct-storage-bench:0.2.1-ocp4.21' };
    const prep = await prepareInstall(SB, synced, '4.21', 'update');
    expect(prep.decision.reasons.map((r) => r.id)).toContain('synced-row');
    expect(prep.manifest).toEqual({ url: ROW.deployURL, sha256: SB_SHA, bundled: false });
    expect(buildReview(prep).manifest).toEqual({ url: ROW.deployURL, sha256: SB_SHA.slice(0, 12), verified: false });
  });

  it('the same row without its sha (a 1.7-era cache): reviewed as synced and not pinned', async () => {
    const prep = await prepareInstall(SB, unpinned(), '4.21', 'update');
    expect(prep.manifest).toEqual({ url: ROW.deployURL, sha256: undefined, bundled: false });
    const ids = prep.decision.reasons.map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining(['synced-row', 'manifest-unpinned']));
    expect(prep.decision.reasons.find((r) => r.id === 'manifest-unpinned')).toMatchObject({ gate: 'review' });
    expect(prep.decision.review).toBe(true);
    expect(buildReview(prep).manifest).toEqual({ url: ROW.deployURL, sha256: undefined, verified: false });
  });

  describe('the policy judges the source resolveDeployYaml used (review finding: they disagreed)', () => {
    const gitlab = 'https://gitlab.com/example/oct-ext/-/raw/' + 'd'.repeat(40) + '/deploy/bundle.yaml';
    const external = (spec: Partial<CommunityTool['spec']> = {}): CommunityTool => ({
      apiVersion: 'communitytools.io/v1alpha1',
      kind: 'CommunityTool',
      metadata: { name: 'oct-storage-bench' },
      spec: { ...SB.spec, source: 'external', versions: [], ...spec },
    });
    const pinnedRow: ToolVersion = { version: '0.2.1', openshift: '4.21', deployURL: gitlab, deploySHA256: SB_SHA };

    it('an external tool with spec deployYAML and a pinned gitlab row is refused (the sha would not cover what is applied)', async () => {
      policyYaml = 'mode: enforce\nallowedDeployHosts: [raw.githubusercontent.com]\n';
      served[gitlab] = SB_BUNDLE;
      const tool = external({ deployYAML: 'apiVersion: v1\nkind: Namespace\nmetadata: {name: oct-x}\n', versions: [pinnedRow] });
      await expect(prepareInstall(tool, pinnedRow, '4.21', 'add')).rejects.toThrow(/the tool also carries deployYAML/);
      expect(fetchDeployYaml).not.toHaveBeenCalled();
    });

    it('without it, the pinned gitlab bundle is fetched, and allowedDeployHosts blocks it, with its manifest line', async () => {
      policyYaml = 'mode: enforce\nallowedDeployHosts: [raw.githubusercontent.com]\n';
      served[gitlab] = SB_BUNDLE;
      const tool = external({ versions: [pinnedRow] });
      const prep = await prepareInstall(tool, pinnedRow, '4.21', 'add');
      expect(prep.decision.outcome).toBe('block');
      expect(prep.decision.reasons.map((r) => r.id)).toContain('deploy-host');
      expect(prep.manifest).toEqual({ url: gitlab, sha256: SB_SHA, bundled: false });
    });
  });

  it("the registry reason says a packaged upstream project runs the upstream's images only for a row with its own manifest", async () => {
    const upstream = { git: 'https://github.com/jane/project', author: 'Jane Doe', issues: 'https://github.com/jane/project/issues' };
    const PACKAGED = "This tool is packaged from an upstream project and runs the upstream's own images.";
    policyYaml = 'mode: enforce\nallowedRegistries: [registry.example.com]\n';
    const registryReason = (prep: Awaited<ReturnType<typeof prepareInstall>>) => prep.decision.reasons.find((r) => r.id === 'registry')?.message || '';
    // A module-owned row (the bundle pinned by its sha).
    const packaged = await prepareInstall({ ...SB, spec: { ...SB.spec, upstream } }, ROW, '4.21', 'add');
    expect(registryReason(packaged)).toContain(PACKAGED);
    // A plugin-only row (generated manifests running the row's image): spec.upstream is only credit.
    const row: ToolVersion = { version: '1.0.0', openshift: '4.22', image: 'quay.io/jane/oct-credit:1.0.0-ocp4.22' };
    const credit: CommunityTool = {
      apiVersion: 'communitytools.io/v1alpha1',
      kind: 'CommunityTool',
      metadata: { name: 'oct-credit' },
      spec: { displayName: 'Credit', description: '', category: 'management', source: 'community', consolePlugin: 'oct-credit', validatedOn: [], versions: [row], upstream },
    };
    const reason = registryReason(await prepareInstall(credit, row, '4.22', 'add'));
    expect(reason).toContain('Images from registries not on the allowed list: quay.io/jane/oct-credit:1.0.0-ocp4.22.');
    expect(reason).not.toContain('packaged');
  });

  it("the storefront's own rows (upgrade.yaml at its release tag) aren't flagged", async () => {
    const sf = bundledCommunityTools().find((t) => t.metadata.name === 'oct-storefront')!;
    const row = findVersionForSemver(sf.spec, '1.7.0', '4.22')!;
    served[row.deployURL!] = UPGRADE_YAML;
    const prep = await prepareInstall(sf, row, '4.22', 'update');
    expect(prep.manifest).toEqual({ url: row.deployURL, sha256: undefined, bundled: true });
    expect(prep.decision.reasons.map((r) => r.id)).not.toContain('manifest-unpinned');
  });

  it('an inline manifest has no manifest line', async () => {
    const tool = { ...SB, spec: { ...SB.spec, source: 'external' as const } };
    const prep = await prepareInstall(tool, { version: '9.0.0', openshift: '4.21', deployYAML: 'apiVersion: v1\nkind: Namespace\nmetadata: {name: oct-x}\n' }, '4.21', 'add');
    expect(prep.manifest).toBeUndefined();
    expect(buildReview(prep).manifest).toBeUndefined();
  });
});

describe('addExtension records the plugin image that runs', () => {
  const recorded = () => {
    const created = vi.mocked(k8sCreate).mock.calls.map(([o]) => (o as { data: { data?: Record<string, string> } }).data.data || {});
    const installed = created.find((d) => d['installed.json']);
    return installed ? JSON.parse(installed['installed.json'])['oct-storage-bench'] : undefined;
  };

  it("a pinned row: the bundle's tag@sha256", async () => {
    await addExtension(SB, ROW, '4.21', { reviewedYaml: SB_BUNDLE, action: 'update' });
    expect(recorded()).toEqual({ version: '0.2.1', channel: 'stable', image: SB_PLUGIN });
  });

  it("a row without a sha: the row's combined tag, as before", async () => {
    const { yaml } = await resolveDeployYaml(SB, unpinned(), '4.21');
    await addExtension(SB, unpinned(), '4.21', { reviewedYaml: yaml, action: 'update' });
    expect(recorded()).toEqual({ version: '0.2.1', channel: 'stable', image: 'quay.io/openshift-community-tools/oct-storage-bench:0.2.1-ocp4.21' });
  });
});

describe('installBlocker: a row without a manifest of its own (P1-E guard)', () => {
  const url = 'https://raw.githubusercontent.com/openshift-community-tools/oct-mod/' + 'c'.repeat(40) + '/deploy/bundle.yaml';
  const newer: ToolVersion = { version: '1.1.0', openshift: '4.22', image: 'quay.io/org/oct-mod:1.1.0-ocp4.22', deployURL: url, deploySHA256: SB_SHA };
  const older: ToolVersion = { version: '1.0.0', openshift: '4.22', image: 'quay.io/org/oct-mod:1.0.0-ocp4.22' };
  const mod = (versions: ToolVersion[], spec: Partial<CommunityTool['spec']> = {}): CommunityTool => ({
    apiVersion: 'communitytools.io/v1alpha1',
    kind: 'CommunityTool',
    metadata: { name: 'oct-mod' },
    spec: { displayName: 'Mod', description: '', category: 'storage', source: 'community', consolePlugin: 'oct-mod', validatedOn: [], versions, ...spec },
  });

  const reason = "Mod 1.0.0 has no install manifest in this catalog, while the tool's other versions bring their own, so the storefront won't install it from generated plugin-only manifests.";

  it("refuses it when the tool has no bundled file and other rows bring manifests (it would install the plugin only)", async () => {
    const tool = mod([newer, older]);
    // A public-only tool: a newer storefront wouldn't help, so the tile doesn't say so.
    expect(installBlock(tool, older)).toEqual({ reason: `${reason} Install another version.`, storefrontFix: false });
    expect(installBlocker(tool, newer)).toBe('');
    expect(installableDefault(tool, older, '4.22')).toBe(newer);
    await expect(resolveDeployYaml(tool, older, '4.22')).rejects.toThrow(/has no install manifest/);
  });

  it("for a tool in the storefront's bundled catalog, a newer storefront can bring the manifest", () => {
    // oct-hello-world's bundled file is mocked empty here, so it has none.
    const hello = { ...mod([newer, older]), metadata: { name: 'oct-hello-world' } };
    expect(installBlock(hello, older)).toEqual({ reason: `${reason} Install another version, or update the storefront first.`, storefrontFix: true });
  });

  it('tells the tile whether a newer storefront is the fix for the other reasons too', () => {
    expect(installBlock(SB, { ...ROW, minStorefront: '99.0.0' })).toMatchObject({ storefrontFix: true });
    expect(installBlock(SB, { ...ROW, deployYAML: 'kind: Namespace' })).toMatchObject({ storefrontFix: false });
    // Storage Bench's bundled file is 0.2.0: a newer version without a manifest needs a newer storefront, an older one can't be fixed.
    expect(installBlock(SB, { version: '0.3.0', openshift: '4.22', image: 'quay.io/openshift-community-tools/oct-storage-bench:0.3.0-ocp4.22' })).toMatchObject({ storefrontFix: true });
    expect(installBlock(SB, findVersionForSemver(SB.spec, '0.1.2', '4.22'))).toMatchObject({ storefrontFix: false });
    expect(installBlock(SB, ROW)).toBeUndefined();
  });

  it('leaves plain plugin tools, tool-level manifests, external tools, the storefront and bundled tools alone', () => {
    expect(installBlocker(mod([older, { ...older, version: '0.9.0' }]), older)).toBe('');
    expect(installBlocker(mod([newer, older], { deployURL: url }), older)).toBe('');
    expect(installBlocker(mod([newer, older], { source: 'external' }), older)).toBe('');
    const sf = bundledCommunityTools().find((t) => t.metadata.name === 'oct-storefront')!;
    expect(installBlocker(sf, { version: '9.9.9', openshift: '4.22', image: 'quay.io/openshift-community-tools/oct-storefront:9.9.9-ocp4.22' })).toBe('');
    // Storage Bench has a bundled (frozen 0.2.0) file: its rows without a manifest install from it.
    expect(installBlocker(SB, findVersionForSemver(SB.spec, '0.2.0', '4.22'))).toBe('');
  });

  it("resolveDeployYaml generates a plain plugin tool's manifests, with the readiness probe and the row's image, for each of its rows", async () => {
    const plain = mod([{ ...older, version: '1.1.0', image: 'quay.io/org/oct-mod:1.1.0-ocp4.22' }, older]);
    for (const row of plain.spec.versions!) {
      const { yaml, url } = await resolveDeployYaml(plain, row, '4.22');
      expect(url).toBeUndefined();
      expect(bundlePluginImage(yaml, 'oct-mod')).toBe(row.image);
      const dep = splitYamlDocs(yaml).find((d) => d.kind === 'Deployment') as unknown as { spec: { template: { spec: { containers: { readinessProbe?: unknown }[] } } } };
      expect(dep.spec.template.spec.containers[0].readinessProbe).toEqual({
        httpGet: { path: '/plugin-manifest.json', port: 9443, scheme: 'HTTPS' },
        initialDelaySeconds: 3,
        periodSeconds: 10,
        timeoutSeconds: 3,
      });
    }
  });
});

describe('withoutRemoteManifests (publicCatalog: metadata-only)', () => {
  it('drops the sha with the URL, in both spellings', () => {
    const ext = withoutRemoteManifests({
      id: 'oct-x',
      versions: [{ version: '1.0.0', openshift: '4.22', deployURL: 'u', deployUrl: 'u', deploySHA256: SB_SHA, deploySha256: SB_SHA, deployYAML: 'y' } as ToolVersion],
    });
    expect(ext.versions).toEqual([{ version: '1.0.0', openshift: '4.22' }]);
  });
});
