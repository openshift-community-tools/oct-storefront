import { dump } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const created: string[] = [];
const labels: Record<string, Record<string, string> | undefined> = {};
vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(async ({ data }: { data: { kind: string; metadata: { name: string; labels?: Record<string, string> } } }) => {
    created.push(`${data.kind}/${data.metadata.name}`);
    labels[`${data.kind}/${data.metadata.name}`] = data.metadata.labels;
    return { ...data, metadata: { ...data.metadata, uid: `uid-${data.kind}-${data.metadata.name}` } };
  }),
  k8sDelete: vi.fn(async () => ({})),
  k8sGet: vi.fn(),
  k8sPatch: vi.fn(),
  k8sUpdate: vi.fn(),
}));

import { k8sCreate, k8sDelete, k8sGet, k8sPatch, k8sUpdate } from '@openshift-console/dynamic-plugin-sdk';
import { APPLIED_RESOURCES_ANNOTATION, applyYaml, EXTENSION_LABEL, extensionLabelValue, generatePluginManifests, missingNamespaces, splitYamlDocs, unsupportedKinds } from '../apply-yaml';

const GOOD = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: cm, namespace: oct-x }
`;
const WITH_UNKNOWN = `${GOOD}
---
apiVersion: networking.example.io/v1
kind: SomethingNew
metadata: { name: thing, namespace: oct-x }
`;

describe('applyYaml kind preflight', () => {
  beforeEach(() => {
    created.length = 0;
  });

  it('lists kinds the storefront cannot apply', () => {
    expect(unsupportedKinds(splitYamlDocs(WITH_UNKNOWN))).toEqual(['SomethingNew (thing)']);
    expect(unsupportedKinds(splitYamlDocs(GOOD))).toEqual([]);
  });

  it('applies nothing when any document has an unsupported kind', async () => {
    await expect(applyYaml(WITH_UNKNOWN)).rejects.toThrow(/Unsupported kind SomethingNew \(thing\)\. Nothing was applied/);
    expect(created).toEqual([]);
  });

  it('still applies supported bundles in kind order', async () => {
    const log = await applyYaml(GOOD);
    expect(created).toEqual(['Namespace/oct-x', 'ConfigMap/cm']);
    expect(log).toEqual(['created Namespace/oct-x', 'created ConfigMap/cm']);
  });
});

describe('applyYaml extension label and NetworkPolicy', () => {
  beforeEach(() => {
    created.length = 0;
  });

  const WITH_NP = `${GOOD}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: console-only, namespace: oct-x, labels: { keep: me } }
spec: { podSelector: {} }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec: { template: { spec: { containers: [{ name: p, image: quay.io/x/y:1.0.0 }] } } }
`;

  it('applies NetworkPolicy before Deployments', async () => {
    await applyYaml(WITH_NP);
    expect(created).toEqual(['Namespace/oct-x', 'ConfigMap/cm', 'NetworkPolicy/console-only', 'Deployment/oct-x']);
  });

  it('labels created objects with the extension id, including a Namespace it creates', async () => {
    await applyYaml(WITH_NP, { extensionId: 'oct-x' });
    expect(labels['ConfigMap/cm']?.[EXTENSION_LABEL]).toBe('oct-x');
    expect(labels['NetworkPolicy/console-only']).toEqual({ keep: 'me', [EXTENSION_LABEL]: 'oct-x' });
    expect(labels['Namespace/oct-x']?.[EXTENSION_LABEL]).toBe('oct-x');
  });

  it('adds no label without an extension id', async () => {
    await applyYaml(GOOD);
    expect(labels['ConfigMap/cm']).toBeUndefined();
  });
});

describe('applyYaml ownership of existing objects', () => {
  const BUNDLE = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: shared-name }
rules: [{ apiGroups: [''], resources: [pods], verbs: [get] }]
`;
  let real: unknown;
  beforeEach(() => {
    real = vi.mocked(k8sCreate).getMockImplementation();
    // Everything already exists.
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      throw Object.assign(new Error(`${opts.data.kind} "${opts.data.metadata.name}" already exists`), { json: { code: 409 } });
    }) as never);
    vi.mocked(k8sUpdate).mockClear();
    vi.mocked(k8sPatch).mockClear();
  });
  afterEach(() => {
    vi.mocked(k8sCreate).mockImplementation(real as never);
  });
  const liveOwnedBy = (owner?: string) =>
    vi.mocked(k8sGet).mockImplementation((async ({ name }: { name: string }) => ({
      kind: 'ClusterRole',
      metadata: { name, labels: owner ? { [EXTENSION_LABEL]: owner } : {} },
      rules: [],
    })) as never);
  const touchedKinds = () =>
    [...vi.mocked(k8sUpdate).mock.calls, ...vi.mocked(k8sPatch).mock.calls].map((c) => {
      const opts = c[0] as { data?: { kind?: string }; resource?: { kind?: string } };
      return opts.resource?.kind || opts.data?.kind;
    });

  it('never relabels or changes a Namespace that already exists', async () => {
    liveOwnedBy(undefined);
    const log = await applyYaml(BUNDLE, { extensionId: 'oct-x' });
    expect(log).toContain('exists Namespace/oct-x');
    expect(touchedKinds()).not.toContain('Namespace');
  });

  it('adopts an unlabelled existing object: converges it and adds the label', async () => {
    liveOwnedBy(undefined);
    await applyYaml(BUNDLE, { extensionId: 'oct-x' });
    const update = vi.mocked(k8sUpdate).mock.calls[0][0] as { data: { kind: string; metadata: { labels: Record<string, string> } } };
    expect(update.data.kind).toBe('ClusterRole');
    expect(update.data.metadata.labels[EXTENSION_LABEL]).toBe('oct-x');
  });

  it('refuses to converge an object labelled for another tool, at apply time', async () => {
    liveOwnedBy('oct-other');
    await expect(applyYaml(BUNDLE, { extensionId: 'oct-x' })).rejects.toThrow(
      /Updating the existing ClusterRole\/shared-name failed: it belongs to another tool \(communitytools\.io\/extension: oct-other\) and was not changed\./,
    );
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
  });

  it('converges an object already labelled for this tool as before', async () => {
    liveOwnedBy('oct-x');
    const log = await applyYaml(BUNDLE, { extensionId: 'oct-x' });
    expect(log).toContain('updated ClusterRole/shared-name');
  });
});

describe('namespace preflight', () => {
  const ELSEWHERE = `${GOOD}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: bench, namespace: openshift-storage }
rules: []
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: cluster-wide }
rules: []
`;

  it('lists namespaces the bundle needs but neither creates nor finds', async () => {
    const exists = async (ns: string) => ns !== 'openshift-storage';
    expect(await missingNamespaces(splitYamlDocs(ELSEWHERE), exists)).toEqual(['openshift-storage']);
    expect(await missingNamespaces(splitYamlDocs(GOOD), async () => false)).toEqual([]); // oct-x is created by the bundle
  });

  it('applies nothing when a needed namespace is missing', async () => {
    created.length = 0;
    vi.mocked(k8sGet).mockImplementation((async ({ name }: { name: string }) => {
      if (name === 'openshift-storage') throw Object.assign(new Error('not found'), { json: { code: 404 } });
      return {};
    }) as never);
    await expect(applyYaml(ELSEWHERE)).rejects.toThrow(/Namespace openshift-storage does not exist.*Nothing was applied/);
    expect(created).toEqual([]);
    vi.mocked(k8sGet).mockReset();
  });

  it('does not block on errors other than not found (e.g. forbidden)', async () => {
    const exists = async () => true;
    expect(await missingNamespaces(splitYamlDocs(ELSEWHERE), exists)).toEqual([]);
  });
});

