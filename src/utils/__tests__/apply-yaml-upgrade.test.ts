/**
 * Update compatibility: every bundle the storefront ships (and its own
 * upgrade.yaml, and the manifests it generates for a plugin-only tool) is applied
 * over a simulated cluster that already runs it, after the API server's
 * defaulting and an admin's tuning (replicas, resources, env). The update must
 * succeed, keep the preserve list, take everything else from the bundle, and a
 * second update must change nothing.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dump } from 'js-yaml';
import { describe, expect, it, vi } from 'vitest';

type Obj = any;

const store = new Map<string, Obj>();
const clone = (o: unknown) => JSON.parse(JSON.stringify(o));
const keyOf = (kind: string, ns: string | undefined, name: string) => `${kind}/${ns || ''}/${name}`;
const apiError = (code: number, message: string) => Object.assign(new Error(message), { json: { code } });

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== 'object') return v;
  const out: Obj = {};
  for (const k of Object.keys(v).sort()) out[k] = canonical((v as Obj)[k]);
  return out;
}

let nextIP = 10;

/** What the API server and OpenShift controllers add to an object (idempotent). */
function defaulted(o: Obj, old?: Obj): Obj {
  const d = clone(o);
  if (d.kind === 'Deployment') {
    d.spec.strategy ??= { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } };
    d.spec.revisionHistoryLimit ??= 10;
    d.spec.progressDeadlineSeconds ??= 600;
    const pod = d.spec.template.spec;
    pod.dnsPolicy ??= 'ClusterFirst';
    pod.restartPolicy ??= 'Always';
    pod.schedulerName ??= 'default-scheduler';
    pod.securityContext ??= {};
    pod.terminationGracePeriodSeconds ??= 30;
    for (const c of [...(pod.containers || []), ...(pod.initContainers || [])]) {
      c.imagePullPolicy ??= 'IfNotPresent';
      c.terminationMessagePath ??= '/dev/termination-log';
      c.terminationMessagePolicy ??= 'File';
      c.resources ??= {};
      for (const probe of [c.readinessProbe, c.livenessProbe, c.startupProbe].filter(Boolean)) {
        probe.timeoutSeconds ??= 1;
        probe.periodSeconds ??= 10;
        probe.successThreshold ??= 1;
        probe.failureThreshold ??= 3;
        if (probe.httpGet) probe.httpGet.scheme ??= 'HTTP';
      }
    }
  }
  if (d.kind === 'Service') {
    d.spec.type ??= 'ClusterIP';
    d.spec.sessionAffinity ??= 'None';
    d.spec.internalTrafficPolicy ??= 'Cluster';
    d.spec.ipFamilyPolicy ??= 'SingleStack';
    d.spec.ipFamilies ??= ['IPv4'];
    if (!old) d.spec.clusterIP ??= `172.30.0.${nextIP++}`;
    d.spec.clusterIPs ??= d.spec.clusterIP ? [d.spec.clusterIP] : undefined;
    for (const p of d.spec.ports || []) {
      p.protocol ??= 'TCP';
      p.targetPort ??= p.port;
    }
  }
  if (d.kind === 'Route') {
    d.spec.host ??= `${d.metadata.name}-${d.metadata.namespace}.apps.example.com`;
    d.spec.to.weight ??= 100;
    d.spec.wildcardPolicy ??= 'None';
  }
  if (d.kind === 'ServiceAccount' && !old) {
    // The OpenShift token controller links a pull secret to every ServiceAccount.
    const ref = { name: `${d.metadata.name}-dockercfg-abcde` };
    d.secrets = [...(d.secrets || []), ref];
    d.imagePullSecrets = [...(d.imagePullSecrets || []), ref];
  }
  if (d.kind === 'CustomResourceDefinition') {
    d.spec.conversion ??= { strategy: 'None' };
    d.status = old?.status || { storedVersions: d.spec.versions.filter((v: Obj) => v.storage).map((v: Obj) => v.name) };
  }
  if (d.kind === 'Namespace') d.spec ??= { finalizers: ['kubernetes'] };
  return d;
}

