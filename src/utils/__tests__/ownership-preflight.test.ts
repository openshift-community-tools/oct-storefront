import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(),
  k8sDelete: vi.fn(),
  k8sGet: vi.fn(),
  k8sListItems: vi.fn(),
  k8sPatch: vi.fn(),
  k8sUpdate: vi.fn(),
}));

// The catalog files are webpack-loaded YAML text in the app; give vitest the same text.
vi.mock('../../../catalog/community.yaml', async () => ({ default: (await import('fs')).readFileSync(new URL('../../../catalog/community.yaml', import.meta.url), 'utf8') }));
vi.mock('../../../catalog/deploy/oct-baremetal.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-bond.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-banner.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-windows-builder.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-storage-bench.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-odf-macvlans.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-hello-world.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-bridge.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-dhcp.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-network-vlan.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-shift-on-shift-virt.yaml', () => ({ default: '' }));
vi.mock('../../../catalog/deploy/oct-must-gather.yaml', () => ({ default: '' }));

import { k8sGet, k8sListItems, K8sResourceCommon } from '@openshift-console/dynamic-plugin-sdk';
import { EXTENSION_LABEL } from '../apply-yaml';
import { classifyOwnership, countsAsInstalled, leftInPlace, LiveObject, ownershipReport, prepareInstall } from '../catalog-actions';
import type { CommunityTool } from '../catalog-types';

const obj = (kind: string, name: string, namespace?: string, owner?: string): K8sResourceCommon => ({
  kind,
  metadata: { name, ...(namespace ? { namespace } : {}), ...(owner !== undefined ? { labels: owner ? { [EXTENSION_LABEL]: owner } : {} } : {}) },
});
/** A bundle object; `live` is the cluster's copy: undefined = doesn't exist, '' = exists unlabelled, else the owner. */
const lo = (kind: string, name: string, namespace: string | undefined, live?: string): LiveObject => ({
  doc: obj(kind, name, namespace),
  live: live === undefined ? undefined : obj(kind, name, namespace, live),
});

describe('classifyOwnership', () => {
  it('classifies by the extension label', () => {
    expect(classifyOwnership(undefined, 'oct-x')).toBe('new');
    expect(classifyOwnership(obj('ClusterRole', 'r', undefined, 'oct-x'), 'oct-x')).toBe('owned');
    expect(classifyOwnership(obj('ClusterRole', 'r', undefined, ''), 'oct-x')).toBe('unlabelled');
    expect(classifyOwnership(obj('ClusterRole', 'r'), 'oct-x')).toBe('unlabelled');
    expect(classifyOwnership(obj('ClusterRole', 'r', undefined, 'oct-other'), 'oct-x')).toBe('other-tool');
  });
  it('compares with the label value the storefront writes (external tool names)', () => {
    expect(classifyOwnership(obj('ClusterRole', 'r', undefined, 'My-Tool'), 'My Tool!')).toBe('owned');
  });
});