describe('applyYaml rollback', () => {
  const BUNDLE = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: v1
kind: Service
metadata: { name: svc, namespace: oct-x }
---
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: denied, namespace: oct-x }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: never, namespace: oct-x }
`;
  const deny = (kind: string) => {
    const real = vi.mocked(k8sCreate).getMockImplementation();
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      if (opts.data.kind === kind) {
        throw Object.assign(new Error(`${kind.toLowerCase()}s "denied" is forbidden: ValidatingAdmissionPolicy denied request`), {
          json: { code: 403 },
        });
      }
      return real!(opts as never);
    }) as never);
    return () => vi.mocked(k8sCreate).mockImplementation(real as never);
  };

  beforeEach(() => {
    created.length = 0;
    vi.mocked(k8sDelete).mockClear();
    vi.mocked(k8sGet).mockImplementation((async () => ({ metadata: { name: 'oct-x' } })) as never);
  });

  it('removes what this attempt created, newest first, and says so', async () => {
    const restore = deny('Route');
    try {
      await expect(applyYaml(BUNDLE)).rejects.toThrow(
        /Creating Route\/denied failed: .*forbidden.* The 2 object\(s\) this install had created were removed again\./,
      );
    } finally {
      restore();
    }
    expect(created).toEqual(['Namespace/oct-x', 'Service/svc']);
    const deleted = vi.mocked(k8sDelete).mock.calls.map((c) => `${(c[0] as { resource: { kind: string; metadata: { name: string } } }).resource.kind}/${(c[0] as { resource: { metadata: { name: string } } }).resource.metadata.name}`);
    expect(deleted).toEqual(['Service/svc', 'Namespace/oct-x']);
  });

  it('never deletes objects that already existed', async () => {
    const real = vi.mocked(k8sCreate).getMockImplementation();
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      if (opts.data.kind === 'Namespace') throw Object.assign(new Error('namespaces "oct-x" already exists'), { json: { code: 409 } });
      if (opts.data.kind === 'Route') throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      return real!(opts as never);
    }) as never);
    try {
      await expect(applyYaml(BUNDLE)).rejects.toThrow(/The 1 object\(s\) this install had created were removed again/);
    } finally {
      vi.mocked(k8sCreate).mockImplementation(real as never);
    }
    const deleted = vi.mocked(k8sDelete).mock.calls.map((c) => (c[0] as { resource: { kind: string } }).resource.kind);
    expect(deleted).toEqual(['Service']);
  });

  it('tells the user to wait for a removed namespace before retrying', async () => {
    const restore = deny('Route');
    try {
      await expect(applyYaml(BUNDLE)).rejects.toThrow(/Namespace oct-x takes a moment to finish deleting/);
    } finally {
      restore();
    }
  });

  it('rolls back when updating an object that already exists fails', async () => {
    const bundle = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: v1
kind: Service
metadata: { name: svc, namespace: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-x }
rules: [{ apiGroups: [''], resources: [pods], verbs: [get] }]
`;
    const real = vi.mocked(k8sCreate).getMockImplementation();
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      if (opts.data.kind === 'ClusterRole') throw Object.assign(new Error('clusterroles "oct-x" already exists'), { json: { code: 409 } });
      return real!(opts as never);
    }) as never);
    vi.mocked(k8sUpdate).mockImplementationOnce((async () => {
      throw Object.assign(new Error('update denied by admission'), { json: { code: 403 } });
    }) as never);
    try {
      await expect(applyYaml(bundle)).rejects.toThrow(/Updating the existing ClusterRole\/oct-x failed: update denied by admission The 1 object\(s\)/);
    } finally {
      vi.mocked(k8sCreate).mockImplementation(real as never);
    }
    // Kinds are applied in dependency order (ClusterRole before Service): only the Namespace existed yet.
    expect(vi.mocked(k8sDelete).mock.calls).toHaveLength(1);
  });

  it('reports objects it could not remove', async () => {
    const restore = deny('Route');
    vi.mocked(k8sDelete).mockImplementationOnce((async () => {
      throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
    }) as never);
    try {
      await expect(applyYaml(BUNDLE)).rejects.toThrow(/Could not remove Service\/svc; delete them by hand before retrying\./);
    } finally {
      restore();
    }
  });
});

describe('applyYaml rollback safety (review finding: generateName)', () => {
  beforeEach(() => {
    created.length = 0;
    vi.mocked(k8sDelete).mockClear();
    vi.mocked(k8sGet).mockImplementation((async () => ({ metadata: { name: 'oct-x' } })) as never);
  });

  it('refuses bundles with generateName or no name before creating anything', async () => {
    const bundle = `
apiVersion: v1
kind: ConfigMap
metadata: { generateName: x-, namespace: openshift-config }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: broken, namespace: oct-x }
`;
    await expect(applyYaml(bundle)).rejects.toThrow(/ConfigMap \(generateName x-\) has no metadata.name .*Nothing was applied/);
    expect(created).toEqual([]);
    expect(vi.mocked(k8sDelete)).not.toHaveBeenCalled();
  });

  it('deletes the created object by name with a uid precondition', async () => {
    const real = vi.mocked(k8sCreate).getMockImplementation();
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      if (opts.data.kind === 'Route') throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      return real!(opts as never);
    }) as never);
    try {
      await expect(
        applyYaml(`apiVersion: v1
kind: ConfigMap
metadata: { name: cm, namespace: oct-x }
---
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: r, namespace: oct-x }
`),
      ).rejects.toThrow(/removed again/);
    } finally {
      vi.mocked(k8sCreate).mockImplementation(real as never);
    }
    const call = vi.mocked(k8sDelete).mock.calls[0][0] as unknown as {
      resource: { metadata: { name: string; uid: string } };
      json: { preconditions: { uid: string } };
    };
    expect(call.resource.metadata.name).toBe('cm');
    expect(call.json.preconditions.uid).toBe('uid-ConfigMap-cm');
  });
});

describe('generatePluginManifests hardening', () => {
  it('adds a console-only NetworkPolicy and no ServiceAccount token', async () => {
    const { generatePluginManifests } = await import('../apply-yaml');
    const docs = splitYamlDocs(generatePluginManifests({ consolePlugin: 'oct-x', image: 'quay.io/org/oct-x:1.0.0-ocp4.22', displayName: 'X' }));
    expect(docs.map((d) => d.kind)).toEqual(['Namespace', 'Deployment', 'Service', 'NetworkPolicy', 'ConsolePlugin']);
    const dep = docs[1] as unknown as { spec: { template: { spec: { automountServiceAccountToken: boolean } } } };
    expect(dep.spec.template.spec.automountServiceAccountToken).toBe(false);
    const np = docs[3] as unknown as { spec: { ingress: { ports: { port: number }[] }[] } };
    expect(np.spec.ingress[0].ports[0].port).toBe(9443);
  });

  it('is Ready only once the plugin serves the file the console loads (readiness probe, no liveness probe)', () => {
    type Probe = { httpGet: { path: string; port: number; scheme: string }; initialDelaySeconds?: number; periodSeconds?: number };
    const docs = splitYamlDocs(generatePluginManifests({ consolePlugin: 'oct-x', image: 'quay.io/org/oct-x:1.0.0-ocp4.22', displayName: 'X' }));
    const dep = docs.find((d) => d.kind === 'Deployment') as unknown as {
      spec: { template: { spec: { containers: { name: string; ports: { containerPort: number }[]; readinessProbe?: Probe; livenessProbe?: Probe }[] } } };
    };
    const [plugin] = dep.spec.template.spec.containers;
    expect(plugin.name).toBe('plugin');
    expect(plugin.readinessProbe).toEqual({
      httpGet: { path: '/plugin-manifest.json', port: 9443, scheme: 'HTTPS' },
      initialDelaySeconds: 3,
      periodSeconds: 10,
      timeoutSeconds: 3,
    });
    expect(plugin.livenessProbe).toBeUndefined();
    // The probe asks for exactly what the console loads: <basePath>plugin-manifest.json from the
    // ConsolePlugin's Service port, which is the container's port.
    const cp = docs.find((d) => d.kind === 'ConsolePlugin') as unknown as { spec: { backend: { service: { port: number; basePath: string } } } };
    expect(`${cp.spec.backend.service.basePath}plugin-manifest.json`).toBe(plugin.readinessProbe?.httpGet.path);
    expect(cp.spec.backend.service.port).toBe(plugin.readinessProbe?.httpGet.port);
    expect(plugin.ports[0].containerPort).toBe(plugin.readinessProbe?.httpGet.port);
  });
});

describe('extensionLabelValue', () => {
  it('keeps valid ids and makes external names valid label values', () => {
    expect(extensionLabelValue('oct-baremetal')).toBe('oct-baremetal');
    expect(extensionLabelValue('My Tool!')).toBe('My-Tool');
    expect(extensionLabelValue('x'.repeat(80))).toHaveLength(63);
    expect(extensionLabelValue('  !!  ')).toBe('');
  });
});

describe('Console is not an installable kind (F-16)', () => {
  it('rejects a bundle with the cluster Console config before applying anything', async () => {
    created.length = 0;
    const bundle = `${GOOD}
---
apiVersion: operator.openshift.io/v1
kind: Console
metadata: { name: cluster }
spec: { plugins: [oct-x] }
`;
    expect(unsupportedKinds(splitYamlDocs(bundle))).toEqual(['Console (cluster)']);
    await expect(applyYaml(bundle)).rejects.toThrow(/Unsupported kind Console \(cluster\)\. Nothing was applied/);
    expect(created).toEqual([]);
  });
});