/** Validation the real API server does on update, for the fields an update can trip over. */
function validateUpdate(old: Obj, next: Obj): void {
  const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  if (next.metadata?.resourceVersion !== old.metadata.resourceVersion) throw apiError(409, 'the object has been modified');
  if (next.kind === 'Deployment' && !same(next.spec.selector, old.spec.selector)) throw apiError(422, 'spec.selector: field is immutable');
  if (next.kind === 'Service' && (next.spec.clusterIP !== old.spec.clusterIP || !same(next.spec.clusterIPs, old.spec.clusterIPs))) {
    throw apiError(422, 'spec.clusterIP: field is immutable');
  }
  if (next.roleRef && !same(next.roleRef, old.roleRef)) throw apiError(422, 'roleRef: cannot change roleRef');
  if (next.kind === 'CustomResourceDefinition') {
    const names = next.spec.versions.map((v: Obj) => v.name);
    for (const s of old.status.storedVersions) if (!names.includes(s)) throw apiError(422, `status.storedVersions[${s}] must appear in spec.versions`);
    if (next.spec.versions.filter((v: Obj) => v.storage).length !== 1) throw apiError(422, 'exactly one version must be storage');
  }
}

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(async ({ data }: { data: Obj }) => {
    const key = keyOf(data.kind, data.metadata.namespace, data.metadata.name);
    if (store.has(key)) throw Object.assign(apiError(409, `${key} already exists`), { json: { code: 409, reason: 'AlreadyExists' } });
    const obj = defaulted(data);
    obj.metadata = { ...obj.metadata, uid: `uid-${key}`, resourceVersion: '1' };
    store.set(key, obj);
    return clone(obj);
  }),
  k8sGet: vi.fn(async ({ model, name, ns }: { model: { kind: string }; name: string; ns?: string }) => {
    const obj = store.get(keyOf(model.kind, ns, name));
    if (!obj) throw apiError(404, 'not found');
    return clone(obj);
  }),
  k8sUpdate: vi.fn(async ({ data }: { data: Obj }) => {
    const key = keyOf(data.kind, data.metadata.namespace, data.metadata.name);
    const old = store.get(key);
    if (!old) throw apiError(404, 'not found');
    validateUpdate(old, data);
    const next = defaulted(data, old);
    if (old.status) next.status = old.status; // the main resource ignores status
    const strip = (o: Obj) => ({ ...o, metadata: { ...o.metadata, resourceVersion: undefined } });
    if (JSON.stringify(canonical(strip(next))) === JSON.stringify(canonical(strip(old)))) return clone(old); // no-op write
    next.metadata.resourceVersion = String(Number(old.metadata.resourceVersion) + 1);
    store.set(key, next);
    return clone(next);
  }),
  k8sDelete: vi.fn(async () => ({})),
  k8sPatch: vi.fn(async () => {
    throw new Error('applyYaml must not patch');
  }),
}));

import { applyYaml, generatePluginManifests, PRESERVE_ENV_ANNOTATION, splitYamlDocs } from '../apply-yaml';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUNDLES: [string, string][] = [
  ...readdirSync(join(ROOT, 'catalog/deploy'))
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => [f.replace(/\.yaml$/, ''), readFileSync(join(ROOT, 'catalog/deploy', f), 'utf8')] as [string, string]),
  ['oct-storefront (deploy/upgrade.yaml)', readFileSync(join(ROOT, 'deploy/upgrade.yaml'), 'utf8')],
  // What a plugin-only tool without a manifest of its own installs (resolveDeployYaml generates it).
  ['generated plugin manifests', generatePluginManifests({ consolePlugin: 'oct-gen', image: 'quay.io/example/oct-gen:1.0.0-ocp4.22', displayName: 'Gen', version: '1.0.0' })],
];

const preserved = (dep: Obj): string[] =>
  (dep.metadata?.annotations?.[PRESERVE_ENV_ANNOTATION] || '').split(',').map((s: string) => s.trim()).filter(Boolean);
const podContainers = (dep: Obj): Obj[] => [...(dep.spec.template.spec.containers || []), ...(dep.spec.template.spec.initContainers || [])];
const TUNED_RESOURCES = { limits: { cpu: '2', memory: '4Gi' }, requests: { cpu: '500m', memory: '1Gi' } };
// What an admin adds on a proxied cluster: a trusted CA bundle, proxy env from a ConfigMap, infra nodes.
const ADMIN_VOLUME = { name: 'admin-trusted-ca', configMap: { name: 'trusted-ca' } };
const ADMIN_MOUNT = { name: 'admin-trusted-ca', mountPath: '/etc/admin-ca' };
const ADMIN_ENV_FROM = { configMapRef: { name: 'admin-proxy-env' } };
const ADMIN_TOLERATIONS = [{ key: 'infra', effect: 'NoSchedule' }];

