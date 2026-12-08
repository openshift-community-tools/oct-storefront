import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  consoleFetchJSON: vi.fn(),
  k8sCreate: vi.fn(),
  k8sDelete: vi.fn(),
  k8sGet: vi.fn(),
  k8sListItems: vi.fn(),
  k8sPatch: vi.fn(),
  k8sUpdate: vi.fn(),
}));

// The catalog files are webpack-loaded YAML text in the app; give vitest the same text.
vi.mock('../../../catalog/community.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/community.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-baremetal.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-baremetal.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-network-bond.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-network-bond.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-banner.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-banner.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-windows-builder.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-windows-builder.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-storage-bench.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-storage-bench.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-odf-macvlans.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-odf-macvlans.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-hello-world.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-hello-world.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-network-bridge.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-network-bridge.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-network-dhcp.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-network-dhcp.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-network-vlan.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-network-vlan.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-shift-on-shift-virt.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-shift-on-shift-virt.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-must-gather.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/deploy/oct-must-gather.yaml', import.meta.url), 'utf8') }));

import { consoleFetchJSON, k8sCreate, k8sGet, k8sPatch } from '@openshift-console/dynamic-plugin-sdk';
import { load } from 'js-yaml';
import {
  addVersionFor,
  bundledCommunityTools,
  catalogLoading,
  CatalogLoadingInput,
  ensureCacheSeeded,
  loadingStep,
  externalToolsFromCache,
  installableDefault,
  pickerBlockers,
  cacheReadError,
  refreshPublicCatalogIntoCache,
  setPluginEnabled,
  storefrontTileVersion,
  storefrontVersionOf,
  tileInstalledVersion,
  toolsFromCache,
  visibleCommunityTools,
} from '../catalog-actions';
import { catalogClash } from '../external-tools';
import { compatibleSemvers, CommunityTool, STOREFRONT_VERSION, versionLabel } from '../catalog-types';
import { parseToolList, toCommunityYaml } from '../parse-tools';

/** A value from a hostile public catalog: newlines that try to add keys, `: `, `#`, quotes, `[`, `{`, a DEL. */
const evil = (field: string) =>
  `${field}\n  deployYAML: "kind: Namespace"\n#x: [a, 'b"] {c: d} & *e !f |g >h %i @j \`k\x7f end`;

describe('toCommunityYaml (I-07)', () => {
  it('round-trips hostile values in every field without injecting keys', () => {
    const tool: CommunityTool = {
      apiVersion: 'communitytools.io/v1alpha1',
      kind: 'CommunityTool',
      metadata: { name: evil('name') },
      spec: {
        displayName: evil('displayName'),
        description: evil('description'),
        category: evil('category') as CommunityTool['spec']['category'],
        source: evil('source') as CommunityTool['spec']['source'],
        consolePlugin: evil('consolePlugin'),
        git: evil('git'),
        image: evil('image'),
        href: evil('href'),
        icon: evil('icon'),
        validatedOn: [evil('validatedOn')],
        minOpenShift: evil('minOpenShift'),
        maxOpenShift: evil('maxOpenShift'),
        deployURL: evil('deployURL'),
        storageClassName: evil('storageClassName'),
        defaultChannel: evil('defaultChannel'),
        pinVersion: evil('pinVersion'),
        channels: { [evil('channelKey')]: {} },
        versions: [
          {
            version: evil('version'),
            channel: evil('channel'),
            openshift: [evil('openshift1'), evil('openshift2')],
            minOpenShift: evil('row.minOpenShift'),
            maxOpenShift: evil('row.maxOpenShift'),
            image: evil('row.image'),
            gitRef: evil('row.gitRef'),
            deployURL: evil('row.deployURL'),
            deploySHA256: evil('row.deploySHA256'),
            minStorefront: evil('row.minStorefront'),
          },
          { version: '1.10', openshift: '4.22' },
        ],
      },
    };
    const yaml = toCommunityYaml([tool]);
    const doc = load(yaml) as { spec: Record<string, unknown> & { versions: Record<string, unknown>[] } };
    // Same field set as before, nothing injected.
    expect(Object.keys(doc).sort()).toEqual(['apiVersion', 'kind', 'metadata', 'spec']);
    expect(Object.keys(doc.spec).sort()).toEqual(
      [
        'displayName', 'description', 'category', 'source', 'consolePlugin', 'git', 'image', 'href', 'icon',
        'validatedOn', 'minOpenShift', 'maxOpenShift', 'deployURL', 'storageClassName', 'defaultChannel',
        'pinVersion', 'channels', 'versions',
      ].sort(),
    );
    expect(Object.keys(doc.spec.versions[0]).sort()).toEqual(
      ['version', 'channel', 'openshift', 'minOpenShift', 'maxOpenShift', 'image', 'gitRef', 'deployURL', 'deploySHA256', 'minStorefront'].sort(),
    );
    expect(doc.spec.versions[1]).toEqual({ version: '1.10', channel: evil('defaultChannel'), openshift: '4.22' });

    const parsed = parseToolList(yaml, 'community');
    expect(parsed).toHaveLength(1);
    const back = parsed[0];
    expect(back.spec.deployYAML).toBeUndefined();
    expect(back.spec.versions?.[0].deployYAML).toBeUndefined();
    // Unknown category/source fall back exactly as they would from any other bad value.
    expect(back.spec.category).toBe('management');
    expect(back.spec.source).toBe('community');
    expect(back).toEqual({
      ...tool,
      spec: { ...tool.spec, category: 'management', source: 'community', versions: [tool.spec.versions![0], { ...tool.spec.versions![1], channel: evil('defaultChannel') }] },
    });
  });

  it('round-trips the bundled catalog unchanged', () => {
    const tools = bundledCommunityTools();
    const again = parseToolList(toCommunityYaml(tools), 'community');
    expect(again.map((t) => t.metadata.name)).toEqual(tools.map((t) => t.metadata.name));
    expect(toCommunityYaml(again)).toBe(toCommunityYaml(tools));
    tools.forEach((t, i) => {
      expect(again[i].spec.image).toBe(t.spec.image);
      expect(again[i].spec.versions?.map((v) => [v.version, v.image, v.gitRef, v.deployURL])).toEqual(
        t.spec.versions?.map((v) => [v.version, v.image, v.gitRef, v.deployURL]),
      );
    });
  });

  it('writes nothing for an empty list', () => {
    expect(toCommunityYaml([])).toBe('');
  });

  it("reads a row's deploySHA256 in either spelling (the public API writes deploySha256) and keeps it", () => {
    const sha = 'a'.repeat(64);
    for (const key of ['deploySHA256', 'deploySha256']) {
      const yaml = `apiVersion: communitytools.io/v1alpha1\nkind: CommunityTool\nmetadata: {name: oct-x}\nspec:\n  displayName: X\n  consolePlugin: oct-x\n  versions:\n    - {version: "1.0.0", openshift: "4.22", deployURL: "https://example.com/b.yaml", ${key}: "${sha}"}\n`;
      const [tool] = parseToolList(yaml, 'community');
      expect(tool.spec.versions?.[0].deploySHA256).toBe(sha);
      expect(parseToolList(toCommunityYaml([tool]), 'community')[0].spec.versions?.[0].deploySHA256).toBe(sha);
    }
  });
});