/** A tool with a CRD and a webhook that checks it, through a Service of the bundle (storefront 1.9.0). */
const admissionBundle = (opts: { inject?: boolean; group?: string; resource?: string; webhooks?: string } = {}) => `
apiVersion: v1
kind: Namespace
metadata: { name: oct-w }
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: widgets.example.io }
spec: { group: example.io, names: { kind: Widget, plural: widgets }, scope: Namespaced, versions: [{ name: v1, served: true, storage: true }] }
---
apiVersion: v1
kind: Service
metadata: { name: webhook, namespace: oct-w }
spec: { ports: [{ port: 443, targetPort: 9443 }], selector: { app: oct-w } }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-w, namespace: oct-w }
spec: { template: { spec: { containers: [{ name: plugin, image: quay.io/x/oct-w:1.0.0-ocp4.22 }] } } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata:
  name: oct-w
${opts.inject === false ? '' : '  annotations: { service.beta.openshift.io/inject-cabundle: "true" }\n'}webhooks:
${
  opts.webhooks ??
  `  - name: a.example.io
    clientConfig: { service: { name: webhook, namespace: oct-w, path: /a } }
    rules: [{ apiGroups: ["${opts.group ?? 'example.io'}"], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [${opts.resource ?? 'widgets'}] }]
    sideEffects: None
    admissionReviewVersions: [v1]`
}
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: oct-w }
spec: { displayName: W }
`;

describe('admission objects (storefront 1.9.0)', () => {
  const notFound = () => Object.assign(new Error('not found'), { json: { code: 404 } });
  beforeEach(() => {
    created.length = 0;
    vi.mocked(k8sGet).mockReset();
    vi.mocked(k8sGet).mockImplementation((async () => {
      throw notFound();
    }) as never);
  });
  afterEach(() => vi.mocked(k8sGet).mockReset());

  it('applies them after the Deployments and Services their webhooks call, before the ConsolePlugin', async () => {
    await applyYaml(admissionBundle());
    expect(created).toEqual([
      'CustomResourceDefinition/widgets.example.io',
      'Namespace/oct-w',
      'Service/webhook',
      'Deployment/oct-w',
      'ValidatingWebhookConfiguration/oct-w',
      'ConsolePlugin/oct-w',
    ]);
  });

  it("refuses, before any write, a webhook on a CRD that is already on the cluster and isn't this tool's", async () => {
    const crd = (labels: Record<string, string>) => ({ kind: 'CustomResourceDefinition', metadata: { name: 'widgets.example.io', labels } });
    vi.mocked(k8sGet).mockImplementation((async ({ model }: { model: { kind: string } }) => {
      if (model.kind === 'CustomResourceDefinition') return crd({});
      throw notFound();
    }) as never);
    await expect(applyYaml(admissionBundle(), { extensionId: 'oct-w' })).rejects.toThrow(
      /^CustomResourceDefinition\/widgets\.example\.io already exists and isn't labelled as this tool's\. A tool never redefines .* This tool's admission objects or conversion webhook would also check resources it doesn't own\. .* Nothing was applied\.$/,
    );
    expect(created).toEqual([]);
    vi.mocked(k8sGet).mockImplementation((async ({ model }: { model: { kind: string } }) => {
      if (model.kind === 'CustomResourceDefinition') return crd({ [EXTENSION_LABEL]: 'oct-other' });
      throw notFound();
    }) as never);
    await expect(applyYaml(admissionBundle(), { extensionId: 'oct-w' })).rejects.toThrow('(communitytools.io/extension: oct-other)');
    expect(created).toEqual([]);
    // One that can't be read can't be shown to be the tool's.
    vi.mocked(k8sGet).mockImplementation((async ({ model }: { model: { kind: string } }) => {
      if (model.kind === 'CustomResourceDefinition') throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      throw notFound();
    }) as never);
    await expect(applyYaml(admissionBundle(), { extensionId: 'oct-w' })).rejects.toThrow(
      "Couldn't read CustomResourceDefinition/widgets.example.io to check that it isn't another tool's or an operator's: forbidden. Nothing was applied.",
    );
    expect(created).toEqual([]);
  });

  it('applies when the CRD the webhook checks is already this tool\'s (an update)', async () => {
    vi.mocked(k8sGet).mockImplementation((async ({ model }: { model: { kind: string } }) => {
      if (model.kind === 'CustomResourceDefinition') return { kind: 'CustomResourceDefinition', metadata: { name: 'widgets.example.io', labels: { [EXTENSION_LABEL]: 'oct-w' } } };
      throw notFound();
    }) as never);
    await applyYaml(admissionBundle(), { extensionId: 'oct-w' });
    expect(created).toContain('ValidatingWebhookConfiguration/oct-w');
  });

  it("refuses a webhook beyond the bundle's own CRDs (pods) before applying anything, saying what to change", async () => {
    await expect(applyYaml(admissionBundle({ group: '', resource: 'pods' }))).rejects.toThrow(
      /may check only its own CustomResourceDefinitions: ValidatingWebhookConfiguration\/oct-w: webhook a\.example\.io rules\[0\]: API group "" \(the core group: pods, Secrets, ConfigMaps\.\.\.\) is not the group of a CustomResourceDefinition in this bundle.*Nothing was applied\./,
    );
    expect(created).toEqual([]);
  });
});

/** A tool `tool` with a CRD of its own (from 1.9.1: no reserved group; an existing one must be the tool's). */
const crdBundle = (name = 'widgets.example.io', group = 'example.io', tool = 'oct-x') => `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: ${name}, labels: { app.kubernetes.io/part-of: ${tool} } }
spec:
  group: ${group}
  names: { kind: Widget, plural: ${name.split('.')[0]} }
  scope: Namespaced
  versions: [{ name: v2, served: true, storage: true, schema: { openAPIV3Schema: { type: object } } }]
---
apiVersion: v1
kind: Namespace
metadata: { name: ${tool} }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: cm, namespace: ${tool} }
`;