/**
 * Namespaces the bundles expect but don't create: Storage Bench uses ODF's, Windows
 * Builder OpenShift Virtualization's golden-image namespace and openshift.
 */
function seedPlatformNamespaces(): void {
  for (const name of ['openshift-storage', 'openshift-virtualization-os-images', 'openshift']) {
    store.set(keyOf('Namespace', undefined, name), { kind: 'Namespace', metadata: { name, resourceVersion: '1' } });
  }
}

/** Install `yaml` on the fake cluster, then tune it the way an admin might. */
async function installAndTune(yaml: string): Promise<void> {
  store.clear();
  seedPlatformNamespaces();
  await applyYaml(yaml, { extensionId: 'oct-test' });
  store.forEach((obj, key) => {
    if (obj.kind !== 'Deployment') return;
    obj.spec.replicas = 2;
    const pod = obj.spec.template.spec;
    pod.tolerations ??= ADMIN_TOLERATIONS;
    pod.volumes = [...(pod.volumes || []), ADMIN_VOLUME];
    for (const c of podContainers(obj)) {
      c.resources = clone(TUNED_RESOURCES);
      c.envFrom = [...(c.envFrom || []), ADMIN_ENV_FROM];
      c.volumeMounts = [...(c.volumeMounts || []), ADMIN_MOUNT];
      c.env = [...(c.env || []), { name: 'ADMIN_EXTRA', value: 'x' }];
      for (const name of preserved(obj)) {
        c.env = c.env.filter((e: Obj) => e.name !== name).concat({ name, value: `tuned-${name}` });
      }
    }
    obj.metadata.resourceVersion = String(Number(obj.metadata.resourceVersion) + 1);
    store.set(key, obj);
  });
}

/**
 * The preserve-env list every shipped Deployment must carry. A bundle regenerated from
 * a module repo that lost (or changed) its annotation fails here; update this list only
 * together with the module's own deploy/ manifests.
 */
const EXPECTED_PRESERVE_ENV: Record<string, Record<string, string[]>> = {
  'oct-banner': { 'oct-banner': [] },
  'oct-baremetal': { 'oct-baremetal': [], 'discovery-service': ['AUTH_MODE', 'IMAGE_NAMESPACES', 'IMAGE_CACHE_EXTERNAL_URL'] },
  'oct-hello-world': { 'oct-hello-world': [] },
  'oct-must-gather': { 'oct-must-gather': [], 'must-gather-runner': [] },
  'oct-network-bond': { 'oct-network-bond': [] },
  'oct-network-bridge': { 'oct-network-bridge': [] },
  'oct-network-dhcp': { 'oct-network-dhcp': [] },
  'oct-network-vlan': { 'oct-network-vlan': [] },
  'oct-odf-macvlans': { 'oct-odf-macvlans': [] },
  'oct-shift-on-shift-virt': {
    'oct-shift-on-shift-virt': [],
    'sos-orchestrator': [
      'AUTH_MODE',
      'EDGE_PROXY_VLAN_IP',
      'EDGE_PROXY_NAD',
      'EDGE_PROXY_VLAN_PREFIX',
      'BASTION_BASE_IMAGE',
      'DNS_VM_BASE_IMAGE',
      'RELEASE_GRAPH_URL',
      'RELEASE_ARCH',
    ],
  },
  'oct-storage-bench': { 'oct-storage-bench': [], 'benchmark-runner': ['AUTH_MODE'] },
  'oct-windows-builder': { 'oct-windows-builder': [], 'windows-builder': ['AUTH_MODE'] },
  'oct-storefront (deploy/upgrade.yaml)': { 'oct-storefront': [], 'catalog-service': ['AUTH_MODE', 'FETCH_YAML_ALLOWED_HOSTS', 'COMMUNITY_TOOLS_CATALOG_URL'] },
  'generated plugin manifests': { 'oct-gen': [] },
};

