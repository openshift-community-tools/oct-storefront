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

  it('leaves CustomResourceDefinitions to the CRD rule (crdOwnershipProblems), installed or not', () => {
    for (const installed of [false, true]) {
      const r = ownershipReport(
        [lo('CustomResourceDefinition', 'widgets.example.io', undefined, ''), lo('CustomResourceDefinition', 'gadgets.example.io', undefined, 'oct-other')],
        'oct-x',
        installed,
      );
      expect(r).toEqual({ conflicts: [], unlabelled: [], foreignNamespaces: [] });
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
      "CustomResourceDefinition/widgets.example.io already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. This tool's admission objects or conversion webhook would also check resources it doesn't own. Nothing on the cluster shows it is this tool's. If you installed this CRD yourself for this very tool (for example by hand, before adding the tool here), check that it really belongs to the tool, then label it (oc label crd widgets.example.io communitytools.io/extension=oct-x) and try again; otherwise the tool needs CRDs in an API group of its own.",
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

  /** A tool `ns` with a CRD of its own, labelled part-of the tool as catalog bundles do. */
  const crdYaml = (name = 'widgets.example.io', group = 'example.io', ns = 'oct-x') => `
apiVersion: v1
kind: Namespace
metadata: { name: ${ns} }
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: ${name}, labels: { app.kubernetes.io/part-of: ${ns} } }
spec: { group: ${group}, names: { kind: Widget, plural: ${name.split('.')[0]} }, scope: Namespaced, versions: [{ name: v1, served: true, storage: true }] }
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: ${ns} }
`;
  const REDEFINE =
    "already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it.";

  it('refuses a CRD in a reserved group, whatever the cluster has, and rates it privileged', async () => {
    const yaml = crdYaml('routes.route.openshift.io', 'route.openshift.io');
    const prep = await prepareInstall(tool(yaml), tool(yaml).spec.versions![0], '4.22', 'add');
    expect(prep.problems).toEqual([
      'CustomResourceDefinition/routes.route.openshift.io: API group "route.openshift.io" is reserved for Kubernetes, OpenShift, a platform operator or the storefront, and a tool never ships a CustomResourceDefinition in it: that would redefine an API someone else owns (give your CRDs a group of your own, such as <tool>.<your domain>).',
    ]);
    expect(prep.profile.findings).toContainEqual(expect.objectContaining({ id: 'crd-reserved-group', severity: 'high', object: 'CustomResourceDefinition/routes.route.openshift.io' }));
    expect(prep.profile.level).toBe('privileged');
  });

  it.each(['community', 'external'] as const)(
    "refuses an existing CRD that isn't labelled for the tool, installed or not (%s tool)",
    async (source) => {
      put('CustomResourceDefinition', 'widgets.example.io', undefined);
      const yaml = crdYaml();
      let prep = await prepareInstall(tool(yaml, source), tool(yaml).spec.versions![0], '4.22', 'add');
      expect(prep.problems).toEqual([expect.stringContaining(`CustomResourceDefinition/widgets.example.io ${REDEFINE}`)]);
      // No longer listed as "taken over": it isn't.
      expect(prep.unlabelledExisting).toEqual([]);
      expect(prep.adoptCrds).toEqual([]);
      // Installed by hand (a record, the plugin, its namespace, a CRD part-of the tool): its other
      // unlabelled objects are adopted quietly, the CRD isn't; the admin is told how to label it.
      installedRecord();
      put('Namespace', 'oct-x', undefined);
      put('ConsolePlugin', 'oct-x', undefined);
      put('CustomResourceDefinition', 'widgets.example.io', undefined, { metadata: { name: 'widgets.example.io', labels: { 'app.kubernetes.io/part-of': 'oct-x' } } });
      prep = await prepareInstall(tool(yaml, source), tool(yaml).spec.versions![0], '4.22', 'update');
      expect(prep.problems).toEqual([expect.stringContaining(`CustomResourceDefinition/widgets.example.io ${REDEFINE}`)]);
      expect(prep.problems[0]).toContain('oc label crd widgets.example.io communitytools.io/extension=oct-x');
      expect(prep.unlabelledExisting).toEqual([]);
      expect(prep.adoptCrds).toEqual([]);
    },
  );

  it("updates the tool's own labelled CRD without a word", async () => {
    installedRecord();
    put('Namespace', 'oct-x', undefined, { metadata: { name: 'oct-x', labels: { [EXTENSION_LABEL]: 'oct-x' } } });
    put('CustomResourceDefinition', 'widgets.example.io', undefined, { metadata: { name: 'widgets.example.io', labels: { [EXTENSION_LABEL]: 'oct-x' } } });
    const yaml = crdYaml();
    const prep = await prepareInstall(tool(yaml, 'community'), tool(yaml).spec.versions![0], '4.22', 'update');
    expect(prep.problems).toEqual([]);
    expect(prep.unlabelledExisting).toEqual([]);
    expect(prep.adoptCrds).toEqual([]);
  });

  describe('CRDs created before the storefront labelled its objects', () => {
    const SOS = 'oct-shift-on-shift-virt';
    const yaml = crdYaml('nestedclusters.octools.io', 'octools.io', SOS);
    const sos = (source: 'community' | 'external' = 'community'): CommunityTool => {
      const t = tool(yaml, source);
      return { ...t, metadata: { name: SOS }, spec: { ...t.spec, consolePlugin: SOS } };
    };
    beforeEach(() => {
      reviewNever();
      put('Namespace', SOS, undefined);
      put('CustomResourceDefinition', 'nestedclusters.octools.io', undefined, {
        metadata: { name: 'nestedclusters.octools.io', labels: { 'app.kubernetes.io/part-of': SOS } },
      });
    });

    it('are adopted by the installed catalog tool, on the review screen whatever the policy', async () => {
      // A storefront before 1.6.0 installed it: its ConsolePlugin is there, unlabelled.
      put('ConsolePlugin', SOS, undefined);
      const prep = await prepareInstall(sos(), sos().spec.versions![0], '4.22', 'update');
      expect(prep.problems).toEqual([]);
      expect(prep.unlabelledExisting).toEqual([
        {
          object: 'CustomResourceDefinition/nestedclusters.octools.io',
          updated: true,
          note: "it carries app.kubernetes.io/part-of: oct-shift-on-shift-virt and no ownership label, as storefronts before 1.6.0 left the CRDs they created; it is labelled as the tool's from now on",
        },
      ]);
      expect(prep.adoptCrds).toEqual(['nestedclusters.octools.io']);
      expect(prep.decision.review).toBe(true);
    });

    it('are refused, with the label command, when the tool is not installed', async () => {
      const prep = await prepareInstall(sos(), sos().spec.versions![0], '4.22', 'add');
      expect(prep.problems).toEqual([
        expect.stringContaining(`(oc label crd nestedclusters.octools.io communitytools.io/extension=${SOS}) and try again.`),
      ]);
      expect(prep.adoptCrds).toEqual([]);
    });

    it('are never adopted by an external tool of the same name', async () => {
      put('ConfigMap', 'community-tools-cache', 'oct-storefront', { data: { 'installed.json': JSON.stringify({ [SOS]: { version: '0.1.0' } }) } });
      const prep = await prepareInstall(sos('external'), sos().spec.versions![0], '4.22', 'update');
      expect(prep.problems).toEqual([expect.stringContaining(`CustomResourceDefinition/nestedclusters.octools.io ${REDEFINE}`)]);
      expect(prep.adoptCrds).toEqual([]);
    });
  });

  describe('external tools (owner requirement: only the two intended refusals)', () => {
    const CHRONOS = 'schedules.chronos.ocp.run';
    /** An external tool named `name`, with `yaml` as its manifest (none: a plugin image only). */
    const external = (name: string, yaml?: string): CommunityTool => ({
      apiVersion: 'communitytools.io/v1alpha1',
      kind: 'CommunityTool',
      metadata: { name },
      spec: {
        displayName: name,
        description: '',
        category: 'management',
        source: 'external',
        consolePlugin: 'oct-chronos',
        validatedOn: ['4.22'],
        versions: [{ version: '1.0.0', openshift: ['4.22'], image: 'quay.io/example/oct-chronos:1.0.0-ocp4.22', ...(yaml ? { deployYAML: yaml } : {}) }],
      },
    });
    const chronosYaml = crdYaml(CHRONOS, 'chronos.ocp.run', 'oct-chronos');
    const crdReads = () => vi.mocked(k8sGet).mock.calls.filter(([o]) => (o as { model: { kind: string } }).model.kind === 'CustomResourceDefinition');
    beforeEach(() => {
      vi.mocked(k8sGet).mockClear();
    });

    it('a plugin-only external tool (generated manifests) reads no CRDs, and adds and updates as before', async () => {
      const t = { ...external('oct-hello-external'), spec: { ...external('oct-hello-external').spec, consolePlugin: 'oct-hello-external' } };
      let prep = await prepareInstall(t, t.spec.versions![0], '4.22', 'add');
      expect(prep.yaml).toContain('kind: ConsolePlugin');
      expect(prep.yaml).not.toContain('CustomResourceDefinition');
      expect(prep.problems).toEqual([]);
      expect(prep.unlabelledExisting).toEqual([]);
      expect(prep.adoptCrds).toEqual([]);
      // Its earlier install: the plugin labelled for it, so it counts as installed.
      put('ConsolePlugin', 'oct-hello-external', undefined, { metadata: { name: 'oct-hello-external', labels: { [EXTENSION_LABEL]: 'oct-hello-external' } } });
      put('Namespace', 'oct-hello-external', undefined, { metadata: { name: 'oct-hello-external', labels: { [EXTENSION_LABEL]: 'oct-hello-external' } } });
      prep = await prepareInstall(t, t.spec.versions![0], '4.22', 'update');
      expect(prep.problems).toEqual([]);
      expect(prep.unlabelledExisting).toEqual([]);
      expect(prep.adoptCrds).toEqual([]);
      expect(crdReads()).toEqual([]);
    });

    it('an external tool with new CRDs of its own (chronos.ocp.run) can be installed', async () => {
      const t = external('chronos', chronosYaml);
      const prep = await prepareInstall(t, t.spec.versions![0], '4.22', 'add');
      expect(prep.problems).toEqual([]);
      expect(prep.adoptCrds).toEqual([]);
      expect(crdReads()).toHaveLength(1);
    });

    it('it updates when its CRDs carry the label the storefront writes for its name, normalised ones included', async () => {
      for (const [name, value] of [['chronos', 'chronos'], ['My Chronos!', 'My-Chronos']]) {
        const t = external(name, chronosYaml);
        put('ConsolePlugin', 'oct-chronos', undefined, { metadata: { name: 'oct-chronos', labels: { [EXTENSION_LABEL]: value } } });
        put('CustomResourceDefinition', CHRONOS, undefined, { metadata: { name: CHRONOS, labels: { [EXTENSION_LABEL]: value } } });
        const prep = await prepareInstall(t, t.spec.versions![0], '4.22', 'update');
        expect(prep.problems, name).toEqual([]);
        expect(prep.unlabelledExisting, name).toEqual([]);
      }
    });

    it('a hand-installed, unlabelled CRD of an external tool is refused, with the label path for the admin', async () => {
      const t = external('My Chronos!', chronosYaml);
      put('CustomResourceDefinition', CHRONOS, undefined);
      const prep = await prepareInstall(t, t.spec.versions![0], '4.22', 'add');
      expect(prep.problems).toEqual([
        `CustomResourceDefinition/${CHRONOS} already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. Nothing on the cluster shows it is this tool's. If you installed this CRD yourself for this very tool (for example by hand, before adding the tool here), check that it really belongs to the tool, then label it (oc label crd ${CHRONOS} communitytools.io/extension=My-Chronos) and try again; otherwise the tool needs CRDs in an API group of its own.`,
      ]);
      expect(prep.adoptCrds).toEqual([]);
    });

    it('an external tool never gets the pre-label exception, installed and part-of or not', async () => {
      const t = external('chronos', chronosYaml);
      put('ConsolePlugin', 'oct-chronos', undefined, { metadata: { name: 'oct-chronos', labels: { [EXTENSION_LABEL]: 'chronos' } } });
      put('CustomResourceDefinition', CHRONOS, undefined, { metadata: { name: CHRONOS, labels: { 'app.kubernetes.io/part-of': 'chronos' } } });
      const prep = await prepareInstall(t, t.spec.versions![0], '4.22', 'update');
      expect(prep.problems).toEqual([expect.stringContaining(`CustomResourceDefinition/${CHRONOS} ${REDEFINE}`)]);
      expect(prep.unlabelledExisting).toEqual([]);
      expect(prep.adoptCrds).toEqual([]);
    });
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