describe('CustomResourceDefinitions: reserved groups and existing ones (from 1.9.1)', () => {
  let live: Record<string, any>;
  let updates: Record<string, any>;
  let reads: string[];
  const realCreate = vi.mocked(k8sCreate).getMockImplementation();
  const clone = (o: unknown) => JSON.parse(JSON.stringify(o));
  const notFound = () => Object.assign(new Error('not found'), { json: { code: 404 } });
  const SOS = 'oct-shift-on-shift-virt';
  /** A CRD on the cluster: another schema (a required field), with these labels and uid. */
  const liveCrd = (labels: Record<string, string>, name = 'widgets.example.io', uid = `uid-${name}`) => ({
    kind: 'CustomResourceDefinition',
    metadata: { name, uid, resourceVersion: '5', labels },
    spec: {
      group: name.slice(name.indexOf('.') + 1),
      names: { kind: 'Widget', plural: name.split('.')[0] },
      scope: 'Namespaced',
      versions: [{ name: 'v2', served: true, storage: true, schema: { openAPIV3Schema: { type: 'object', required: ['spec'] } } }],
    },
    status: { storedVersions: ['v2'] },
  });
  const crdReads = () => reads.filter((r) => r.startsWith('CustomResourceDefinition/'));

  beforeEach(() => {
    created.length = 0;
    live = {};
    updates = {};
    reads = [];
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      const key = `${opts.data.kind}/${opts.data.metadata.name}`;
      if (live[key]) throw Object.assign(new Error(`${key} already exists`), { json: { code: 409, reason: 'AlreadyExists' } });
      return realCreate!(opts as never);
    }) as never);
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      const key = `${model.kind}/${name}`;
      reads.push(key);
      if (live[key]) return clone(live[key]);
      if (model.kind === 'Namespace') return { metadata: { name } };
      throw notFound();
    }) as never);
    vi.mocked(k8sUpdate).mockReset();
    vi.mocked(k8sUpdate).mockImplementation((async ({ data }: { data: any }) => {
      updates[`${data.kind}/${data.metadata.name}`] = clone(data);
      return { ...data, metadata: { ...data.metadata, resourceVersion: `${data.metadata.resourceVersion || 0}-next` } };
    }) as never);
  });
  afterEach(() => {
    vi.mocked(k8sCreate).mockImplementation(realCreate as never);
    vi.mocked(k8sGet).mockReset();
    vi.mocked(k8sUpdate).mockReset();
  });

  it('refuses a CRD in a reserved group before reading or writing anything, whether or not anything checks it', async () => {
    for (const labels of [undefined, { [EXTENSION_LABEL]: 'oct-x' }]) {
      if (labels) live['CustomResourceDefinition/routes.route.openshift.io'] = { kind: 'CustomResourceDefinition', metadata: { name: 'routes.route.openshift.io', labels } };
      await expect(applyYaml(crdBundle('routes.route.openshift.io', 'route.openshift.io'), { extensionId: 'oct-x' })).rejects.toThrow(
        /^CustomResourceDefinition\/routes\.route\.openshift\.io: API group "route\.openshift\.io" is reserved for Kubernetes, OpenShift, a platform operator or the storefront, .*\. Nothing was applied\.$/,
      );
    }
    expect(created).toEqual([]);
    expect(reads).toEqual([]);
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
  });

  it("refuses, before any write, to redefine an existing CRD that isn't labelled for the tool", async () => {
    live['CustomResourceDefinition/widgets.example.io'] = liveCrd({});
    await expect(applyYaml(crdBundle(), { extensionId: 'oct-x' })).rejects.toThrow(
      "CustomResourceDefinition/widgets.example.io already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. Nothing on the cluster shows it is this tool's. If you installed this CRD yourself for this very tool (for example by hand, before adding the tool here), check that it really belongs to the tool, then label it (oc label crd widgets.example.io communitytools.io/extension=oct-x) and try again; otherwise the tool needs CRDs in an API group of its own. Nothing was applied.",
    );
    live['CustomResourceDefinition/widgets.example.io'] = liveCrd({ [EXTENSION_LABEL]: 'oct-other' });
    await expect(applyYaml(crdBundle(), { extensionId: 'oct-x' })).rejects.toThrow(
      'CustomResourceDefinition/widgets.example.io already exists and belongs to another tool (communitytools.io/extension: oct-other). Installing this would take it over. Nothing was applied.',
    );
    expect(created).toEqual([]);
    expect(updates).toEqual({});
  });

  it("still updates the tool's own labelled CRD: the bundle wins", async () => {
    live['CustomResourceDefinition/widgets.example.io'] = liveCrd({ [EXTENSION_LABEL]: 'oct-x' });
    const log = await applyYaml(crdBundle(), { extensionId: 'oct-x' });
    expect(log).toContain('updated CustomResourceDefinition/widgets.example.io');
    expect(updates['CustomResourceDefinition/widgets.example.io'].spec.versions[0].schema).toEqual({ openAPIV3Schema: { type: 'object' } });
  });

  it("adopts a CRD from before the label only when the review listed it, PRE_LABEL_CRDS names it for the tool and the cluster's copy is part-of the tool", async () => {
    const bundle = crdBundle('nestedclusters.octools.io', 'octools.io', SOS);
    const key = 'CustomResourceDefinition/nestedclusters.octools.io';
    live[key] = liveCrd({ 'app.kubernetes.io/part-of': SOS }, 'nestedclusters.octools.io');
    // Not listed: refused, with the label command (it says it is the tool's).
    await expect(applyYaml(bundle, { extensionId: SOS })).rejects.toThrow(
      /check that it really belongs to the tool, then label it \(oc label crd nestedclusters\.octools\.io communitytools\.io\/extension=oct-shift-on-shift-virt\) and try again\. Nothing was applied\.$/,
    );
    expect(updates).toEqual({});
    // Listed: adopted, labelled, and converged to the bundle.
    const log = await applyYaml(bundle, { extensionId: SOS, adoptCrds: ['nestedclusters.octools.io'] });
    expect(log).toContain('updated CustomResourceDefinition/nestedclusters.octools.io');
    expect(updates[key].metadata.labels[EXTENSION_LABEL]).toBe(SOS);
    // Listed, but nothing on the cluster says it came from this tool.
    updates = {};
    live[key] = liveCrd({}, 'nestedclusters.octools.io');
    await expect(applyYaml(bundle, { extensionId: SOS, adoptCrds: ['nestedclusters.octools.io'] })).rejects.toThrow(/isn't labelled as this tool's/);
    expect(updates).toEqual({});
  });

  it('adopts nothing PRE_LABEL_CRDS does not name for the tool, whatever the caller passes', async () => {
    // Another tool asking for its own part-of CRD, or for Shift-on-Shift's.
    live['CustomResourceDefinition/widgets.example.io'] = liveCrd({ 'app.kubernetes.io/part-of': 'oct-x' });
    await expect(applyYaml(crdBundle(), { extensionId: 'oct-x', adoptCrds: ['widgets.example.io'] })).rejects.toThrow(/isn't labelled as this tool's/);
    live['CustomResourceDefinition/nestedclusters.octools.io'] = liveCrd({ 'app.kubernetes.io/part-of': 'oct-x' }, 'nestedclusters.octools.io');
    await expect(
      applyYaml(crdBundle('nestedclusters.octools.io', 'octools.io'), { extensionId: 'oct-x', adoptCrds: ['nestedclusters.octools.io'] }),
    ).rejects.toThrow(/isn't labelled as this tool's/);
    expect(updates).toEqual({});
  });

  it('refuses at write time an adopted CRD that was replaced, or relabelled, after the preflight read it', async () => {
    const bundle = crdBundle('nestedclusters.octools.io', 'octools.io', SOS);
    const key = 'CustomResourceDefinition/nestedclusters.octools.io';
    for (const later of [
      liveCrd({ 'app.kubernetes.io/part-of': SOS }, 'nestedclusters.octools.io', 'uid-someone-else'),
      liveCrd({ 'app.kubernetes.io/part-of': 'oct-other' }, 'nestedclusters.octools.io'),
    ]) {
      let n = 0;
      vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
        if (model.kind === 'Namespace') return { metadata: { name } };
        // The preflight reads the CRD from before the label; the write-time read finds another copy.
        if (`${model.kind}/${name}` === key) return clone(n++ === 0 ? liveCrd({ 'app.kubernetes.io/part-of': SOS }, 'nestedclusters.octools.io') : later);
        throw notFound();
      }) as never);
      live[key] = later;
      await expect(applyYaml(bundle, { extensionId: SOS, adoptCrds: ['nestedclusters.octools.io'] })).rejects.toThrow(
        'Updating the existing CustomResourceDefinition/nestedclusters.octools.io failed: it changed since the review read it (another object of that name, or other labels), so it was not adopted or changed; run the update again to review it. Nothing was created.',
      );
    }
    expect(updates).toEqual({});
  });

  it('refuses at write time an unlabelled CRD created after the preflight read it', async () => {
    let n = 0;
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      const key = `${model.kind}/${name}`;
      // The preflight finds nothing; by the create, someone else's CRD is there.
      if (model.kind === 'CustomResourceDefinition' && n++ === 0) throw notFound();
      if (live[key]) return clone(live[key]);
      if (model.kind === 'Namespace') return { metadata: { name } };
      throw notFound();
    }) as never);
    live['CustomResourceDefinition/widgets.example.io'] = liveCrd({});
    await expect(applyYaml(crdBundle(), { extensionId: 'oct-x' })).rejects.toThrow(
      "Updating the existing CustomResourceDefinition/widgets.example.io failed: it already exists and isn't this tool's (no communitytools.io/extension label), and a tool never redefines a CustomResourceDefinition it didn't install; it was not changed. Nothing was created.",
    );
    expect(updates).toEqual({});
  });

  it('reads no CRDs for a bundle without them', async () => {
    await applyYaml(GOOD, { extensionId: 'oct-x' });
    expect(created).toEqual(['Namespace/oct-x', 'ConfigMap/cm']);
    expect(crdReads()).toEqual([]);
  });

  describe('external tools (owner requirement: only the two intended refusals)', () => {
    const CHRONOS = 'schedules.chronos.ocp.run';
    const chronos = (tool: string) => crdBundle(CHRONOS, 'chronos.ocp.run', tool);

    it('a plugin-only external tool (generated manifests) reads no CRDs, installs and updates as before', async () => {
      const yaml = generatePluginManifests({ consolePlugin: 'oct-hello-external', image: 'quay.io/example/oct-hello-external:1.0.0-ocp4.22', displayName: 'Hello external' });
      const log = await applyYaml(yaml, { extensionId: 'oct-hello-external' });
      expect(log).toEqual([
        'created Namespace/oct-hello-external',
        'created Service/oct-hello-external',
        'created NetworkPolicy/oct-hello-external',
        'created Deployment/oct-hello-external',
        'created ConsolePlugin/oct-hello-external',
      ]);
      // The update: every object exists, labelled for the tool, and converges.
      for (const d of splitYamlDocs(yaml)) live[`${d.kind}/${d.metadata!.name}`] = { ...clone(d), metadata: { ...d.metadata, labels: { [EXTENSION_LABEL]: 'oct-hello-external' } } };
      const again = await applyYaml(yaml, { extensionId: 'oct-hello-external' });
      expect(again.every((l) => /^(updated|exists) /.test(l))).toBe(true);
      expect(crdReads()).toEqual([]);
    });

    it('an external tool with new CRDs of its own (chronos.ocp.run) installs, the CRD labelled for it', async () => {
      const log = await applyYaml(chronos('chronos'), { extensionId: 'chronos' });
      expect(log).toContain(`created CustomResourceDefinition/${CHRONOS}`);
      expect(labels[`CustomResourceDefinition/${CHRONOS}`]?.[EXTENSION_LABEL]).toBe('chronos');
    });

    it('it updates when its CRDs carry the label the storefront writes for its name, normalised ones included', async () => {
      for (const [name, value] of [['chronos', 'chronos'], ['My Chronos!', 'My-Chronos']]) {
        expect(extensionLabelValue(name)).toBe(value);
        live[`CustomResourceDefinition/${CHRONOS}`] = liveCrd({ [EXTENSION_LABEL]: value }, CHRONOS);
        const log = await applyYaml(chronos('chronos'), { extensionId: name });
        expect(log).toContain(`updated CustomResourceDefinition/${CHRONOS}`);
      }
    });

    it('a hand-installed, unlabelled CRD of an external tool is refused with the label path for the admin', async () => {
      live[`CustomResourceDefinition/${CHRONOS}`] = liveCrd({}, CHRONOS);
      await expect(applyYaml(chronos('chronos'), { extensionId: 'My Chronos!' })).rejects.toThrow(
        `CustomResourceDefinition/${CHRONOS} already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. Nothing on the cluster shows it is this tool's. If you installed this CRD yourself for this very tool (for example by hand, before adding the tool here), check that it really belongs to the tool, then label it (oc label crd ${CHRONOS} communitytools.io/extension=My-Chronos) and try again; otherwise the tool needs CRDs in an API group of its own. Nothing was applied.`,
      );
      expect(created).toEqual([]);
      expect(updates).toEqual({});
    });

    it('an external tool never gets the pre-label exception, even when it passes adoptCrds', async () => {
      live[`CustomResourceDefinition/${CHRONOS}`] = liveCrd({ 'app.kubernetes.io/part-of': 'chronos' }, CHRONOS);
      await expect(applyYaml(chronos('chronos'), { extensionId: 'chronos', adoptCrds: [CHRONOS] })).rejects.toThrow(/isn't labelled as this tool's/);
      expect(updates).toEqual({});
    });
  });
});