describe('preserve-env in shipped bundles', () => {
  it.each(BUNDLES)('%s: every Deployment has the expected preserve-env list', (id, yaml) => {
    const deployments = splitYamlDocs(yaml).filter((d) => d.kind === 'Deployment') as Obj[];
    expect(Object.fromEntries(deployments.map((d) => [d.metadata.name, preserved(d)]))).toEqual(EXPECTED_PRESERVE_ENV[id]);
  });

  it.each(BUNDLES)('%s: every Deployment that sets AUTH_MODE preserves it', (_id, yaml) => {
    for (const dep of splitYamlDocs(yaml).filter((d) => d.kind === 'Deployment') as Obj[]) {
      if (podContainers(dep).some((c) => (c.env || []).some((e: Obj) => e.name === 'AUTH_MODE'))) {
        expect(preserved(dep), `${dep.metadata.name}: an update must not undo an admin's auth mode`).toContain('AUTH_MODE');
      }
    }
  });
});

describe('updating every shipped bundle over itself', () => {
  it.each(BUNDLES)('%s', async (_id, yaml) => {
    await installAndTune(yaml);
    const before = new Map(Array.from(store, ([k, v]) => [k, clone(v)]));

    const log = await applyYaml(yaml, { extensionId: 'oct-test' });
    expect(log.filter((l) => !/^(updated|exists) /.test(l))).toEqual([]);

    for (const doc of splitYamlDocs(yaml) as Obj[]) {
      const key = keyOf(doc.kind, doc.metadata.namespace, doc.metadata.name);
      const was = before.get(key);
      const now = store.get(key);
      if (['Namespace', 'Secret', 'PersistentVolumeClaim'].includes(doc.kind)) {
        expect(now, key).toEqual(was);
      } else if (doc.kind === 'Deployment') {
        expect(now.spec.replicas, key).toBe(2);
        expect(now.spec.selector).toEqual(doc.spec.selector);
        expect(now.spec.template.spec.volumes).toEqual([...(doc.spec.template.spec.volumes || []), ADMIN_VOLUME]);
        expect(now.spec.template.spec.tolerations).toEqual(doc.spec.template.spec.tolerations ?? ADMIN_TOLERATIONS);
        const keep = preserved(doc);
        for (const want of podContainers(doc)) {
          const c = podContainers(now).find((x) => x.name === want.name);
          expect(c.image, `${key} ${want.name}`).toBe(want.image);
          expect(c.resources).toEqual(TUNED_RESOURCES);
          const env = Object.fromEntries((c.env || []).map((e: Obj) => [e.name, e.value ?? e.valueFrom]));
          expect(env.ADMIN_EXTRA, `${key}: env only the cluster has is kept`).toBe('x');
          expect(c.envFrom).toEqual([...(want.envFrom || []), ADMIN_ENV_FROM]);
          expect(c.volumeMounts).toEqual([...(want.volumeMounts || []), ADMIN_MOUNT]);
          for (const e of want.env || []) {
            expect(env[e.name], `${key} env ${e.name}`).toEqual(keep.includes(e.name) ? `tuned-${e.name}` : e.value ?? e.valueFrom);
          }
          for (const name of keep) expect(env[name], `${key} preserved ${name}`).toBe(`tuned-${name}`);
        }
      } else if (doc.kind === 'Service') {
        expect(now.spec.clusterIP, key).toBe(was.spec.clusterIP);
        expect(now.spec.ports.map((p: Obj) => p.port)).toEqual(doc.spec.ports.map((p: Obj) => p.port));
      } else if (doc.kind === 'Route') {
        expect(now.spec.host, key).toBe(was.spec.host);
      } else if (doc.kind === 'ServiceAccount') {
        expect(now.imagePullSecrets, key).toEqual(was.imagePullSecrets);
        expect(now.secrets, key).toEqual(was.secrets);
      } else if (doc.kind === 'CustomResourceDefinition') {
        expect(now.status, key).toEqual(was.status);
      } else {
        // Converged: RBAC, ConsolePlugin, NetworkPolicy, ConfigMap match the bundle.
        for (const field of Object.keys(doc).filter((f) => !['apiVersion', 'kind', 'metadata'].includes(f))) {
          expect(canonical(now[field]), `${key} ${field}`).toEqual(canonical(doc[field]));
        }
      }
      expect(now.metadata.labels?.['communitytools.io/extension'] ?? 'unlabelled').toMatch(/oct-test|unlabelled/);
    }

    // Converging is stable: a second update writes nothing (no endless rollouts).
    const again = await applyYaml(yaml, { extensionId: 'oct-test' });
    expect(again.filter((l) => !l.startsWith('exists '))).toEqual([]);
  });

  it.each(BUNDLES)('%s: a release with new resources reaches installs nobody tuned', async (_id, yaml) => {
    store.clear();
    seedPlatformNamespaces();
    await applyYaml(yaml, { extensionId: 'oct-test' });
    const docs = splitYamlDocs(yaml) as Obj[];
    const NEW = { limits: { memory: '999Mi' }, requests: { cpu: '7m' } };
    for (const d of docs) if (d.kind === 'Deployment') for (const c of podContainers(d)) c.resources = clone(NEW);
    await applyYaml(docs.map((d) => dump(d)).join('---\n'), { extensionId: 'oct-test' });
    for (const d of docs.filter((x) => x.kind === 'Deployment')) {
      for (const c of podContainers(store.get(keyOf('Deployment', d.metadata.namespace, d.metadata.name)))) {
        expect(c.resources, `${d.metadata.name} ${c.name}`).toEqual(NEW);
      }
    }
  });
});