describe('ownershipReport', () => {
  it('a fresh install reports nothing', () => {
    const r = ownershipReport([lo('Namespace', 'oct-x', undefined), lo('ClusterRole', 'oct-x', undefined), lo('Service', 's', 'oct-x')], 'oct-x', false);
    expect(r).toEqual({ conflicts: [], unlabelled: [], foreignNamespaces: [] });
  });

  it('only objects labelled for another tool are conflicts', () => {
    const r = ownershipReport(
      [lo('ClusterRole', 'shared', undefined, 'oct-other'), lo('ClusterRole', 'mine', undefined, 'oct-x'), lo('Service', 's', 'oct-x', 'oct-other')],
      'oct-x',
      true,
    );
    expect(r.conflicts).toEqual([
      'ClusterRole/shared already exists and belongs to another tool (communitytools.io/extension: oct-other). Installing this would take it over.',
      'Service/s in oct-x already exists and belongs to another tool (communitytools.io/extension: oct-other). Installing this would take it over.',
    ]);
    expect(r.unlabelled).toEqual([]);
  });

  it('shows unlabelled cluster-scoped objects and objects outside its own namespace, not those inside it', () => {
    const r = ownershipReport(
      [
        lo('Namespace', 'oct-x', undefined),
        lo('Service', 'in-own', 'oct-x', ''),
        lo('ClusterRole', 'operator-role', undefined, ''),
        lo('Role', 'bench', 'openshift-storage', ''),
        lo('ConfigMap', 'cfg', 'openshift-storage', ''),
        lo('PersistentVolumeClaim', 'data', 'openshift-storage', ''),
      ],
      'oct-x',
      false,
    );
    expect(r.conflicts).toEqual([]);
    // Add/Update converges existing ConfigMaps (the bundle's keys) but never touches PVCs.
    expect(r.unlabelled).toEqual([
      { object: 'ClusterRole/operator-role', updated: true },
      { object: 'Role/bench in openshift-storage', updated: true },
      { object: 'ConfigMap/cfg in openshift-storage', updated: true },
      { object: 'PersistentVolumeClaim/data in openshift-storage', updated: false },
    ]);
    expect(r.foreignNamespaces).toEqual([]);
  });

  it('an existing unlabelled Namespace of a tool that is not installed is foreign', () => {
    const r = ownershipReport([lo('Namespace', 'team-a', undefined, ''), lo('RoleBinding', 'rb', 'team-a', '')], 'oct-x', false);
    expect(r.foreignNamespaces).toEqual(['team-a']);
    expect(r.unlabelled).toEqual([
      { object: 'Namespace/team-a', updated: false },
      { object: 'RoleBinding/rb in team-a', updated: true },
    ]);
  });

  it('an installed tool adopts its unlabelled objects quietly (installs from before the label)', () => {
    const r = ownershipReport(
      [lo('Namespace', 'oct-x', undefined, ''), lo('ClusterRole', 'oct-x', undefined, ''), lo('Role', 'bench', 'openshift-storage', '')],
      'oct-x',
      true,
    );
    expect(r).toEqual({ conflicts: [], unlabelled: [], foreignNamespaces: [] });
  });

  it('a Namespace labelled for this tool is its own; one labelled for another tool is foreign and a conflict', () => {
    expect(ownershipReport([lo('Namespace', 'oct-x', undefined, 'oct-x'), lo('Service', 's', 'oct-x', '')], 'oct-x', false)).toEqual({
      conflicts: [],
      unlabelled: [],
      foreignNamespaces: [],
    });
    const r = ownershipReport([lo('Namespace', 'oct-y', undefined, 'oct-y')], 'oct-x', true);
    expect(r.foreignNamespaces).toEqual(['oct-y']);
    expect(r.conflicts).toHaveLength(1);
  });

  it('an existing admission object without this tool\'s label is a conflict, even for an installed tool', () => {
    for (const installed of [false, true]) {
      const r = ownershipReport(
        [lo('ValidatingAdmissionPolicyBinding', 'oct-image-rules', undefined, ''), lo('ValidatingWebhookConfiguration', 'oct-x', undefined, 'oct-x')],
        'oct-x',
        installed,
      );
      expect(r.conflicts).toEqual([
        "ValidatingAdmissionPolicyBinding/oct-image-rules already exists and isn't labelled as this tool's. A tool never takes over an existing admission object: give it a name of its own.",
      ]);
      // No "oc label" hint: following it would hand the pack's binding to the tool.
      expect(r.conflicts.join(' ')).not.toContain('oc label');
      expect(r.unlabelled).toEqual([]);
    }
  });

  it('objects that could not be read are not classified', () => {
    const r = ownershipReport([{ doc: obj('ClusterRole', 'r'), error: 'forbidden' }], 'oct-x', false);
    expect(r).toEqual({ conflicts: [], unlabelled: [], foreignNamespaces: [] });
  });
});

