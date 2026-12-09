import { readFileSync } from 'fs';
import { join } from 'path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, evaluate, InstallContext, parsePolicy, Policy, telemetryAllows } from '../policy';
import { deriveProfile, SecurityProfile } from '../security-profile';

const deploy = (name: string) => readFileSync(join(__dirname, '../../../catalog/deploy', `${name}.yaml`), 'utf8');

const PLUGIN_ONLY = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec:
  template:
    spec:
      containers: [{ name: p, image: "quay.io/example/oct-x:1.0.0-ocp4.22" }]
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: oct-x }
spec: { backend: { type: Service, service: { name: oct-x, namespace: oct-x, port: 9443 } } }
`;

function ctx(profile: SecurityProfile, extra: Partial<InstallContext> = {}): InstallContext {
  return { toolId: 'oct-x', source: 'community', action: 'add', profile, ...extra };
}
const policy = (yaml: string): Policy => parsePolicy(yaml);

describe('parsePolicy', () => {
  it('returns the defaults for an absent or empty policy', () => {
    expect(parsePolicy(undefined)).toEqual(DEFAULT_POLICY);
    expect(parsePolicy('')).toEqual(DEFAULT_POLICY);
    expect(parsePolicy('# only comments\n')).toEqual(DEFAULT_POLICY);
  });

  it('the shipped example (deploy/policy) equals the defaults', () => {
    const cm = load(readFileSync(join(__dirname, '../../../deploy/policy/community-tools-policy.yaml'), 'utf8')) as {
      data: Record<string, string>;
    };
    const w: string[] = [];
    expect(parsePolicy(cm.data['policy.yaml'], w)).toEqual(DEFAULT_POLICY);
    expect(w).toEqual([]);
  });

  it('never throws; invalid values fall back with warnings', () => {
    const w: string[] = [];
    const p = parsePolicy('mode: lockdown\nreview: always\nallowRoutes: "no"\nmaxLevel: root\n', w);
    expect(p.mode).toBe('warn');
    expect(p.review).toBe('always');
    expect(p.allowRoutes).toBe(true);
    expect(p.maxLevel).toBeUndefined();
    expect(w).toHaveLength(3);
    const w2: string[] = [];
    expect(parsePolicy('mode: [unclosed', w2)).toEqual(DEFAULT_POLICY);
    expect(w2[0]).toMatch(/not valid YAML/);
    expect(parsePolicy('- a list', w2)).toEqual(DEFAULT_POLICY);
  });

  it('reads a string list setting as comma-separated, with a warning (never as "any")', () => {
    const w: string[] = [];
    const p = parsePolicy('allowedRegistries: "quay.io/a, registry.redhat.io"\nallowedDeployHosts: Example.com\nperTool:\n  oct-x:\n    allowedRegistries: quay.io/x\n', w);
    expect(p.allowedRegistries).toEqual(['quay.io/a', 'registry.redhat.io']);
    expect(p.allowedDeployHosts).toEqual(['example.com']);
    expect(p.perTool['oct-x'].allowedRegistries).toEqual(['quay.io/x']);
    expect(w).toHaveLength(3);
    expect(w[0]).toContain('should be a YAML list');
    const w2: string[] = [];
    expect(parsePolicy('allowedRegistries: 5\n', w2).allowedRegistries).toEqual([]);
    expect(w2[0]).toContain('must be a list');
  });

  it('accepts backend overrides of audit or enforce only', () => {
    const w: string[] = [];
    const p = parsePolicy('backends:\n  oct-baremetal: { authMode: audit }\n  oct-x: { authMode: off }\n  Bad_Name: { authMode: audit }\n', w);
    expect(p.backends).toEqual({ 'oct-baremetal': { authMode: 'audit' } });
    expect(w).toHaveLength(2);
  });

  it('parses per-tool overrides', () => {
    const p = parsePolicy('maxLevel: namespaced\nperTool:\n  oct-baremetal: { maxLevel: privileged, allowRoutes: true }\n');
    expect(p.perTool['oct-baremetal']).toEqual({ maxLevel: 'privileged', allowRoutes: true });
  });
});

describe('evaluate: defaults keep today\'s behaviour', () => {
  it('allows a plugin-only tool with no review', () => {
    const d = evaluate(DEFAULT_POLICY, ctx(deriveProfile(PLUGIN_ONLY)));
    expect(d).toEqual({ outcome: 'allow', review: false, reasons: [] });
  });

  it.each(['oct-baremetal', 'oct-shift-on-shift-virt', 'oct-storage-bench', 'oct-windows-builder'])(
    'never blocks %s, but shows the review screen',
    (name) => {
      const d = evaluate(DEFAULT_POLICY, ctx(deriveProfile(deploy(name)), { toolId: name }));
      expect(d.outcome).not.toBe('block');
      expect(d.review).toBe(true);
    },
  );

  it('reviews external and public-only tools even when plugin-only', () => {
    const p = deriveProfile(PLUGIN_ONLY);
    expect(evaluate(DEFAULT_POLICY, ctx(p, { source: 'external' })).review).toBe(true);
    expect(evaluate(DEFAULT_POLICY, ctx(p, { publicOnly: true })).review).toBe(true);
  });

  it('review: never with mode: off is exactly today (no screen, no reasons)', () => {
    const p = policy('mode: off\nreview: never\nmaxLevel: plugin\nallowRoutes: false\n');
    const d = evaluate(p, ctx(deriveProfile(deploy('oct-baremetal'))));
    expect(d).toEqual({ outcome: 'allow', review: false, reasons: [] });
  });
});

describe('evaluate: modes', () => {
  const bm = () => deriveProfile(deploy('oct-baremetal'));

  it('warn turns a block into a review with an explanation', () => {
    const d = evaluate(policy('maxLevel: namespaced'), ctx(bm()));
    expect(d.outcome).toBe('review');
    expect(d.reasons.find((r) => r.id === 'max-level')?.message).toMatch(/enforce mode/);
  });

  it('enforce blocks', () => {
    const d = evaluate(policy('mode: enforce\nmaxLevel: namespaced'), ctx(bm()));
    expect(d.outcome).toBe('block');
    expect(d.review).toBe(true);
  });

  it('a per-tool exception lifts the limit for that tool only', () => {
    const p = policy('mode: enforce\nmaxLevel: namespaced\nperTool:\n  oct-baremetal: { maxLevel: privileged }\n');
    expect(evaluate(p, ctx(bm(), { toolId: 'oct-baremetal' })).outcome).not.toBe('block');
    expect(evaluate(p, ctx(bm(), { toolId: 'oct-other' })).outcome).toBe('block');
  });

  it('review: always shows the screen for plugin-only tools', () => {
    expect(evaluate(policy('review: always'), ctx(deriveProfile(PLUGIN_ONLY))).review).toBe(true);
  });
});

describe('evaluate: individual rules (enforce)', () => {
  const enforce = (y: string) => policy(`mode: enforce\n${y}`);
  const plugin = () => deriveProfile(PLUGIN_ONLY);

  it('external: block / review', () => {
    expect(evaluate(enforce('external: block'), ctx(plugin(), { source: 'external' })).outcome).toBe('block');
    expect(evaluate(enforce('external: review'), ctx(plugin(), { source: 'external' })).outcome).toBe('review');
    expect(evaluate(enforce('external: block'), ctx(plugin())).outcome).toBe('allow');
  });

  it('externalMaxLevel applies to external tools only', () => {
    const p = enforce('externalMaxLevel: plugin');
    const sos = deriveProfile(deploy('oct-shift-on-shift-virt'));
    expect(evaluate(p, ctx(sos, { source: 'external' })).outcome).toBe('block');
    expect(evaluate(p, ctx(sos)).outcome).toBe('allow');
  });

  it('allowRoutes: false blocks bundles with a Route', () => {
    const bm = deriveProfile(deploy('oct-baremetal'));
    expect(bm.routes.length).toBeGreaterThan(0);
    expect(evaluate(enforce('allowRoutes: false'), ctx(bm)).reasons.map((r) => r.id)).toContain('route');
  });

  it('a blocked registry says what a cluster admin adds to allowedRegistries; for a packaged upstream project, why', () => {
    const reason = (extra: Partial<InstallContext> = {}) =>
      evaluate(enforce('allowedRegistries: [quay.io/openshift-community-tools]'), ctx(plugin(), extra)).reasons.find((r) => r.id === 'registry')!;
    expect(reason().message).toBe(
      'Images from registries not on the allowed list: quay.io/example/oct-x:1.0.0-ocp4.22. To install it, a cluster admin adds quay.io/example to allowedRegistries in the cluster policy, or sets perTool.oct-x.allowedRegistries to [quay.io/example] for this tool only (a per-tool list replaces the global one).',
    );
    expect(reason({ upstream: true }).message).toContain("This tool is packaged from an upstream project and runs the upstream's own images.");
    expect(reason({ upstream: true }).gate).toBe('block');
    // The per-tool list replaces the global one, so the hint names every registry the tool uses.
    const two = deriveProfile(`apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec:
  template:
    spec:
      containers:
        - { name: plugin, image: "docker.io/upstream-org/plugin:v1" }
        - { name: helper, image: "quay.io/openshift-community-tools/oct-x-helper:1.0.0-ocp4.22" }