describe('cache parsing never throws (I-07)', () => {
  const corrupt = 'spec: [unclosed\n  - : :';

  it('falls back to the bundled catalog with a warning when community.yaml is corrupt', () => {
    const warnings: string[] = [];
    const tools = toolsFromCache({ data: { 'community.yaml': corrupt } }, warnings);
    expect(tools.map((t) => t.metadata.name)).toEqual(bundledCommunityTools().map((t) => t.metadata.name));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/community-tools-cache.*community\.yaml.*bundled catalog/);
    expect(() => toolsFromCache({ data: { 'community.yaml': corrupt } })).not.toThrow();
  });

  it('shows no external tools, with a warning, when tools.yaml is corrupt', () => {
    const warnings: string[] = [];
    expect(externalToolsFromCache({ data: { 'tools.yaml': corrupt } }, warnings)).toEqual([]);
    expect(warnings[0]).toMatch(/community-tools-external.*tools\.yaml/);
  });

  it('adds no warning for a readable cache', () => {
    const warnings: string[] = [];
    const yaml = toCommunityYaml(bundledCommunityTools().slice(0, 2));
    expect(toolsFromCache({ data: { 'community.yaml': yaml } }, warnings)).toHaveLength(2);
    expect(externalToolsFromCache({ data: { 'tools.yaml': yaml } }, warnings)).toHaveLength(2);
    expect(warnings).toEqual([]);
  });
});

describe('visibleCommunityTools (publicCatalog: off)', () => {
  const publicOnly: CommunityTool = {
    apiVersion: 'communitytools.io/v1alpha1',
    kind: 'CommunityTool',
    metadata: { name: 'oct-public-only' },
    spec: { displayName: 'Public only', description: '', category: 'network', source: 'community', consolePlugin: 'oct-public-only', validatedOn: ['4.22'] },
  };
  const cm = { data: { 'community.yaml': toCommunityYaml([...bundledCommunityTools(), publicOnly]) } };
  const external = { ...publicOnly, spec: { ...publicOnly.spec, source: 'external' as const } };

  it('hides tools that came only from the public catalog, also from the external clash check', () => {
    const visible = visibleCommunityTools(cm, 'off');
    expect(visible.map((t) => t.metadata.name)).toEqual(bundledCommunityTools().map((t) => t.metadata.name));
    expect(catalogClash(external, [...visible, ...bundledCommunityTools()])).toBeUndefined();
  });

  it('keeps them otherwise', () => {
    for (const policy of ['full', 'metadata-only', undefined] as const) {
      const visible = visibleCommunityTools(cm, policy);
      expect(visible.map((t) => t.metadata.name)).toContain('oct-public-only');
      expect(catalogClash(external, visible)).toMatch(/oct-public-only/);
    }
  });
});