describe('generated plugin manifests: a tool installed before the readiness probe', () => {
  const generated = (version: string) =>
    generatePluginManifests({ consolePlugin: 'oct-gen', image: `quay.io/example/oct-gen:${version}-ocp4.22`, displayName: 'Gen', version });
  /** What storefront 1.9.1 generated for the same tool at 1.0.0 (no readiness probe). */
  const OLD = readFileSync(join(ROOT, 'src/utils/__tests__/fixtures/generated-plugin-manifests-1.9.1.yaml'), 'utf8');
  const DEP = keyOf('Deployment', 'oct-gen', 'oct-gen');

  it('get it on their next update (Update or Change version generates the manifests again), keeping the cluster state', async () => {
    expect(OLD).not.toContain('readinessProbe');
    // The fixture is today's manifests without the probe (and its comment), nothing else.
    const today = (splitYamlDocs(generated('1.0.0')) as Obj[]).map((d) => {
      if (d.kind === 'Deployment') for (const c of d.spec.template.spec.containers) delete c.readinessProbe;
      return d;
    });
    expect(splitYamlDocs(OLD)).toEqual(today);
    await installAndTune(OLD);
    expect(store.get(DEP).spec.template.spec.containers[0].readinessProbe).toBeUndefined();

    const log = await applyYaml(generated('1.1.0'), { extensionId: 'oct-test' });
    expect(log).toContain('updated Deployment/oct-gen');
    const dep = store.get(DEP);
    const [plugin] = dep.spec.template.spec.containers;
    expect(plugin.image).toBe('quay.io/example/oct-gen:1.1.0-ocp4.22');
    expect(plugin.readinessProbe).toEqual({
      httpGet: { path: '/plugin-manifest.json', port: 9443, scheme: 'HTTPS' },
      initialDelaySeconds: 3,
      periodSeconds: 10,
      timeoutSeconds: 3,
      successThreshold: 1,
      failureThreshold: 3,
    });
    expect(plugin.livenessProbe).toBeUndefined();
    // The preserve list as for every bundle: an admin's replicas, resources, env, volumes and tolerations stay.
    expect(dep.spec.replicas).toBe(2);
    expect(plugin.resources).toEqual(TUNED_RESOURCES);
    expect(plugin.env).toEqual([{ name: 'ADMIN_EXTRA', value: 'x' }]);
    expect(plugin.envFrom).toEqual([ADMIN_ENV_FROM]);
    expect(plugin.volumeMounts).toContainEqual(ADMIN_MOUNT);
    expect(dep.spec.template.spec.volumes).toContainEqual(ADMIN_VOLUME);
    expect(dep.spec.template.spec.tolerations).toEqual(ADMIN_TOLERATIONS);

    // Stable once there: the API server's probe defaults don't make every later apply write again.
    const again = await applyYaml(generated('1.1.0'), { extensionId: 'oct-test' });
    expect(again.filter((l) => !l.startsWith('exists '))).toEqual([]);
  });
});