describe('countsAsInstalled', () => {
  const t = (source: 'community' | 'external'): CommunityTool => ({
    apiVersion: 'communitytools.io/v1alpha1',
    kind: 'CommunityTool',
    metadata: { name: 'oct-x' },
    spec: { displayName: 'X', description: '', category: 'management', source, consolePlugin: 'odf-console', validatedOn: [] },
  });
  const record = { 'oct-x': { version: '1.0.0', channel: 'stable' } };
  it.each([
    ['catalog tool, no plugin, no record', 'community', undefined, {}, false],
    ['catalog tool, installed.json record', 'community', undefined, record, true],
    ['catalog tool, unlabelled plugin (installs from before the label)', 'community', '', {}, true],
    ['external tool, unlabelled plugin', 'external', '', {}, false],
    ['external tool, plugin labelled for another tool', 'external', 'oct-other', {}, false],
    ['external tool, plugin labelled for it', 'external', 'oct-x', {}, true],
    ['external tool, installed.json record', 'external', undefined, record, true],
  ] as const)('%s', (_name, source, owner, installed, want) => {
    const plugin = owner === undefined ? undefined : obj('ConsolePlugin', 'odf-console', undefined, owner);
    expect(countsAsInstalled(t(source), plugin, installed)).toBe(want);
  });
});

describe('leftInPlace', () => {
  it('lists labelled objects the new bundle no longer has', () => {
    const labelled = [obj('ClusterRole', 'oct-x'), obj('ClusterRole', 'oct-x-old'), obj('Role', 'bench', 'openshift-storage'), obj('Service', 'oct-x', 'oct-x')];
    const docs = [obj('ClusterRole', 'oct-x'), obj('Service', 'oct-x', 'oct-x'), obj('Role', 'bench', 'oct-x')];
    expect(leftInPlace(labelled, docs)).toEqual(['ClusterRole/oct-x-old', 'Role/bench in openshift-storage']);
    expect(leftInPlace([], docs)).toEqual([]);
  });
});

describe('prepareInstall preflight', () => {
  const BUNDLE = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: sa, namespace: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-x }
rules: [{ apiGroups: [''], resources: [pods], verbs: [get, list] }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: oct-x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: oct-x }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: oct-x }
spec: { backend: { type: Service, service: { name: oct-x, namespace: oct-x, port: 9443 } } }
`;
  const tool = (yaml: string, source: 'community' | 'external' = 'external'): CommunityTool => ({
    apiVersion: 'communitytools.io/v1alpha1',
    kind: 'CommunityTool',
    metadata: { name: 'oct-x' },
    spec: {
      displayName: 'X',
      description: '',
      category: 'management',
      source,
      consolePlugin: 'oct-x',
      validatedOn: ['4.22'],
      versions: [{ version: '1.0.0', openshift: ['4.22'], deployYAML: yaml }],
    },
  });

  /** Cluster objects by kind/namespace/name; anything else is not found. */
  let cluster: Record<string, unknown>;
  let labelled: Record<string, K8sResourceCommon[]>;
  const put = (kind: string, name: string, ns: string | undefined, extra: Record<string, unknown> = {}) => {
    cluster[`${kind}/${ns || ''}/${name}`] = { kind, metadata: { name, namespace: ns }, ...extra };
  };
  const notFound = () => Object.assign(new Error('not found'), { json: { code: 404 } });
  beforeEach(() => {
    cluster = {};
    labelled = {};
    vi.mocked(k8sGet).mockImplementation((async ({ model, name, ns }: { model: { kind: string }; name: string; ns?: string }) => {
      const hit = cluster[`${model.kind}/${ns || ''}/${name}`];
      if (!hit) throw notFound();
      return hit;
    }) as never);
    vi.mocked(k8sListItems).mockImplementation((async ({ model }: { model: { kind: string } }) => labelled[model.kind] || []) as never);
  });
  const reviewNever = () =>
    put('ConfigMap', 'community-tools-policy', 'oct-storefront', { data: { 'policy.yaml': 'review: never\n' } });
  const installedRecord = () =>
    put('ConfigMap', 'community-tools-cache', 'oct-storefront', { data: { 'installed.json': JSON.stringify({ 'oct-x': { version: '0.9.0' } }) } });

  it('refuses an install that would take over another tool\'s object', async () => {
    put('ClusterRole', 'oct-x', undefined, { metadata: { name: 'oct-x', labels: { [EXTENSION_LABEL]: 'oct-other' } } });
    const prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([expect.stringMatching(/^ClusterRole\/oct-x already exists and belongs to another tool/)]);
  });

  it("lists admission objects beyond the tool's own CRDs as problems, as the apply engine refuses them", async () => {
    const webhook = (service: string) => `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: v1