describe('existing objects converge to the bundle (F-03, F-04, F-13, F-15)', () => {
  // The cluster as k8sGet sees it, keyed Kind/name; k8sCreate reports these as existing.
  let live: Record<string, any>;
  let updates: Record<string, any>;
  const realCreate = vi.mocked(k8sCreate).getMockImplementation();
  const clone = (o: unknown) => JSON.parse(JSON.stringify(o));

  beforeEach(() => {
    created.length = 0;
    live = {};
    updates = {};
    vi.mocked(k8sDelete).mockClear();
    vi.mocked(k8sCreate).mockImplementation((async (opts: { data: { kind: string; metadata: { name: string } } }) => {
      const key = `${opts.data.kind}/${opts.data.metadata.name}`;
      if (live[key]) throw Object.assign(new Error(`${key} already exists`), { json: { code: 409, reason: 'AlreadyExists' } });
      return realCreate!(opts as never);
    }) as never);
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      const key = `${model.kind}/${name}`;
      if (live[key]) return clone(live[key]);
      if (model.kind === 'Namespace') return { metadata: { name } };
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    }) as never);
    vi.mocked(k8sUpdate).mockReset();
    vi.mocked(k8sUpdate).mockImplementation((async ({ data }: { data: any }) => {
      updates[`${data.kind}/${data.metadata.name}`] = clone(data);
      return { ...data, metadata: { ...data.metadata, resourceVersion: `${data.metadata.resourceVersion || 0}-next` } };
    }) as never);
  });

  // k8sUpdate keeps its calls until afterEach, so tests can check them after restoring.
  const restore = () => {
    vi.mocked(k8sCreate).mockImplementation(realCreate as never);
    vi.mocked(k8sGet).mockReset();
  };
  afterEach(() => {
    vi.mocked(k8sUpdate).mockReset();
  });

  const LIVE_DEPLOYMENT = {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name: 'oct-x',
      namespace: 'oct-x',
      resourceVersion: '7',
      labels: { app: 'oct-x', 'added-by': 'admin' },
      annotations: { 'deployment.kubernetes.io/revision': '4' },
    },
    spec: {
      replicas: 3,
      selector: { matchLabels: { app: 'oct-x' } },
      strategy: { type: 'RollingUpdate' },
      template: {
        metadata: { labels: { app: 'oct-x' }, annotations: { 'kubectl.kubernetes.io/restartedAt': 'x' } },
        spec: {
          dnsPolicy: 'ClusterFirst',
          containers: [
            {
              name: 'app',
              image: 'quay.io/x/app:1.0.0',
              resources: { limits: { memory: '2Gi' } },
              env: [
                { name: 'LOG_LEVEL', value: 'debug' },
                { name: 'TUNED', value: 'lab-value' },
                { name: 'ADMIN_EXTRA', value: 'x' },
                { name: 'FROM_SECRET', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } },
              ],
            },
            { name: 'gone', image: 'quay.io/x/old-sidecar:1.0.0' },
          ],
        },
      },
    },
    status: { readyReplicas: 3 },
  };

  const BUNDLE_DEPLOYMENT = `
apiVersion: apps/v1
kind: Deployment
metadata:
  name: oct-x
  namespace: oct-x
  labels: { app: oct-x }
  annotations: { communitytools.io/preserve-env: "TUNED, FROM_SECRET" }
spec:
  replicas: 1
  selector: { matchLabels: { app: oct-x } }
  template:
    metadata: { labels: { app: oct-x } }
    spec:
      automountServiceAccountToken: false
      containers:
        - name: app
          image: quay.io/x/app:2.0.0
          args: [--new-flag]
          resources: { limits: { memory: 128Mi } }
          securityContext: { readOnlyRootFilesystem: true }
          volumeMounts: [{ name: tmp, mountPath: /tmp }]
          env:
            - { name: LOG_LEVEL, value: info }
            - { name: TUNED, value: '' }
            - { name: NEW_SETTING, value: '1' }
        - name: sidecar
          image: quay.io/x/sidecar:2.0.0
          resources: { requests: { cpu: 10m } }
      volumes: [{ name: tmp, emptyDir: {} }]
`;

  it('replaces the spec with the bundle, keeping replicas, resources and preserve-env values', async () => {
    live['Deployment/oct-x'] = LIVE_DEPLOYMENT;
    try {
      const log = await applyYaml(BUNDLE_DEPLOYMENT, { extensionId: 'oct-x' });
      expect(log).toEqual(['updated Deployment/oct-x']);
    } finally {
      restore();
    }
    const out = updates['Deployment/oct-x'];
    expect(out.metadata.resourceVersion).toBe('7');
    expect(out.metadata.labels).toEqual({ app: 'oct-x', 'added-by': 'admin', [EXTENSION_LABEL]: 'oct-x' });
    expect(out.metadata.annotations).toEqual({
      'deployment.kubernetes.io/revision': '4',
      'communitytools.io/preserve-env': 'TUNED, FROM_SECRET',
      // No record yet: what was written (the cluster's resources for app), so the next release's land.
      [APPLIED_RESOURCES_ANNOTATION]: JSON.stringify({ app: { limits: { memory: '2Gi' } }, sidecar: { requests: { cpu: '10m' } } }),
    });
    expect(out.spec.replicas).toBe(3);
    expect(out.spec.strategy).toBeUndefined();
    expect(out.spec.template.metadata).toEqual({ labels: { app: 'oct-x' } });
    expect(out.spec.template.spec.automountServiceAccountToken).toBe(false);
    expect(out.spec.template.spec.volumes).toEqual([{ name: 'tmp', emptyDir: {} }]);
    const [app, sidecar] = out.spec.template.spec.containers;
    expect(out.spec.template.spec.containers).toHaveLength(2);
    expect(app.image).toBe('quay.io/x/app:2.0.0');
    expect(app.args).toEqual(['--new-flag']);
    expect(app.securityContext).toEqual({ readOnlyRootFilesystem: true });
    expect(app.resources).toEqual({ limits: { memory: '2Gi' } });
    // The bundle's value for what it defines, except the preserve list; what only the cluster has stays.
    expect(app.env).toEqual([
      { name: 'LOG_LEVEL', value: 'info' },
      { name: 'TUNED', value: 'lab-value' },
      { name: 'NEW_SETTING', value: '1' },
      { name: 'ADMIN_EXTRA', value: 'x' },
      { name: 'FROM_SECRET', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } },
    ]);
    expect(sidecar.resources).toEqual({ requests: { cpu: '10m' } });
  });

  it('reads an existing object once, for the ownership check and the update', async () => {
    live['ClusterRole/oct-x'] = { kind: 'ClusterRole', metadata: { name: 'oct-x', resourceVersion: '1' }, rules: [] };
    vi.mocked(k8sGet).mockClear();
    try {
      await applyYaml('apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: oct-x }\nrules: []\n', { extensionId: 'oct-x' });
      const reads = vi.mocked(k8sGet).mock.calls.map(([o]) => `${(o as { model: { kind: string } }).model.kind}/${(o as { name: string }).name}`);
      expect(reads).toEqual(['ClusterRole/oct-x']);
    } finally {
      restore();
    }
  });

  it("keeps env vars only the cluster has, such as an admin's proxy settings", async () => {
    const dep = clone(LIVE_DEPLOYMENT);
    dep.spec.template.spec.containers[0].env = [
      { name: 'HTTP_PROXY', value: 'http://proxy.example.com:3128' },
      { name: 'HTTPS_PROXY', value: 'http://proxy.example.com:3128' },
      { name: 'NO_PROXY', value: '.cluster.local,.svc' },
      { name: 'LOG_LEVEL', value: 'debug' },
    ];
    live['Deployment/oct-x'] = dep;
    try {
      await applyYaml(BUNDLE_DEPLOYMENT);
    } finally {
      restore();
    }
    expect(updates['Deployment/oct-x'].spec.template.spec.containers[0].env).toEqual([
      { name: 'LOG_LEVEL', value: 'info' },
      { name: 'TUNED', value: '' },
      { name: 'NEW_SETTING', value: '1' },
      { name: 'HTTP_PROXY', value: 'http://proxy.example.com:3128' },
      { name: 'HTTPS_PROXY', value: 'http://proxy.example.com:3128' },
      { name: 'NO_PROXY', value: '.cluster.local,.svc' },
    ]);
  });

  it("takes a new release's resources unless an admin changed them since the storefront applied them", async () => {
    const recorded = { app: { limits: { memory: '2Gi' } }, gone: {} };
    const dep = clone(LIVE_DEPLOYMENT);
    dep.metadata.annotations[APPLIED_RESOURCES_ANNOTATION] = JSON.stringify(recorded);
    dep.spec.template.spec.containers[1] = { name: 'sidecar', image: 'quay.io/x/sidecar:1.0.0', resources: { requests: { cpu: '500m' } } };
    live['Deployment/oct-x'] = dep;
    try {
      await applyYaml(BUNDLE_DEPLOYMENT);
    } finally {
      restore();
    }
    const out = updates['Deployment/oct-x'];
    const [app, sidecar] = out.spec.template.spec.containers;
    // As recorded: the release's new value. No record for the sidecar: the cluster's, recorded as written.
    expect(app.resources).toEqual({ limits: { memory: '128Mi' } });
    expect(sidecar.resources).toEqual({ requests: { cpu: '500m' } });
    expect(JSON.parse(out.metadata.annotations[APPLIED_RESOURCES_ANNOTATION])).toEqual({
      app: { limits: { memory: '128Mi' } },
      sidecar: { requests: { cpu: '500m' } },
    });
  });

  it('an install without a record keeps its resources once, then follows the bundle (no freeze)', async () => {
    live['Deployment/oct-x'] = clone(LIVE_DEPLOYMENT); // no record, app has 2Gi
    vi.mocked(k8sUpdate).mockImplementation((async ({ data }: { data: any }) => {
      updates[`${data.kind}/${data.metadata.name}`] = clone(data);
      live[`${data.kind}/${data.metadata.name}`] = clone({ ...data, metadata: { ...data.metadata, resourceVersion: '8' } });
      return live[`${data.kind}/${data.metadata.name}`];
    }) as never);
    try {
      await applyYaml(BUNDLE_DEPLOYMENT);
      expect(updates['Deployment/oct-x'].spec.template.spec.containers[0].resources).toEqual({ limits: { memory: '2Gi' } });
      await applyYaml(BUNDLE_DEPLOYMENT);
      expect(updates['Deployment/oct-x'].spec.template.spec.containers[0].resources).toEqual({ limits: { memory: '128Mi' } });
    } finally {
      restore();
    }
  });

  it('compares resources by value: the API server rewrites quantities', async () => {
    const dep = clone(LIVE_DEPLOYMENT);
    dep.metadata.annotations[APPLIED_RESOURCES_ANNOTATION] = JSON.stringify({ app: { limits: { cpu: '1000m', memory: '1024Mi' }, requests: { cpu: 0.5 } } });
    dep.spec.template.spec.containers[0].resources = { limits: { cpu: '1', memory: '1Gi' }, requests: { cpu: '500m' } };
    live['Deployment/oct-x'] = dep;
    try {
      await applyYaml(BUNDLE_DEPLOYMENT);
    } finally {
      restore();
    }
    expect(updates['Deployment/oct-x'].spec.template.spec.containers[0].resources).toEqual({ limits: { memory: '128Mi' } });
  });

  it('keeps pod scheduling, envFrom, volumes and mounts an admin added, when the bundle has none of them', async () => {
    const dep = clone(LIVE_DEPLOYMENT);
    const pod = dep.spec.template.spec;
    Object.assign(pod, {
      nodeSelector: { 'node-role.kubernetes.io/infra': '' },
      tolerations: [{ key: 'infra', effect: 'NoSchedule' }],
      affinity: { nodeAffinity: {} },
      priorityClassName: 'high',
      topologySpreadConstraints: [{ maxSkew: 1 }],
      volumes: [
        { name: 'tmp', emptyDir: { medium: 'Memory' } },
        { name: 'trusted-ca', configMap: { name: 'trusted-ca' } },
      ],
    });
    pod.containers[0].envFrom = [{ configMapRef: { name: 'proxy-env' } }];
    pod.containers[0].volumeMounts = [
      { name: 'tmp', mountPath: '/old-tmp' },
      { name: 'trusted-ca', mountPath: '/etc/pki/ca-trust/extracted/pem' },
      { name: 'other', mountPath: '/tmp' },
    ];
    live['Deployment/oct-x'] = dep;
    try {
      await applyYaml(BUNDLE_DEPLOYMENT);
    } finally {
      restore();
    }
    const out = updates['Deployment/oct-x'].spec.template.spec;
    expect(out.nodeSelector).toEqual({ 'node-role.kubernetes.io/infra': '' });
    expect(out.tolerations).toEqual([{ key: 'infra', effect: 'NoSchedule' }]);
    expect(out.affinity).toEqual({ nodeAffinity: {} });
    expect(out.priorityClassName).toBe('high');
    expect(out.topologySpreadConstraints).toEqual([{ maxSkew: 1 }]);
    // The bundle's tmp volume wins; the admin's CA volume and mount stay; a mount at a path the bundle uses doesn't.
    expect(out.volumes).toEqual([{ name: 'tmp', emptyDir: {} }, { name: 'trusted-ca', configMap: { name: 'trusted-ca' } }]);
    expect(out.containers[0].volumeMounts).toEqual([
      { name: 'tmp', mountPath: '/tmp' },
      { name: 'trusted-ca', mountPath: '/etc/pki/ca-trust/extracted/pem' },
    ]);
    expect(out.containers[0].envFrom).toEqual([{ configMapRef: { name: 'proxy-env' } }]);
  });

  it('takes the bundle scheduling when the bundle sets it', async () => {
    const dep = clone(LIVE_DEPLOYMENT);
    dep.spec.template.spec.nodeSelector = { old: 'x' };
    live['Deployment/oct-x'] = dep;
    try {
      await applyYaml(BUNDLE_DEPLOYMENT.replace('      automountServiceAccountToken: false', '      automountServiceAccountToken: false\n      nodeSelector: { new: y }'));
    } finally {
      restore();
    }
    expect(updates['Deployment/oct-x'].spec.template.spec.nodeSelector).toEqual({ new: 'y' });
  });

  it('retries an update that hit a conflict (409) with a fresh read, then says to run it again', async () => {
    live['ClusterRole/oct-x'] = { kind: 'ClusterRole', metadata: { name: 'oct-x', resourceVersion: '1' }, rules: [] };
    const bundle = "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: oct-x }\nrules: [{ verbs: [get] }]\n";
    const conflict = () => Object.assign(new Error('the object has been modified'), { json: { code: 409 } });
    vi.mocked(k8sUpdate).mockRejectedValueOnce(conflict());
    vi.useFakeTimers();
    try {
      const first = applyYaml(bundle);
      await vi.runAllTimersAsync();
      expect(await first).toEqual(['updated ClusterRole/oct-x']);
      expect(vi.mocked(k8sUpdate)).toHaveBeenCalledTimes(2);
      vi.mocked(k8sUpdate).mockReset();
      vi.mocked(k8sUpdate).mockRejectedValue(conflict());
      const failed = applyYaml(bundle).then(() => undefined, (e: Error) => e);
      // Waits 200, 400 and 800 ms before the retries.
      const calls = () => vi.mocked(k8sUpdate).mock.calls.length;
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(1);
      for (const [wait, after] of [[200, 2], [400, 3], [800, 4]]) {
        await vi.advanceTimersByTimeAsync(wait - 1);
        expect(calls()).toBe(after - 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(calls()).toBe(after);
      }
      expect((await failed)?.message).toMatch(
        /^Updating the existing ClusterRole\/oct-x failed: the object changed while updating; run the update again\. Nothing was created\.$/,
      );
    } finally {
      vi.useRealTimers();
      restore();
    }
  });

  it('keeps TLS an admin or cert-manager added to a Route when the bundle sets none', async () => {
    const tls = { termination: 'edge', certificate: 'cert' };
    live['Route/web'] = { kind: 'Route', metadata: { name: 'web', resourceVersion: '1' }, spec: { host: 'web.example.com', to: { kind: 'Service', name: 'web' }, tls } };
    live['Route/own'] = { kind: 'Route', metadata: { name: 'own', resourceVersion: '1' }, spec: { host: 'own.example.com', to: { kind: 'Service', name: 'own' }, tls } };
    try {
      await applyYaml(`
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: web, namespace: oct-x }
spec: { to: { kind: Service, name: web2 } }
---
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: own, namespace: oct-x }
spec: { to: { kind: Service, name: own }, tls: { termination: reencrypt } }
`);
    } finally {
      restore();
    }
    expect(updates['Route/web'].spec.tls).toEqual(tls);
    expect(updates['Route/own'].spec.tls).toEqual({ termination: 'reencrypt' });
  });

  it('takes the bundle resources when the cluster has none', async () => {
    const dep = clone(LIVE_DEPLOYMENT);
    dep.spec.template.spec.containers[0].resources = {};
    live['Deployment/oct-x'] = dep;
    try {
      await applyYaml(BUNDLE_DEPLOYMENT);
    } finally {
      restore();
    }
    expect(updates['Deployment/oct-x'].spec.template.spec.containers[0].resources).toEqual({ limits: { memory: '128Mi' } });
  });

  it('fails with what to delete when the selector changed, before writing anything', async () => {
    const dep = clone(LIVE_DEPLOYMENT);
    dep.spec.selector = { matchLabels: { app: 'old' } };
    live['Deployment/oct-x'] = dep;
    live['ClusterRole/oct-x'] = { kind: 'ClusterRole', metadata: { name: 'oct-x', resourceVersion: '1' }, rules: [] };
    const bundle = `${BUNDLE_DEPLOYMENT}
---
apiVersion: v1
kind: ConfigMap
metadata: { name: fresh, namespace: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-x }
rules: [{ verbs: [get] }]
`;
    try {
      await expect(applyYaml(bundle)).rejects.toThrow(
        /Updating the existing Deployment\/oct-x failed: its spec\.selector .*"old".* doesn't allow changing it\. Delete the Deployment \(oc delete deployment oct-x -n oct-x\).* Nothing was applied\./,
      );
    } finally {
      restore();
    }
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });

  it('throws when updating an existing Deployment fails, listing objects already updated', async () => {
    live['ClusterRole/oct-x'] = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'oct-x', resourceVersion: '1' }, rules: [] };
    live['Deployment/oct-x'] = LIVE_DEPLOYMENT;
    vi.mocked(k8sUpdate).mockImplementation((async ({ data }: { data: any }) => {
      if (data.kind === 'Deployment') {
        throw Object.assign(new Error('admission webhook denied the request: image not pinned'), { json: { code: 403 } });
      }
      return { ...data, metadata: { ...data.metadata, resourceVersion: '2' } };
    }) as never);
    const bundle = `${BUNDLE_DEPLOYMENT}
---
apiVersion: v1
kind: ConfigMap
metadata: { name: fresh, namespace: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-x }
rules: [{ apiGroups: [''], resources: [pods], verbs: [get] }]
`;
    vi.mocked(k8sDelete).mockClear();
    try {
      // The updated objects may need what this update created (a Deployment mounting a new ConfigMap): nothing is deleted.
      await expect(applyYaml(bundle)).rejects.toThrow(
        /^Updating the existing Deployment\/oct-x failed: admission webhook denied the request: image not pinned Already updated to this version \(not reverted\): ClusterRole\/oct-x\. Created by this update and left in place, since the updated objects may need them: ConfigMap\/fresh\. Fix the cause and run the update again to finish it\.$/,
      );
    } finally {
      restore();
    }
    expect(created).toEqual(['ConfigMap/fresh']);
    expect(vi.mocked(k8sDelete)).not.toHaveBeenCalled();
  });

  it('logs exists when nothing changed (no write, or the server kept the resourceVersion)', async () => {
    live['ClusterRole/same'] = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'same', resourceVersion: '5' }, rules: [{ verbs: ['get'] }] };
    live['ClusterRole/defaulted'] = { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'defaulted', resourceVersion: '5' }, rules: [] };
    vi.mocked(k8sUpdate).mockImplementation((async ({ data }: { data: any }) => data) as never);
    try {
      const log = await applyYaml(`
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: same }
rules: [{ verbs: [get] }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: defaulted }
rules: [{ verbs: [list] }]
`);
      expect(log).toEqual(['exists ClusterRole/defaulted', 'exists ClusterRole/same']);
    } finally {
      restore();
    }
    expect(vi.mocked(k8sUpdate)).toHaveBeenCalledTimes(1);
  });

  it('keeps a Service\'s allocated addresses and node ports', async () => {
    live['Service/web'] = {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: 'web', namespace: 'oct-x', resourceVersion: '3', annotations: { 'service.alpha.openshift.io/serving-cert-signed-by': 'ca' } },
      spec: {
        type: 'NodePort',
        clusterIP: '172.30.0.10',
        clusterIPs: ['172.30.0.10'],
        ipFamilies: ['IPv4'],
        ipFamilyPolicy: 'SingleStack',
        sessionAffinity: 'None',
        ports: [{ name: 'http', port: 8080, protocol: 'TCP', targetPort: 8080, nodePort: 30080 }],
        selector: { app: 'old' },
      },
    };
    live['Service/internal'] = clone(live['Service/web']);
    live['Service/internal'].metadata.name = 'internal';
    try {
      await applyYaml(`
apiVersion: v1
kind: Service
metadata: { name: web, namespace: oct-x, annotations: { service.beta.openshift.io/serving-cert-secret-name: cert } }
spec:
  type: NodePort
  ports: [{ name: http, port: 8080, targetPort: 9090 }, { name: https, port: 8443 }]
  selector: { app: web }
---
apiVersion: v1
kind: Service
metadata: { name: internal, namespace: oct-x }
spec:
  ports: [{ name: http, port: 8080 }]
  selector: { app: web }
`);
    } finally {
      restore();
    }
    const web = updates['Service/web'];
    expect(web.spec).toEqual({
      type: 'NodePort',
      clusterIP: '172.30.0.10',
      clusterIPs: ['172.30.0.10'],
      ipFamilies: ['IPv4'],
      ipFamilyPolicy: 'SingleStack',
      ports: [{ name: 'http', port: 8080, targetPort: 9090, nodePort: 30080 }, { name: 'https', port: 8443 }],
      selector: { app: 'web' },
    });
    expect(web.metadata.annotations).toEqual({
      'service.alpha.openshift.io/serving-cert-signed-by': 'ca',
      'service.beta.openshift.io/serving-cert-secret-name': 'cert',
    });
    // The bundle makes it a ClusterIP Service (type unset): node ports would be invalid there.
    expect(updates['Service/internal'].spec.ports).toEqual([{ name: 'http', port: 8080 }]);
    expect(updates['Service/internal'].spec.clusterIP).toBe('172.30.0.10');
  });

  it('keeps a generated Route host, ServiceAccount pull secrets and ConfigMap keys the cluster added', async () => {
    live['Route/generated'] = { kind: 'Route', metadata: { name: 'generated', resourceVersion: '1' }, spec: { host: 'generated-oct-x.apps.example.com', to: { kind: 'Service', name: 'old' } } };
    live['Route/fixed'] = { kind: 'Route', metadata: { name: 'fixed', resourceVersion: '1' }, spec: { host: 'old.example.com', to: { kind: 'Service', name: 'old' } } };
    live['ServiceAccount/sa'] = {
      kind: 'ServiceAccount',
      metadata: { name: 'sa', resourceVersion: '1' },
      secrets: [{ name: 'sa-dockercfg-abc' }],
      imagePullSecrets: [{ name: 'sa-dockercfg-abc' }],
    };
    live['ConfigMap/settings'] = { kind: 'ConfigMap', metadata: { name: 'settings', resourceVersion: '1' }, data: { shipped: 'old', 'runtime.json': '{"state":1}' } };
    try {
      await applyYaml(`
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: generated, namespace: oct-x }
spec: { to: { kind: Service, name: web } }
---
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: fixed, namespace: oct-x }
spec: { host: new.example.com, to: { kind: Service, name: web } }
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: sa, namespace: oct-x }
automountServiceAccountToken: false
imagePullSecrets: [{ name: mine }]
---
apiVersion: v1
kind: ConfigMap
metadata: { name: settings, namespace: oct-x }
data: { shipped: new, added: x }
`);
    } finally {
      restore();
    }
    expect(updates['Route/generated'].spec).toEqual({ host: 'generated-oct-x.apps.example.com', to: { kind: 'Service', name: 'web' } });
    expect(updates['Route/fixed'].spec.host).toBe('new.example.com');
    expect(updates['ServiceAccount/sa']).toMatchObject({
      automountServiceAccountToken: false,
      secrets: [{ name: 'sa-dockercfg-abc' }],
      imagePullSecrets: [{ name: 'mine' }, { name: 'sa-dockercfg-abc' }],
    });
    expect(updates['ConfigMap/settings'].data).toEqual({ shipped: 'new', 'runtime.json': '{"state":1}', added: 'x' });
  });

  it('never reads or writes existing Secrets, PVCs and Namespaces', async () => {
    live['Secret/creds'] = { kind: 'Secret', metadata: { name: 'creds' }, data: { k: 'dg==' } };
    live['PersistentVolumeClaim/data'] = { kind: 'PersistentVolumeClaim', metadata: { name: 'data' }, spec: {} };
    live['Namespace/oct-x'] = { kind: 'Namespace', metadata: { name: 'oct-x' } };
    try {
      const log = await applyYaml(`
apiVersion: v1
kind: Namespace
metadata: { name: oct-x, labels: { new: label } }
---
apiVersion: v1
kind: Secret
metadata: { name: creds, namespace: oct-x }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: data, namespace: oct-x }
spec: { resources: { requests: { storage: 1Gi } } }
`);
      expect(log).toEqual(['exists Namespace/oct-x', 'exists Secret/creds', 'exists PersistentVolumeClaim/data']);
    } finally {
      restore();
    }
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
  });

  it('keeps CRD versions still in status.storedVersions, served but not stored', async () => {
    const v1alpha1 = { name: 'v1alpha1', served: true, storage: true, schema: { openAPIV3Schema: { type: 'object' } } };
    live['CustomResourceDefinition/things.example.io'] = {
      kind: 'CustomResourceDefinition',
      metadata: { name: 'things.example.io', resourceVersion: '9', labels: { [EXTENSION_LABEL]: 'oct-x' } },
      spec: { group: 'example.io', names: { kind: 'Thing', plural: 'things' }, scope: 'Namespaced', versions: [v1alpha1] },
      status: { storedVersions: ['v1alpha1'] },
    };
    try {
      await applyYaml(`
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: things.example.io }
spec:
  group: example.io
  names: { kind: Thing, plural: things }
  scope: Namespaced
  versions:
    - { name: v1, served: true, storage: true, schema: { openAPIV3Schema: { type: object, x-kubernetes-preserve-unknown-fields: true } } }
`, { extensionId: 'oct-x' });
    } finally {
      restore();
    }
    const out = updates['CustomResourceDefinition/things.example.io'];
    expect(out.spec.versions.map((v: { name: string; served: boolean; storage: boolean }) => [v.name, v.served, v.storage])).toEqual([
      ['v1', true, true],
      ['v1alpha1', true, false],
    ]);
    expect(out.spec.versions[1].schema).toEqual(v1alpha1.schema);
    expect(out.status).toEqual({ storedVersions: ['v1alpha1'] });
  });

  it('still skips a binding whose roleRef changed', async () => {
    live['ClusterRoleBinding/b'] = { kind: 'ClusterRoleBinding', metadata: { name: 'b' }, roleRef: { kind: 'ClusterRole', name: 'old' }, subjects: [] };
    try {
      const log = await applyYaml(`
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: b }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: new }
subjects: []
`);
      expect(log).toEqual(['skipped ClusterRoleBinding/b: roleRef differs from the installed one', 'exists ClusterRoleBinding/b']);
    } finally {
      restore();
    }
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
  });

  const LIVE_WEBHOOKS = {
    apiVersion: 'admissionregistration.k8s.io/v1',
    kind: 'ValidatingWebhookConfiguration',
    metadata: { name: 'oct-w', resourceVersion: '3', labels: { [EXTENSION_LABEL]: 'oct-w' }, annotations: { 'service.beta.openshift.io/inject-cabundle': 'true' } },
    webhooks: ['a', 'b'].map((n) => ({
      name: `${n}.example.io`,
      clientConfig: { service: { name: 'webhook', namespace: 'oct-w', path: `/${n}`, port: 443 }, caBundle: `SU5KRUNURUQt${n}` },
      rules: [{ apiGroups: ['example.io'], apiVersions: ['v1'], operations: ['CREATE'], resources: ['widgets'], scope: '*' }],
      sideEffects: 'None',
      admissionReviewVersions: ['v1'],
      timeoutSeconds: 10,
    })),
  };
  const TWO_WEBHOOKS = ['a', 'b']
    .map(
      (n) => `  - name: ${n}.example.io
    clientConfig: { service: { name: webhook, namespace: oct-w, path: /${n} }${n === 'b' ? ', caBundle: QlVORExF' : ''} }
    rules: [{ apiGroups: [example.io], apiVersions: [v1], operations: [CREATE, UPDATE], resources: [widgets] }]
    sideEffects: None
    admissionReviewVersions: [v1]`,
    )
    .join('\n');

  it("keeps each webhook's injected caBundle when the bundle asks for service-ca injection and sets none itself", async () => {
    live['ValidatingWebhookConfiguration/oct-w'] = LIVE_WEBHOOKS;
    try {
      const log = await applyYaml(admissionBundle({ webhooks: TWO_WEBHOOKS }), { extensionId: 'oct-w' });
      expect(log).toContain('updated ValidatingWebhookConfiguration/oct-w');
    } finally {
      restore();
    }
    const out = updates['ValidatingWebhookConfiguration/oct-w'];
    expect(out.webhooks.map((w: any) => [w.name, w.clientConfig.caBundle])).toEqual([
      ['a.example.io', 'SU5KRUNURUQta'],
      ['b.example.io', 'QlVORExF'],
    ]);
    // Everything else comes from the bundle.
    expect(out.webhooks[0].rules[0].operations).toEqual(['CREATE', 'UPDATE']);
    expect(out.webhooks[0].timeoutSeconds).toBeUndefined();
    expect(out.metadata.labels[EXTENSION_LABEL]).toBe('oct-w');
  });

  it('never takes over an existing admission object that is not this tool\'s, even unlabelled', async () => {
    live['ValidatingWebhookConfiguration/oct-w'] = { ...LIVE_WEBHOOKS, metadata: { ...LIVE_WEBHOOKS.metadata, labels: {} } };
    try {
      await expect(applyYaml(admissionBundle({ webhooks: TWO_WEBHOOKS }), { extensionId: 'oct-w' })).rejects.toThrow(
        /Updating the existing ValidatingWebhookConfiguration\/oct-w failed: it already exists and isn't this tool's .*never takes over an existing admission object/,
      );
    } finally {
      restore();
    }
    expect(updates['ValidatingWebhookConfiguration/oct-w']).toBeUndefined();
  });

  it("keeps a CRD conversion webhook's injected caBundle when the bundle's CRD asks for injection", async () => {
    const conversion = (caBundle?: string) => ({
      strategy: 'Webhook',
      webhook: { conversionReviewVersions: ['v1'], clientConfig: { service: { name: 'webhook', namespace: 'oct-w', path: '/convert' }, ...(caBundle ? { caBundle } : {}) } },
    });
    live['CustomResourceDefinition/widgets.example.io'] = {
      kind: 'CustomResourceDefinition',
      metadata: { name: 'widgets.example.io', resourceVersion: '4', labels: { [EXTENSION_LABEL]: 'oct-w' } },
      spec: { group: 'example.io', names: { kind: 'Widget', plural: 'widgets' }, scope: 'Namespaced', versions: [{ name: 'v1', served: true, storage: true }], conversion: conversion('SU5KRUNURUQ=') },
      status: { storedVersions: ['v1'] },
    };
    const bundle = (inject: boolean) =>
      dump({
        apiVersion: 'apiextensions.k8s.io/v1',
        kind: 'CustomResourceDefinition',
        metadata: { name: 'widgets.example.io', ...(inject ? { annotations: { 'service.beta.openshift.io/inject-cabundle': 'true' } } : {}) },
        spec: { group: 'example.io', names: { kind: 'Widget', plural: 'widgets' }, scope: 'Namespaced', versions: [{ name: 'v1', served: true, storage: true }], conversion: conversion() },
      }) +
      '---\napiVersion: v1\nkind: Namespace\nmetadata: { name: oct-w }\n---\napiVersion: v1\nkind: Service\nmetadata: { name: webhook, namespace: oct-w }\nspec: { selector: { app: oct-w } }\n';
    try {
      await applyYaml(bundle(true), { extensionId: 'oct-w' });
      expect(updates['CustomResourceDefinition/widgets.example.io'].spec.conversion.webhook.clientConfig.caBundle).toBe('SU5KRUNURUQ=');
      await applyYaml(bundle(false), { extensionId: 'oct-w' });
      expect(updates['CustomResourceDefinition/widgets.example.io'].spec.conversion.webhook.clientConfig.caBundle).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('takes the bundle as it is when it does not ask for injection', async () => {
    live['ValidatingWebhookConfiguration/oct-w'] = LIVE_WEBHOOKS;
    try {
      await applyYaml(admissionBundle({ webhooks: TWO_WEBHOOKS, inject: false }), { extensionId: 'oct-w' });
    } finally {
      restore();
    }
    const out = updates['ValidatingWebhookConfiguration/oct-w'];
    expect(out.webhooks.map((w: any) => w.clientConfig.caBundle)).toEqual([undefined, 'QlVORExF']);
  });
});