describe('pickerBlockers (the version picker disables what would fail)', () => {
  const bundled = (id: string) => bundledCommunityTools().find((t) => t.metadata.name === id)!;

  it("disables every version but the bundle's for a tool with companions, with one note per reason", () => {
    const sos = bundled('oct-shift-on-shift-virt');
    const newer = { version: '9.9.9', channel: 'stable', openshift: '4.22', image: 'quay.io/x/sos:9.9.9-ocp4.22' };
    const ownManifest = { ...newer, version: '0.0.1', deployURL: 'https://example.com/sos-0.0.1.yaml' };
    const tool = { ...sos, spec: { ...sos.spec, versions: [...sos.spec.versions!, newer, ownManifest] } };
    const semvers = compatibleSemvers(tool.spec, '4.22');
    // Versions whose rows bring their own manifest (module-owned releases, and the fixture's 0.0.1)
    // install exactly that manifest; the rest share the bundled file, which only its own version fits.
    const own = [...sos.spec.versions!.filter((v) => v.deployURL || v.deployYAML).map((v) => String(v.version)), ownManifest.version];
    const [newest, bundleVersion, ...older] = semvers.filter((v) => !own.includes(v));
    const { blocked, notes } = pickerBlockers(tool, semvers, '4.22');
    expect(newest).toBe('9.9.9');
    expect(Object.keys(blocked).sort()).toEqual([newest, ...older].sort());
    expect(blocked[bundleVersion]).toBeUndefined();
    own.forEach((v) => expect(blocked[v]).toBeUndefined());
    expect(notes).toEqual([
      blocked[newest],
      `${blocked[older[0]]} The same applies to ${older.slice(1).join(', ')}.`,
    ]);
    expect(notes[0]).toMatch(/9\.9\.9 needs a newer Community Tools Storefront/);
    expect(notes[1]).toMatch(/can't be installed by this storefront/);
  });

  it('checks row labels when the cluster version is unknown', () => {
    const sos = bundled('oct-shift-on-shift-virt');
    const labels = sos.spec.versions!.map(versionLabel);
    const { blocked } = pickerBlockers(sos, labels, '', true);
    const own = sos.spec.versions!.filter((v) => v.deployURL || v.deployYAML).map((v) => String(v.version));
    const bundleVersion = compatibleSemvers(sos.spec, '').find((v) => !own.includes(v));
    const open = labels.filter((l) => !blocked[l]);
    expect(open.every((l) => l.startsWith(`${bundleVersion} `) || own.includes(l.split(' ')[0]))).toBe(true);
    expect(open.some((l) => l.startsWith(`${bundleVersion} `))).toBe(true);
    expect(Object.keys(blocked).length).toBeGreaterThan(0);
  });

  it('one-click Add falls back from a blocked default to the newest installable version, or to none', () => {
    const sos = bundled('oct-shift-on-shift-virt');
    const newer = { version: '9.9.9', channel: 'stable', openshift: '4.22', image: 'quay.io/x/sos:9.9.9-ocp4.22' };
    const tool = { ...sos, spec: { ...sos.spec, versions: [...sos.spec.versions!, newer] } };
    const bundleVersion = compatibleSemvers(sos.spec, '4.22')[0];
    expect(installableDefault(tool, newer, '4.22')?.version).toBe(bundleVersion);
    const ok = sos.spec.versions!.find((v) => v.version === bundleVersion);
    expect(installableDefault(tool, ok, '4.22')).toBe(ok);
    const onlyNewer = { ...sos, spec: { ...sos.spec, versions: [newer] } };
    expect(installableDefault(onlyNewer, newer, '4.22')).toBeNull();
  });

  it('disables nothing for a plugin-only tool', () => {
    const bond = bundled('oct-network-bond');
    expect(pickerBlockers(bond, compatibleSemvers(bond.spec, '4.22'), '4.22')).toEqual({ blocked: {}, notes: [] });
  });
});

describe('addVersionFor (the version an uninstalled tile shows)', () => {
  const bundled = (id: string) => bundledCommunityTools().find((t) => t.metadata.name === id)!;
  const row = (version: string, openshift: string, extra: Record<string, unknown> = {}) => ({
    version,
    channel: 'stable',
    openshift,
    image: `quay.io/x/tool:${version}-ocp${openshift}`,
    ...extra,
  });

  it("is the newest compatible version for a plugin-only tool, as one-click Add picks it", () => {
    const bond = bundled('oct-network-bond');
    const newest = compatibleSemvers(bond.spec, '4.22')[0];
    expect(addVersionFor(bond, '4.22')).toEqual({ version: newest, latest: true });
  });

  it('is the newest installable version, not "Latest", when this storefront cannot install the newest', () => {
    const sos = bundled('oct-shift-on-shift-virt');
    const tool = { ...sos, spec: { ...sos.spec, versions: [...sos.spec.versions!, row('9.9.9', '4.22')] } };
    const oneClick = installableDefault(tool, tool.spec.versions!.find((v) => v.version === '9.9.9'), '4.22');
    expect(oneClick?.version).toBeTruthy();
    expect(addVersionFor(tool, '4.22')).toEqual({ version: oneClick!.version, latest: false });
  });

  it('follows a pinVersion and does not call it "Latest"', () => {
    const bond = bundled('oct-network-bond');
    const tool = { ...bond, spec: { ...bond.spec, versions: [row('0.1.0', '4.22'), row('0.2.0', '4.22')], pinVersion: '0.1.0' } };
    expect(addVersionFor(tool, '4.22')).toEqual({ version: '0.1.0', latest: false });
  });

  it('is undefined when nothing is installable or Add would ask for a version', () => {
    const sos = bundled('oct-shift-on-shift-virt');
    const onlyNewer = { ...sos, spec: { ...sos.spec, versions: [row('9.9.9', '4.22')] } };
    expect(addVersionFor(onlyNewer, '4.22')).toBeUndefined();
    const bond = bundled('oct-network-bond');
    const old = { ...bond, spec: { ...bond.spec, versions: [row('0.1.0', '4.20'), row('0.2.0', '4.20')] } };
    expect(addVersionFor(old, '4.22')).toBeUndefined();
    // Cluster version unknown with several rows: Add opens the picker.
    expect(addVersionFor(old, '')).toBeUndefined();
  });
});

describe('tileInstalledVersion (a tool deleted by hand shows no installed version)', () => {
  it('drops the installed.json record when the plugin list says the tool is gone', () => {
    expect(tileInstalledVersion({ installed: false, pluginsKnown: true, record: '1.0.1' })).toBeUndefined();
  });

  it('shows the record, else the detected version, for an installed tool', () => {
    expect(tileInstalledVersion({ installed: true, pluginsKnown: true, record: '1.0.1', detected: '1.0.0' })).toBe('1.0.1');
    expect(tileInstalledVersion({ installed: true, pluginsKnown: true, detected: '1.0.0' })).toBe('1.0.0');
  });

  it('keeps the record when the plugin list cannot be read (not loaded yet, or no access)', () => {
    expect(tileInstalledVersion({ installed: false, pluginsKnown: false, record: '1.0.1', detected: '1.0.0' })).toBe('1.0.1');
    expect(tileInstalledVersion({ installed: false, pluginsKnown: false, detected: '1.0.0' })).toBeUndefined();
  });
});

describe('catalogLoading (version actions wait for the synced catalog)', () => {
  const pub = (iso: string) => ({ ok: true, source: 'public' as const, checkedAt: iso });
  const seed = (iso?: string) => ({ ok: false, source: 'bundled' as const, ...(iso ? { checkedAt: iso } : {}) });
  const filled = pub('2026-12-08T10:00:00Z');
  const base: CatalogLoadingInput = { cacheLoaded: true, cacheError: '', sync: filled, startupPending: false };

  it('waits until the cache watch has answered', () => {
    expect(catalogLoading({ ...base, cacheLoaded: false, sync: seed(), startupPending: true })).toBe(true);
  });

  it('never waits for a cache it cannot read', () => {
    expect(catalogLoading({ ...base, cacheLoaded: false, cacheError: 'forbidden', startupPending: true })).toBe(false);
  });

  it('waits while the mount sync runs over the bundled seed (new install, storefront upgrade, no cache yet)', () => {
    expect(catalogLoading({ ...base, sync: seed('2026-12-08T10:00:00Z'), startupPending: true })).toBe(true);
    expect(catalogLoading({ ...base, sync: seed(), startupPending: true })).toBe(true);
  });

  it('never waits over a cache an earlier sync filled, during or after the mount sync', () => {
    expect(catalogLoading({ ...base, startupPending: true })).toBe(false);
    expect(catalogLoading({ ...base, sync: { ok: false, source: 'cache', checkedAt: '2026-12-08T10:00:00Z' }, startupPending: true })).toBe(false);
    // The hourly sync wrote a newer sync.json the watch hasn't delivered yet (or polls every 30 s): no wait.
    expect(catalogLoading({ ...base, sync: filled, startupStatus: pub('2026-12-08T11:00:00Z') })).toBe(false);
  });

  it('over the bundled seed, after a public sync, waits until the watch has delivered what it wrote', () => {
    const wrote = pub('2026-12-08T11:00:00Z');
    expect(catalogLoading({ ...base, sync: seed('2026-12-08T10:59:50Z'), startupStatus: wrote })).toBe(true);
    expect(catalogLoading({ ...base, sync: wrote, startupStatus: wrote })).toBe(false);
    expect(catalogLoading({ ...base, sync: pub('2026-12-08T11:00:05Z'), startupStatus: wrote })).toBe(false);
  });

  it('over the bundled seed, fails open once the mount sync is done without a public catalog', () => {
    expect(catalogLoading({ ...base, sync: seed() })).toBe(false); // the sync threw (no write access, say)
    expect(catalogLoading({ ...base, sync: seed(), startupStatus: { ok: false, source: 'cache', checkedAt: '2026-12-08T11:00:00Z' } })).toBe(false);
    // publicCatalog: off answers without writing.
    expect(catalogLoading({ ...base, sync: seed(), startupStatus: { ok: true, source: 'cache', checkedAt: '2026-12-08T11:00:00Z' } })).toBe(false);
    expect(catalogLoading({ ...base, sync: seed(), startupStatus: { ok: true, source: 'public', checkedAt: 'not a date' } })).toBe(false);
  });
});

describe('loadingStep (the hub latches catalogLoading and caps it)', () => {
  const pub = (iso: string) => ({ ok: true, source: 'public' as const, checkedAt: iso });
  const wrote = pub('2026-12-08T11:00:00Z');
  const seeded = { ok: false, source: 'bundled' as const, checkedAt: '2026-12-08T10:59:50Z' };
  type Step = CatalogLoadingInput & { capped: boolean };
  const start: Step = { cacheLoaded: true, cacheError: '', sync: seeded, startupPending: true, capped: false };
  /** Feeds the inputs through the latch as the hook does, render by render. */
  const run = (steps: Step[]) => {
    let settled = false;
    return steps.map((step) => {
      const next = loadingStep(settled, step);
      settled = next.settled;
      return next.loading;
    });
  };

  it('stays loaded when a later sync.json is older (a tab whose clock is behind, writes out of order)', () => {
    const done: Step = { ...start, startupPending: false, startupStatus: wrote, sync: wrote };
    const older = { ...done, sync: { ...seeded, checkedAt: '2026-12-08T10:00:00Z' } };
    expect(catalogLoading(older)).toBe(true); // the raw answer would disable the actions again
    expect(run([start, { ...start, startupPending: false, startupStatus: wrote }, done, older])).toEqual([true, true, false, false]);
  });

  it('stays loaded when sync.json is removed from the cache after it was seen', () => {
    const done: Step = { ...start, startupPending: false, startupStatus: wrote, sync: wrote };
    const removed = { ...done, sync: { ok: false, source: 'bundled' as const } };
    expect(catalogLoading(removed)).toBe(true);
    expect(run([done, removed])).toEqual([false, false]);
  });

  it('does not settle while the mount sync runs: a storefront upgrade re-seeds the old cache the watch delivered first', () => {
    const oldCache = pub('2026-12-08T09:00:00Z');
    expect(run([
      { ...start, sync: oldCache }, // the watch delivers the old cache: nothing to wait for yet
      start, // ensureCacheSeeded re-seeded it: wait
      { ...start, startupPending: false, startupStatus: wrote }, // the sync wrote, the watch hasn't delivered it
      { ...start, startupPending: false, startupStatus: wrote, sync: wrote },
    ])).toEqual([false, true, true, false]);
  });

  it('gives up waiting at the mount cap even if the mount sync never finishes', () => {
    expect(run([start, { ...start, capped: true }, start])).toEqual([true, false, false]);
  });

  it('gives up waiting at the cap after the mount sync finished', () => {
    const stuck: Step = { ...start, startupPending: false, startupStatus: wrote };
    expect(run([start, stuck, { ...stuck, capped: true }, stuck])).toEqual([true, true, false, false]);
  });
});

type Patch = { op: string; path: string; value?: unknown };
const patchOps = (call: number) => (vi.mocked(k8sPatch).mock.calls[call][0] as unknown as { data: Patch[] }).data;
const getMock = vi.mocked(k8sGet) as unknown as ReturnType<typeof vi.fn>;

describe('ensureCacheSeeded (F-12)', () => {
  beforeEach(() => {
    vi.mocked(k8sPatch).mockReset();
    getMock.mockReset();
  });
  const cache = (data: Record<string, string>) => getMock.mockResolvedValue({ metadata: { name: 'community-tools-cache' }, data });

  it('does not re-seed when the cache was seeded by a newer storefront (an old tab)', async () => {
    cache({ 'community.yaml': 'x', 'bundled-version': '99.0.0' });
    await ensureCacheSeeded();
    expect(k8sPatch).not.toHaveBeenCalled();
  });

  it('does not re-seed the same version', async () => {
    cache({ 'community.yaml': 'x', 'bundled-version': STOREFRONT_VERSION });
    await ensureCacheSeeded();
    expect(k8sPatch).not.toHaveBeenCalled();
  });

  it('re-seeds after an upgrade and keeps installed.json', async () => {
    cache({ 'community.yaml': 'x', 'bundled-version': '1.0.0', 'installed.json': '{"oct-a":{"version":"1.0.0"}}' });
    await ensureCacheSeeded();
    const ops = patchOps(0);
    const byPath = Object.fromEntries(ops.map((o) => [o.path, o.value]));
    expect(byPath['/data/bundled-version']).toBe(STOREFRONT_VERSION);
    expect(byPath['/data/installed.json']).toBe('{"oct-a":{"version":"1.0.0"}}');
    expect(byPath['/data/community.yaml']).not.toBe('x');
  });

  it('re-seeds a cache without a bundled-version', async () => {
    cache({ 'community.yaml': 'x' });
    await ensureCacheSeeded();
    expect(k8sPatch).toHaveBeenCalledTimes(1);
  });

  it('seeds the empty ConfigMap deploy/install.yaml creates (no data field) on the first hub load', async () => {
    getMock.mockResolvedValue({ metadata: { name: 'community-tools-cache' } });
    await ensureCacheSeeded();
    const [op] = patchOps(0) as unknown as { op: string; path: string; value: Record<string, string> }[];
    expect(op).toMatchObject({ op: 'add', path: '/data' });
    expect(op.value['bundled-version']).toBe(STOREFRONT_VERSION);
    expect(op.value['community.yaml']).toContain('kind: CommunityTool');
    expect(JSON.parse(op.value['sync.json']).source).toBe('bundled');
  });

  it('treats a 409 on create as seeded by another tab (fresh install, two tabs)', async () => {
    getMock.mockRejectedValue(Object.assign(new Error('not found'), { json: { code: 404 } }));
    vi.mocked(k8sCreate).mockReset().mockRejectedValue(Object.assign(new Error('already exists'), { json: { code: 409 } }));
    await expect(ensureCacheSeeded()).resolves.toBeUndefined();
    expect(k8sCreate).toHaveBeenCalledTimes(1);
    vi.mocked(k8sCreate).mockRejectedValue(Object.assign(new Error('forbidden'), { json: { code: 403 } }));
    await expect(ensureCacheSeeded()).rejects.toThrow(/forbidden/);
    vi.mocked(k8sCreate).mockReset();
  });

  it('seeds an empty cache the first time', async () => {
    cache({});
    await ensureCacheSeeded();
    const byPath = Object.fromEntries(patchOps(0).map((o) => [o.path, o.value]));
    expect(byPath['/data/bundled-version']).toBe(STOREFRONT_VERSION);
    expect(byPath['/data/stats.json']).toBe('{}');
  });

  it('seeds again after a re-apply removed community.yaml, keeping stats.json and installed.json', async () => {
    // oc apply of a newer install.yaml (data: {}) over a cache an older install.yaml created
    // deletes community.yaml (it was in last-applied); the storefront's own keys stay.
    const stats = '{"oct-a":{"downloads":3,"ratingSum":9,"ratingCount":2,"clusterRating":5}}';
    cache({ 'stats.json': stats, 'installed.json': '{"oct-a":{"version":"1.0.0"}}', 'bundled-version': STOREFRONT_VERSION });
    await ensureCacheSeeded();
    const ops = patchOps(0);
    const paths = ops.map((o) => o.path);
    expect(paths).toContain('/data/community.yaml');
    expect(paths).not.toContain('/data/stats.json');
    expect(paths).not.toContain('/data/installed.json');
  });
});

describe('refreshPublicCatalogIntoCache from an older tab (F-12)', () => {
  let cacheData: Record<string, string>;
  beforeEach(() => {
    vi.mocked(k8sPatch).mockReset();
    getMock.mockReset();
    getMock.mockImplementation(async ({ name }: { name: string }) => {
      if (name !== 'community-tools-cache') throw Object.assign(new Error('not found'), { json: { code: 404 } });
      return { metadata: { name }, data: cacheData };
    });
    vi.mocked(consoleFetchJSON).mockResolvedValue({ extensions: [{ id: 'oct-banner', downloads: 7 }] });
  });
  const written = () => patchOps(0).map((o) => o.path).sort();

  it('updates only the stats and the sync status when the cache was seeded by a newer storefront', async () => {
    cacheData = { 'community.yaml': 'newer catalog', 'bundled-version': '99.0.0' };
    expect((await refreshPublicCatalogIntoCache(true)).ok).toBe(true);
    expect(written()).toEqual(['/data/stats.json', '/data/sync.json']);
    expect(JSON.parse(patchOps(0).find((o) => o.path === '/data/stats.json')!.value as string)['oct-banner'].publicDownloads).toBe(7);
  });

  it('follows a storefront changed back to an older version (installed.json), so its catalog never freezes', async () => {
    const installed = (version: string) => JSON.stringify({ 'oct-storefront': { version, channel: 'stable' } });
    cacheData = { 'community.yaml': 'x', 'bundled-version': '99.0.0', 'installed.json': installed(STOREFRONT_VERSION) };
    await refreshPublicCatalogIntoCache(true);
    expect(written()).toEqual(['/data/community.yaml', '/data/stats.json', '/data/sync.json']);

    vi.mocked(k8sPatch).mockReset();
    cacheData = { 'community.yaml': 'x', 'bundled-version': '1.0.0', 'installed.json': installed('99.0.0') };
    await refreshPublicCatalogIntoCache(true);
    expect(written()).toEqual(['/data/stats.json', '/data/sync.json']);
  });

  describe('the deployed storefront version is the truth (E2E B3)', () => {
    const deployment = (image: string) => ({ metadata: { name: 'oct-storefront' }, spec: { template: { spec: { containers: [{ name: 'plugin', image }] } } } });
    const serve = (image: string) =>
      getMock.mockImplementation(async ({ model, name }: { model: { kind: string }; name: string }) => {
        if (name === 'community-tools-cache') return { metadata: { name, resourceVersion: String(rv) }, data: cacheData };
        if (model.kind === 'Deployment' && name === 'oct-storefront') return deployment(image);
        throw Object.assign(new Error('not found'), { json: { code: 404 } });
      });
    const installed = (version: string) => JSON.stringify({ 'oct-storefront': { version, channel: 'stable' } });
    let rv = 5;
    beforeEach(() => {
      rv = 5;
    });

    it('the storefront tile shows the deployed version, else its record, else this tab\'s', () => {
      expect(storefrontTileVersion('9.0.0', '8.0.0')).toBe('9.0.0');
      expect(storefrontTileVersion(undefined, '8.0.0')).toBe('8.0.0');
      expect(storefrontTileVersion(undefined, undefined)).toBe(STOREFRONT_VERSION);
    });

    it('a cache that is not seeded yet (404) is not a read error; a 403 is', () => {
      expect(cacheReadError(undefined)).toBe('');
      expect(cacheReadError(Object.assign(new Error('not found'), { json: { code: 404 } }))).toBe('');
      expect(cacheReadError(Object.assign(new Error('x'), { json: { code: 403, message: 'configmaps is forbidden' } }))).toBe('configmaps is forbidden');
    });

    it('reads the version from the plugin image tag; a dev tag is unknown', () => {
      expect(storefrontVersionOf(deployment('quay.io/o/oct-storefront:1.6.3-ocp4.22') as never)).toEqual({ version: '1.6.3', image: 'quay.io/o/oct-storefront:1.6.3-ocp4.22' });
      expect(storefrontVersionOf(deployment('quay.io/o/oct-storefront:dev') as never)).toBeUndefined();
    });

    it('a tab older than the deployed storefront never rewrites community.yaml, whatever installed.json says', async () => {
      serve('quay.io/o/oct-storefront:99.0.0-ocp4.22');
      cacheData = { 'community.yaml': 'x', 'bundled-version': '1.0.0', 'installed.json': installed(STOREFRONT_VERSION) };
      await refreshPublicCatalogIntoCache(true);
      expect(written()).not.toContain('/data/community.yaml');
      // The stale record follows the deployed version: re-read, written only if unchanged since.
      expect(patchOps(1)[0]).toEqual({ op: 'test', path: '/metadata/resourceVersion', value: '5' });
      const record = JSON.parse(patchOps(1)[1].value as string);
      expect(record['oct-storefront']).toEqual({ version: '99.0.0', channel: 'stable', image: 'quay.io/o/oct-storefront:99.0.0-ocp4.22' });
    });

    it('a conflicting change to the cache re-reads it once before refreshing the record', async () => {
      serve('quay.io/o/oct-storefront:99.0.0-ocp4.22');
      cacheData = { 'community.yaml': 'x', 'bundled-version': '1.0.0', 'installed.json': installed('1.0.0') };
      vi.mocked(k8sPatch)
        .mockResolvedValueOnce({}) // stats and sync
        .mockImplementationOnce(async () => {
          // Someone recorded another tool in between.
          cacheData = { ...cacheData, 'installed.json': JSON.stringify({ ...JSON.parse(installed('1.0.0')), 'oct-a': { version: '2.0.0' } }) };
          rv = 6;
          throw Object.assign(new Error('test failed'), { json: { code: 422 } });
        })
        .mockResolvedValue({});
      await refreshPublicCatalogIntoCache(true);
      expect(patchOps(2)[0]).toEqual({ op: 'test', path: '/metadata/resourceVersion', value: '6' });
      expect(Object.keys(JSON.parse(patchOps(2)[1].value as string)).sort()).toEqual(['oct-a', 'oct-storefront']);
    });

    it('a storefront changed back to an older version keeps syncing (deployed equals the running tab)', async () => {
      serve(`quay.io/o/oct-storefront:${STOREFRONT_VERSION}-ocp4.22`);
      cacheData = { 'community.yaml': 'x', 'bundled-version': '99.0.0', 'installed.json': installed(STOREFRONT_VERSION) };
      await refreshPublicCatalogIntoCache(true);
      expect(written()).toEqual(['/data/community.yaml', '/data/stats.json', '/data/sync.json']);
    });

    it('falls back to installed.json and bundled-version when the deployed version is unknown', async () => {
      serve('quay.io/o/oct-storefront:dev');
      cacheData = { 'community.yaml': 'x', 'bundled-version': '1.0.0', 'installed.json': installed('99.0.0') };
      await refreshPublicCatalogIntoCache(true);
      expect(written()).toEqual(['/data/stats.json', '/data/sync.json']);
    });
  });

  it('rewrites community.yaml from the storefront that seeded it, or a newer one', async () => {
    for (const seeded of [STOREFRONT_VERSION, '1.0.0']) {
      vi.mocked(k8sPatch).mockReset();
      cacheData = { 'community.yaml': 'x', 'bundled-version': seeded };
      await refreshPublicCatalogIntoCache(true);
      expect(written()).toEqual(['/data/community.yaml', '/data/stats.json', '/data/sync.json']);
    }
  });
});

describe('a cache that cannot be read is not treated as missing (E2E B2)', () => {
  beforeEach(() => {
    vi.mocked(k8sPatch).mockReset();
    vi.mocked(k8sCreate).mockReset();
    getMock.mockReset();
    getMock.mockImplementation(async ({ name }: { name: string }) => {
      if (name === 'community-tools-cache') throw Object.assign(new Error('configmaps "community-tools-cache" is forbidden'), { json: { code: 403 } });
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    });
    vi.mocked(consoleFetchJSON).mockResolvedValue({ extensions: [] });
  });

  it('seeding and syncing surface the 403 instead of trying to create the ConfigMap', async () => {
    await expect(ensureCacheSeeded()).rejects.toThrow(/forbidden/);
    await expect(refreshPublicCatalogIntoCache(true)).rejects.toThrow(/forbidden/);
    expect(k8sCreate).not.toHaveBeenCalled();
    expect(k8sPatch).not.toHaveBeenCalled();
  });

  it('a cache that does not exist is still created', async () => {
    getMock.mockImplementation(async () => {
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    });
    vi.mocked(k8sCreate).mockResolvedValue({});
    await ensureCacheSeeded();
    expect(k8sCreate).toHaveBeenCalledTimes(1);
  });
});

describe('setPluginEnabled (F-11)', () => {
  let rv = 0;
  let plugins: string[] | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    rv = 1;
    plugins = ['oct-storefront'];
    getMock.mockReset();
    getMock.mockImplementation(async () => ({
      metadata: { name: 'cluster', resourceVersion: String(rv) },
      spec: plugins ? { plugins: [...plugins] } : {},
    }));
    vi.mocked(k8sPatch).mockReset();
    vi.mocked(k8sPatch).mockResolvedValue({});
  });
  afterEach(() => vi.useRealTimers());
  const conflict = (code: number) => Object.assign(new Error('changed'), { json: { code } });
  /** Runs it through every backoff wait; resolves to the error it threw, if any. */
  const settle = async (p: Promise<void>) => {
    const out = p.then(() => undefined, (e: Error) => e);
    await vi.runAllTimersAsync();
    return out;
  };

  it('replaces spec.plugins only if spec.plugins is unchanged since it was read (status writes do not conflict)', async () => {
    await setPluginEnabled('oct-a', true);
    expect(patchOps(0)).toEqual([
      { op: 'test', path: '/spec/plugins', value: ['oct-storefront'] },
      { op: 'replace', path: '/spec/plugins', value: ['oct-storefront', 'oct-a'] },
    ]);
  });

  it('adds spec.plugins only if the Console is unchanged when it has none', async () => {
    plugins = undefined;
    await setPluginEnabled('oct-a', true);
    expect(patchOps(0)).toEqual([
      { op: 'test', path: '/metadata/resourceVersion', value: '1' },
      { op: 'add', path: '/spec/plugins', value: ['oct-a'] },
    ]);
  });

  it('re-reads and keeps a plugin another writer added in between (422 test failure, 409 conflict)', async () => {
    vi.mocked(k8sPatch)
      .mockImplementationOnce(async () => {
        // Someone else enables oct-operator after our read.
        plugins = ['oct-storefront', 'oct-operator'];
        rv = 2;
        throw conflict(422);
      })
      .mockRejectedValueOnce(conflict(409))
      .mockResolvedValue({});
    expect(await settle(setPluginEnabled('oct-storefront', false))).toBeUndefined();
    expect(k8sPatch).toHaveBeenCalledTimes(3);
    expect(patchOps(2)).toEqual([
      { op: 'test', path: '/spec/plugins', value: ['oct-storefront', 'oct-operator'] },
      { op: 'replace', path: '/spec/plugins', value: ['oct-operator'] },
    ]);
  });

  it('waits 200, 400 and 800 ms before the retries, then gives up', async () => {
    vi.mocked(k8sPatch).mockRejectedValue(conflict(409));
    const done = setPluginEnabled('oct-a', true).then(() => undefined, (e: Error) => e);
    const calls = () => vi.mocked(k8sPatch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(0);
    expect(calls()).toBe(1);
    for (const [wait, after] of [[200, 2], [400, 3], [800, 4]]) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(calls()).toBe(after - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls()).toBe(after);
    }
    expect((await done)?.message).toBe('changed');
  });

  it('does not retry other errors', async () => {
    vi.mocked(k8sPatch).mockRejectedValue(conflict(403));
    expect((await settle(setPluginEnabled('oct-a', true)))?.message).toBe('changed');
    expect(k8sPatch).toHaveBeenCalledTimes(1);
  });
});