kind: Service
metadata: { name: hook, namespace: oct-x }
spec: { selector: { app: hook } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata: { name: oct-x }
webhooks:
  - name: v.example.io
    clientConfig: { service: { name: ${service}, namespace: oct-x } }
    rules: [{ apiGroups: [""], apiVersions: [v1], operations: [CREATE], resources: [secrets] }]
    sideEffects: None
    admissionReviewVersions: [v1]
`;
    const prep = await prepareInstall(tool(webhook('hook')), tool(webhook('hook')).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([
      expect.stringMatching(
        /^ValidatingWebhookConfiguration\/oct-x: webhook v\.example\.io rules\[0\]: API group "" .*\. Admission objects may check only the tool's own CustomResourceDefinitions\.$/,
      ),
    ]);
    expect(prep.profile.level).toBe('privileged');
  });

  it("refuses admission objects on a CRD already on the cluster that isn't this tool's; accepts the tool's own (an update)", async () => {
    const yaml = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: widgets.example.io }
spec: { group: example.io, names: { kind: Widget, plural: widgets }, scope: Namespaced, versions: [{ name: v1, served: true, storage: true }] }
---
apiVersion: v1
kind: Service
metadata: { name: hook, namespace: oct-x }
spec: { selector: { app: hook } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata: { name: oct-x }
webhooks:
  - name: v.example.io
    clientConfig: { service: { name: hook, namespace: oct-x } }
    rules: [{ apiGroups: [example.io], apiVersions: [v1], operations: [CREATE], resources: [widgets] }]
    sideEffects: None
    admissionReviewVersions: [v1]
`;
    put('CustomResourceDefinition', 'widgets.example.io', undefined);
    let prep = await prepareInstall(tool(yaml), tool(yaml).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([
      "CustomResourceDefinition/widgets.example.io already exists and isn't labelled as this tool's. This tool's admission objects or conversion webhook would check resources it doesn't own, so it can't be installed here.",
    ]);
    // Labelled for another tool: the ownership conflict says so once.
    put('CustomResourceDefinition', 'widgets.example.io', undefined, { metadata: { name: 'widgets.example.io', labels: { [EXTENSION_LABEL]: 'oct-other' } } });
    prep = await prepareInstall(tool(yaml), tool(yaml).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([expect.stringMatching(/^CustomResourceDefinition\/widgets\.example\.io already exists and belongs to another tool/)]);
    put('CustomResourceDefinition', 'widgets.example.io', undefined, { metadata: { name: 'widgets.example.io', labels: { [EXTENSION_LABEL]: 'oct-x' } } });
    put('Namespace', 'oct-x', undefined, { metadata: { name: 'oct-x', labels: { [EXTENSION_LABEL]: 'oct-x' } } });
    prep = await prepareInstall(tool(yaml), tool(yaml).spec.versions![0], '4.22', 'update');
    expect(prep.problems).toEqual([]);
  });

  it('forces the review screen when it takes over unlabelled objects, whatever the policy', async () => {
    reviewNever();
    const plugin = `
apiVersion: v1
kind: Namespace
metadata: { name: team-a }
---
apiVersion: v1
kind: Service
metadata: { name: oct-x, namespace: team-a }
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: oct-x }
`;
    // Without existing objects the policy (review: never) applies as before.
    let prep = await prepareInstall(tool(plugin), tool(plugin).spec.versions![0], '4.22', 'add');
    expect(prep.decision.review).toBe(false);
    expect(prep.profile.level).toBe('plugin');

    put('Namespace', 'team-a', undefined);
    prep = await prepareInstall(tool(plugin), tool(plugin).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([]);
    expect(prep.unlabelledExisting).toEqual([{ object: 'Namespace/team-a', updated: false }]);
    expect(prep.decision.review).toBe(true);
    // An existing team namespace isn't the bundle's own.
    expect(prep.profile.level).toBe('cluster-write');
  });

  it('updates an installed tool from before the label quietly, at the same level', async () => {
    installedRecord();
    put('Namespace', 'oct-x', undefined);
    put('ServiceAccount', 'sa', 'oct-x');
    put('ClusterRole', 'oct-x', undefined, { rules: [{ apiGroups: [''], resources: ['pods'], verbs: ['get'] }] });
    put('ClusterRoleBinding', 'oct-x', undefined, {
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'oct-x' },
      subjects: [{ kind: 'ServiceAccount', name: 'sa', namespace: 'oct-x' }],
    });
    put('ConsolePlugin', 'oct-x', undefined);
    const prep = await prepareInstall(tool(BUNDLE, 'community'), tool(BUNDLE).spec.versions![0], '4.22', 'update');
    expect(prep.problems).toEqual([]);
    expect(prep.unlabelledExisting).toEqual([]);
    expect(prep.profile.level).toBe('cluster-read');
    // The RBAC diff reads the preflight's live objects.
    expect(prep.rbacChanges).toEqual([{ role: 'ClusterRole/oct-x', added: ['core/pods list'], removed: [] }]);
  });

  it("a catalog tool's existing ConsolePlugin counts as installed (hand installs without a record)", async () => {
    put('Namespace', 'oct-x', undefined);
    put('ClusterRole', 'oct-x', undefined);
    put('ConsolePlugin', 'oct-x', undefined);
    const prep = await prepareInstall(tool(BUNDLE, 'community'), tool(BUNDLE).spec.versions![0], '4.22', 'update');
    expect(prep.problems).toEqual([]);
    expect(prep.unlabelledExisting).toEqual([]);
    expect(prep.profile.findings.map((f) => f.id)).not.toContain('object-outside-own-namespace');
  });

  it("refuses an external tool whose console plugin exists and isn't its own, and adopts nothing quietly", async () => {
    put('ClusterRole', 'oct-x', undefined);
    put('ConsolePlugin', 'oct-x', undefined);
    let prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([
      "ConsolePlugin oct-x already exists on this cluster and isn't this tool's. An external tool can't take over an existing console plugin: give it its own spec.consolePlugin. If this tool installed it before the storefront labelled its objects, label it first: oc label consoleplugin oct-x communitytools.io/extension=oct-x",
    ]);
    expect(prep.unlabelledExisting).toEqual([
      { object: 'ClusterRole/oct-x', updated: true },
      { object: 'ConsolePlugin/oct-x', updated: true },
    ]);

    // With an installed.json record it is the storefront's own install from before the label: updated quietly.
    installedRecord();
    prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'update');
    expect(prep.problems).toEqual([]);
    expect(prep.unlabelledExisting).toEqual([]);

    // Labelled for another tool: refused, record or not.
    put('ConsolePlugin', 'oct-x', undefined, { metadata: { name: 'oct-x', labels: { [EXTENSION_LABEL]: 'oct-other' } } });
    prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toContain(
      "ConsolePlugin oct-x already exists on this cluster and isn't this tool's (communitytools.io/extension: oct-other). An external tool can't take over an existing console plugin: give it its own spec.consolePlugin.",
    );
  });

  it.each([
    ['a platform name', 'odf-console', {}],
    ['a manager label', 'oct-x', { labels: { 'app.kubernetes.io/managed-by': 'odf-operator' } }],
    ['an OLM label', 'oct-x', { labels: { 'operators.coreos.com/odf-operator.openshift-storage': '' } }],
    ['an owner reference', 'oct-x', { ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: 'op', uid: 'u' }] }],
  ])('never suggests labelling a plugin with %s', async (_what, name, meta) => {
    const external = { ...tool(BUNDLE), spec: { ...tool(BUNDLE).spec, consolePlugin: name } };
    put('ConsolePlugin', name, undefined, { metadata: { name, ...meta } });
    const prep = await prepareInstall(external, external.spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([
      `ConsolePlugin ${name} already exists on this cluster and isn't this tool's. An external tool can't take over an existing console plugin: give it its own spec.consolePlugin.`,
    ]);
  });

  it('refuses it even when the bundle does not ship the console plugin (Add enables it, Remove disables it)', async () => {
    const noPlugin = 'apiVersion: v1\nkind: Namespace\nmetadata: { name: oct-x }\n';
    put('ConsolePlugin', 'oct-x', undefined);
    const prep = await prepareInstall(tool(noPlugin), tool(noPlugin).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([expect.stringMatching(/^ConsolePlugin oct-x already exists/)]);
  });

  it('an external tool updates its own labelled console plugin quietly', async () => {
    put('ClusterRole', 'oct-x', undefined);
    put('ConsolePlugin', 'oct-x', undefined, { metadata: { name: 'oct-x', labels: { [EXTENSION_LABEL]: 'oct-x' } } });
    const prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'update');
    expect(prep.problems).toEqual([]);
    expect(prep.unlabelledExisting).toEqual([]);
  });

  it('lists labelled objects the update leaves in place, and only on updates', async () => {
    installedRecord();
    labelled = {
      ClusterRole: [obj('ClusterRole', 'oct-x', undefined, 'oct-x'), obj('ClusterRole', 'oct-x-broad', undefined, 'oct-x')],
      ClusterRoleBinding: [obj('ClusterRoleBinding', 'oct-x-broad', undefined, 'oct-x')],
      Deployment: [obj('Deployment', 'old-backend', 'oct-x', 'oct-x')],
      // A dropped webhook keeps intercepting the tool's resources: the admin must hear of it.
      ValidatingWebhookConfiguration: [obj('ValidatingWebhookConfiguration', 'oct-x-old', undefined, 'oct-x')],
    };
    let prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'update');
    expect(prep.leftInPlace).toEqual([
      'ClusterRole/oct-x-broad',
      'ClusterRoleBinding/oct-x-broad',
      'Deployment/old-backend in oct-x',
      'ValidatingWebhookConfiguration/oct-x-old',
    ]);
    expect(vi.mocked(k8sListItems).mock.calls.map((c) => c[0].model.kind)).toEqual(
      expect.arrayContaining(['MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration', 'ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding']),
    );
    const selector = vi.mocked(k8sListItems).mock.calls[0][0].queryParams.labelSelector;
    expect(selector).toEqual({ matchLabels: { [EXTENSION_LABEL]: 'oct-x' } });

    vi.mocked(k8sListItems).mockClear();
    prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'add');
    expect(prep.leftInPlace).toEqual([]);
    expect(vi.mocked(k8sListItems)).not.toHaveBeenCalled();
  });

  it('says so when the objects left in place cannot be listed', async () => {
    vi.mocked(k8sListItems).mockRejectedValue(new Error('forbidden'));
    const prep = await prepareInstall(tool(BUNDLE), tool(BUNDLE).spec.versions![0], '4.22', 'update');
    expect(prep.leftInPlace).toEqual([]);
    expect(prep.leftInPlaceError).toBe('forbidden');
  });
});