`);
    const msg = evaluate(enforce('allowedRegistries: [quay.io/openshift-community-tools]'), ctx(two)).reasons.find((r) => r.id === 'registry')!.message;
    expect(msg).toContain('a cluster admin adds docker.io/upstream-org to allowedRegistries');
    expect(msg).toContain('sets perTool.oct-x.allowedRegistries to [docker.io/upstream-org, quay.io/openshift-community-tools] for this tool only');
  });

  it('allowedRegistries matches by prefix, not substring', () => {
    expect(evaluate(enforce('allowedRegistries: [quay.io/example]'), ctx(plugin())).outcome).toBe('allow');
    expect(evaluate(enforce('allowedRegistries: [quay.io/exam]'), ctx(plugin())).outcome).toBe('block');
    expect(evaluate(enforce('allowedRegistries: [quay.io]'), ctx(plugin())).outcome).toBe('allow');
  });

  it('requireDigest: community spares external tools; all does not', () => {
    expect(evaluate(enforce('requireDigest: community'), ctx(plugin())).outcome).toBe('block');
    expect(evaluate(enforce('requireDigest: community'), ctx(plugin(), { source: 'external' })).reasons.map((r) => r.id)).not.toContain('digest');
    expect(evaluate(enforce('requireDigest: all'), ctx(plugin(), { source: 'external' })).reasons.map((r) => r.id)).toContain('digest');
  });

  it('allowedDeployHosts checks the manifest host', () => {
    const p = enforce('allowedDeployHosts: [raw.githubusercontent.com]');
    // Pinned, so only the host rule is in play (an unpinned manifest is reviewed: see P1-E below).
    expect(evaluate(p, ctx(plugin(), { deployURL: 'https://raw.githubusercontent.com/x/y.yaml', deploySHA256: 'a'.repeat(64) })).outcome).toBe('allow');
    expect(evaluate(p, ctx(plugin(), { deployURL: 'https://evil.example/y.yaml' })).outcome).toBe('block');
  });

  it('requireNetworkPolicy flags proxied backends without one', () => {
    const mg = deriveProfile(deploy('oct-must-gather'));
    expect(evaluate(enforce('requireNetworkPolicy: true'), ctx(mg)).reasons.map((r) => r.id)).toContain('network-policy');
    // Bare Metal, Storage Bench and Windows Builder ship NetworkPolicies since their security-framework migrations.
    for (const name of ['oct-baremetal', 'oct-storage-bench', 'oct-windows-builder']) {
      const p = deriveProfile(deploy(name));
      expect(evaluate(enforce('requireNetworkPolicy: true'), ctx(p)).reasons.map((r) => r.id), name).not.toContain('network-policy');
    }
  });

  it('rbacWidening applies to updates that add permissions', () => {
    const added = [{ role: 'ClusterRole/oct-x', added: ['get secrets'] }];
    expect(evaluate(enforce('rbacWidening: block'), ctx(plugin(), { action: 'update', rbacAdded: added })).outcome).toBe('block');
    expect(evaluate(enforce('rbacWidening: block'), ctx(plugin(), { action: 'add', rbacAdded: added })).outcome).toBe('allow');
    expect(evaluate(DEFAULT_POLICY, ctx(plugin(), { action: 'update', rbacAdded: added })).review).toBe(true);
  });

  it('an update whose current RBAC could not be read is reviewed, not passed', () => {
    const unknown = { action: 'update' as const, rbacAdded: [], rbacCompareError: 'forbidden' };
    const blocked = evaluate(enforce('rbacWidening: block'), ctx(plugin(), unknown));
    expect(blocked.outcome).toBe('review');
    expect(blocked.reasons.map((r) => r.id)).toContain('rbac-unknown');
    expect(evaluate(DEFAULT_POLICY, ctx(plugin(), unknown)).reasons.find((r) => r.id === 'rbac-unknown')?.gate).toBe('warn');
    expect(evaluate(enforce('rbacWidening: allow'), ctx(plugin(), unknown)).reasons.map((r) => r.id)).not.toContain('rbac-unknown');
    expect(evaluate(enforce('rbacWidening: block'), ctx(plugin(), { ...unknown, action: 'add' })).outcome).toBe('allow');
  });

  it('flags a profile above the declared level, but a declaration never relaxes a rule', () => {
    const sos = deriveProfile(deploy('oct-shift-on-shift-virt'));
    const d = evaluate(DEFAULT_POLICY, ctx(sos, { declared: { schema: 1, level: 'plugin' } }));
    expect(d.reasons.map((r) => r.id)).toContain('exceeds-declaration');
    const strict = evaluate(enforce('maxLevel: plugin'), ctx(sos, { declared: { schema: 1, level: 'plugin' } }));
    expect(strict.outcome).toBe('block');
  });
});

describe('telemetryAllows', () => {
  it('follows the telemetry knob', () => {
    expect(telemetryAllows(DEFAULT_POLICY, 'download')).toBe(true);
    expect(telemetryAllows(policy('telemetry: ratings-only'), 'download')).toBe(false);
    expect(telemetryAllows(policy('telemetry: ratings-only'), 'rating')).toBe(true);
    expect(telemetryAllows(policy('telemetry: off'), 'rating')).toBe(false);
  });
});

describe('review findings B3/B7: rows not from the bundled catalog', () => {
  const profile = deriveProfile(PLUGIN_ONLY);
  it('an unverified row is always reviewed, even if plugin-only', () => {
    const d = evaluate(DEFAULT_POLICY, ctx(profile, { unverifiedRow: true }));
    expect(d.review).toBe(true);
    expect(d.reasons.map((r) => r.id)).toContain('synced-row');
  });
  it('publicCatalog other than full blocks public-only and unverified rows (enforce)', () => {
    const p = parsePolicy('mode: enforce\npublicCatalog: metadata-only\n');
    expect(evaluate(p, ctx(profile, { publicOnly: true })).outcome).toBe('block');
    expect(evaluate(p, ctx(profile, { unverifiedRow: true })).outcome).toBe('block');
    expect(evaluate(p, ctx(profile)).outcome).toBe('allow');
    expect(evaluate(p, ctx(profile, { source: 'external' })).reasons.map((r) => r.id)).not.toContain('public-catalog');
  });
});

describe('a fetched manifest not pinned by sha256 (P1-E)', () => {
  const profile = deriveProfile(PLUGIN_ONLY);
  const url = 'https://raw.githubusercontent.com/example/oct-x/v1.0.0/deploy/bundle.yaml';
  const ids = (p: Policy, extra: Partial<InstallContext>) => evaluate(p, ctx(profile, extra)).reasons.map((r) => r.id);

  it('is reviewed, not blocked, even in enforce', () => {
    const d = evaluate(policy('mode: enforce\nreview: never\n'), ctx(profile, { deployURL: url }));
    expect(d.reasons).toEqual([{ id: 'manifest-unpinned', gate: 'review', message: expect.stringContaining(`The install manifest (${url}) is not pinned by sha256`) }]);
    expect(d.outcome).toBe('review');
    expect(d.review).toBe(true);
  });

  it('is not raised for a pinned manifest, an inline one, or the storefront\'s own rows', () => {
    expect(ids(DEFAULT_POLICY, { deployURL: url, deploySHA256: 'a'.repeat(64) })).not.toContain('manifest-unpinned');
    expect(ids(DEFAULT_POLICY, {})).not.toContain('manifest-unpinned');
    expect(ids(DEFAULT_POLICY, { toolId: 'oct-storefront', deployURL: url })).not.toContain('manifest-unpinned');
  });

  it('applies to external tools too, including one named like the storefront', () => {
    expect(ids(DEFAULT_POLICY, { source: 'external', deployURL: url })).toContain('manifest-unpinned');
    expect(ids(DEFAULT_POLICY, { source: 'external', toolId: 'oct-storefront', deployURL: url })).toContain('manifest-unpinned');
  });

  it('is dropped with every other reason in mode off', () => {
    expect(ids(policy('mode: off\n'), { deployURL: url })).toEqual([]);
  });
});
