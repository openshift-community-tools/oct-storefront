import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(),
  k8sDelete: vi.fn(async () => ({})),
  k8sGet: vi.fn(),
  k8sListItems: vi.fn(),
  k8sPatch: vi.fn(),
  k8sUpdate: vi.fn(),
}));

// Webpack-loaded YAML text in the app; not used by these tests.
vi.mock('../../../catalog/community.yaml', () => ({ default: '' }));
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

import { k8sCreate, k8sGet, k8sPatch, k8sUpdate } from '@openshift-console/dynamic-plugin-sdk';
import { addExtension, removeExternalTool } from '../catalog-actions';
import { toCommunityYaml } from '../parse-tools';
import type { CommunityTool } from '../catalog-types';

const TOOL = {
  apiVersion: 'communitytools.io/v1alpha1',
  kind: 'CommunityTool',
  metadata: { name: 'oct-x' },
  spec: { displayName: 'X', category: 'management', source: 'community', consolePlugin: 'oct-x' },
} as unknown as CommunityTool;

const YAML = `
apiVersion: v1
kind: Service
metadata: { name: oct-x, namespace: oct-x }
spec: { ports: [{ port: 9443 }] }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec:
  selector: { matchLabels: { app: oct-x } }
  template: { metadata: { labels: { app: oct-x } }, spec: { containers: [{ name: plugin, image: quay.io/x/oct-x:2.0.0 }] } }
`;

const exists = (key: string) => Object.assign(new Error(`${key} already exists`), { json: { code: 409, reason: 'AlreadyExists' } });

/** Calls that enable the plugin or record the installed version. */
function enableOrRecordCalls(): string[] {
  const calls: string[] = [];
  for (const [opts] of vi.mocked(k8sGet).mock.calls) {
    const o = opts as { model: { kind: string }; name: string };
    if (o.model.kind === 'Console' || o.name === 'community-tools-cache') calls.push(`get ${o.model.kind}/${o.name}`);
  }
  for (const [opts] of vi.mocked(k8sPatch).mock.calls) calls.push(`patch ${(opts as { model: { kind: string } }).model.kind}`);
  for (const [opts] of vi.mocked(k8sCreate).mock.calls) {
    const d = (opts as { data: { kind: string; metadata: { name: string } } }).data;
    if (d.metadata.name === 'community-tools-cache') calls.push('create cache');
  }
  return calls;
}

describe('a failed apply enables nothing and records nothing (F-03)', () => {
  beforeEach(() => {
    vi.mocked(k8sCreate).mockReset();
    vi.mocked(k8sGet).mockReset();
    vi.mocked(k8sPatch).mockReset();
    vi.mocked(k8sUpdate).mockReset();
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      if (model.kind === 'Deployment') {
        return {
          kind: 'Deployment',
          metadata: { name, namespace: 'oct-x', resourceVersion: '3' },
          spec: { replicas: 1, selector: { matchLabels: { app: 'oct-x' } }, template: { spec: { containers: [{ name: 'plugin', image: 'quay.io/x/oct-x:1.0.0' }] } } },
        };
      }
      return { metadata: { name } };
    }) as never);
  });

  it('when updating the existing Deployment is denied', async () => {
    vi.mocked(k8sCreate).mockImplementation((async ({ data }: { data: { kind: string; metadata: { name: string } } }) => {
      if (data.kind === 'Deployment') throw exists('deployments/oct-x');
      return data;
    }) as never);
    vi.mocked(k8sUpdate).mockImplementation((async () => {
      throw Object.assign(new Error('denied by ValidatingAdmissionPolicy: image must be pinned'), { json: { code: 403 } });
    }) as never);
    await expect(addExtension(TOOL, undefined, '4.22', { reviewedYaml: YAML, action: 'update' })).rejects.toThrow(
      /Updating the existing Deployment\/oct-x failed: denied by ValidatingAdmissionPolicy/,
    );
    expect(enableOrRecordCalls()).toEqual([]);
  });

  it('when creating an object fails', async () => {
    vi.mocked(k8sCreate).mockImplementation((async ({ data }: { data: { kind: string } }) => {
      if (data.kind === 'Deployment') throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      return data;
    }) as never);
    await expect(addExtension(TOOL, undefined, '4.22', { reviewedYaml: YAML })).rejects.toThrow(/Creating Deployment\/oct-x failed: forbidden/);
    expect(enableOrRecordCalls()).toEqual([]);
  });
});

describe('every storefront write happens before the plugin is enabled (E2E B1)', () => {
  /** The calls in order: storefront ConfigMap writes, the beforeEnable step, the Console patch. */
  let order: string[];
  beforeEach(() => {
    order = [];
    vi.mocked(k8sCreate).mockReset();
    vi.mocked(k8sGet).mockReset();
    vi.mocked(k8sPatch).mockReset();
    vi.mocked(k8sUpdate).mockReset();
    vi.mocked(k8sCreate).mockImplementation((async ({ data }: { data: unknown }) => data) as never);
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      if (model.kind === 'Console') return { metadata: { name, resourceVersion: '1' }, spec: { plugins: [] } };
      if (name === 'community-tools-cache') return { metadata: { name }, data: { 'stats.json': '{}', 'installed.json': '{}' } };
      if (model.kind === 'Namespace') return { metadata: { name } };
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    }) as never);
    vi.mocked(k8sPatch).mockImplementation((async ({ model, data }: { model: { kind: string }; data: { path: string }[] }) => {
      order.push(model.kind === 'Console' ? 'enable plugin' : `write ${data.map((d) => d.path).join(',')}`);
      return {};
    }) as never);
  });

  it('counts the download, records the version and runs beforeEnable first, then enables', async () => {
    const r = await addExtension(TOOL, { version: '2.0.0', openshift: '4.22' }, '4.22', {
      reviewedYaml: YAML,
      beforeEnable: async () => {
        order.push('save external tool');
      },
    });
    expect(r.warnings).toEqual([]);
    expect(order).toEqual(['write /data/stats.json', 'write /data/installed.json', 'save external tool', 'enable plugin']);
  });

  it('a failed beforeEnable (the external save) enables nothing; a failed apply runs no beforeEnable', async () => {
    await expect(
      addExtension(TOOL, undefined, '4.22', { reviewedYaml: YAML, beforeEnable: () => Promise.reject(new Error('save failed')) }),
    ).rejects.toThrow('save failed');
    expect(order).not.toContain('enable plugin');

    vi.mocked(k8sCreate).mockRejectedValue(Object.assign(new Error('forbidden'), { json: { code: 403 } }));
    const beforeEnable = vi.fn(async () => undefined);
    await expect(addExtension(TOOL, undefined, '4.22', { reviewedYaml: YAML, beforeEnable })).rejects.toThrow(/forbidden/);
    expect(beforeEnable).not.toHaveBeenCalled();
  });

  it('removing an external tool writes the external catalog before disabling its plugin', async () => {
    const external = { ...TOOL, spec: { ...TOOL.spec, source: 'external' as const, validatedOn: ['4.22'] } };
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      if (model.kind === 'Console') return { metadata: { name, resourceVersion: '1' }, spec: { plugins: ['oct-x'] } };
      if (name === 'community-tools-external') return { metadata: { name }, data: { 'tools.yaml': toCommunityYaml([external]) } };
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    }) as never);
    await removeExternalTool('oct-x');
    expect(order).toEqual(['write /data/tools.yaml', 'enable plugin']); // the Console patch (here: disable)
  });

  it('puts the external tool back when disabling its plugin fails, or says how to clean up', async () => {
    const external = { ...TOOL, spec: { ...TOOL.spec, source: 'external' as const, validatedOn: ['4.22'] } };
    const writes: string[] = [];
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      if (model.kind === 'Console') return { metadata: { name, resourceVersion: '1' }, spec: { plugins: ['oct-x'] } };
      if (name === 'community-tools-external') return { metadata: { name }, data: { 'tools.yaml': toCommunityYaml([external]) } };
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    }) as never);
    vi.mocked(k8sPatch).mockImplementation((async ({ model, data }: { model: { kind: string }; data: { value: string }[] }) => {
      if (model.kind === 'Console') throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      writes.push(data[0].value.includes('oct-x') ? 'restore' : 'remove');
      return {};
    }) as never);
    await expect(removeExternalTool('oct-x')).rejects.toThrow(/^Could not disable console plugin oct-x: forbidden\. X stays in the external catalog; try again\.$/);
    expect(writes).toEqual(['remove', 'restore']);

    // The restore fails too: say how to clean up by hand.
    vi.mocked(k8sPatch).mockImplementation((async ({ model, data }: { model: { kind: string }; data: { value: string }[] }) => {
      if (model.kind === 'Console' || data[0].value.includes('oct-x')) throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      return {};
    }) as never);
    await expect(removeExternalTool('oct-x')).rejects.toThrow(/remove oct-x from spec\.plugins of consoles\.operator\.openshift\.io\/cluster/);
  });

  it('bookkeeping that fails is a warning and still enables the plugin', async () => {
    vi.mocked(k8sPatch).mockImplementation((async ({ model }: { model: { kind: string } }) => {
      if (model.kind !== 'Console') throw Object.assign(new Error('forbidden'), { json: { code: 403 } });
      order.push('enable plugin');
      return {};
    }) as never);
    const r = await addExtension(TOOL, { version: '2.0.0', openshift: '4.22' }, '4.22', { reviewedYaml: YAML });
    expect(order).toEqual(['enable plugin']);
    expect(r.warnings).toEqual([
      "The download wasn't counted: forbidden",
      "The installed version wasn't recorded (ConfigMap community-tools-cache): forbidden",
    ]);
  });
});


describe('the CRDs the review showed as adopted are the only unlabelled ones applied (from 1.9.1)', () => {
  const SOS_TOOL = { ...TOOL, metadata: { name: 'oct-shift-on-shift-virt' }, spec: { ...TOOL.spec, consolePlugin: 'oct-shift-on-shift-virt' } } as CommunityTool;
  const CRD_YAML = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: nestedclusters.octools.io, labels: { app.kubernetes.io/part-of: oct-shift-on-shift-virt } }
spec: { group: octools.io, names: { kind: NestedCluster, plural: nestedclusters }, scope: Namespaced, versions: [{ name: v1, served: true, storage: true }] }
`;
  beforeEach(() => {
    vi.mocked(k8sCreate).mockReset();
    vi.mocked(k8sGet).mockReset();
    vi.mocked(k8sPatch).mockReset();
    vi.mocked(k8sUpdate).mockReset();
    vi.mocked(k8sCreate).mockImplementation((async ({ data }: { data: { kind: string; metadata: { name: string } } }) => {
      if (data.kind === 'CustomResourceDefinition') throw exists('customresourcedefinitions/nestedclusters.octools.io');
      return data;
    }) as never);
    vi.mocked(k8sGet).mockImplementation((async ({ model, name }: { model: { kind: string }; name: string }) => {
      if (model.kind === 'CustomResourceDefinition') {
        return { kind: 'CustomResourceDefinition', metadata: { name, uid: 'uid-1', resourceVersion: '2', labels: { 'app.kubernetes.io/part-of': 'oct-shift-on-shift-virt' } }, spec: { group: 'octools.io' } };
      }
      if (model.kind === 'Console') return { metadata: { name, resourceVersion: '1' }, spec: { plugins: [] } };
      throw Object.assign(new Error('not found'), { json: { code: 404 } });
    }) as never);
    vi.mocked(k8sUpdate).mockImplementation((async ({ data }: { data: unknown }) => data) as never);
    vi.mocked(k8sPatch).mockImplementation((async () => ({})) as never);
  });

  it('refuses an unlabelled CRD the review did not list, and adopts one it did', async () => {
    await expect(addExtension(SOS_TOOL, undefined, '4.22', { reviewedYaml: CRD_YAML, action: 'update' })).rejects.toThrow(
      /^CustomResourceDefinition\/nestedclusters\.octools\.io already exists and isn't labelled as this tool's\..* Nothing was applied\.$/,
    );
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
    expect(enableOrRecordCalls()).toEqual([]);

    await addExtension(SOS_TOOL, undefined, '4.22', { reviewedYaml: CRD_YAML, action: 'update', adoptCrds: ['nestedclusters.octools.io'] });
    const written = vi.mocked(k8sUpdate).mock.calls.map(([o]) => (o as { data: { kind: string; metadata: { labels: Record<string, string> } } }).data);
    expect(written.find((d) => d.kind === 'CustomResourceDefinition')?.metadata.labels['communitytools.io/extension']).toBe('oct-shift-on-shift-virt');
  });

  it('adopts nothing for another tool id, whatever adoptCrds says', async () => {
    await expect(
      addExtension(TOOL, undefined, '4.22', { reviewedYaml: CRD_YAML.replace(/part-of: oct-shift-on-shift-virt/, 'part-of: oct-x'), action: 'update', adoptCrds: ['nestedclusters.octools.io'] }),
    ).rejects.toThrow(/isn't labelled as this tool's/);
    expect(vi.mocked(k8sUpdate)).not.toHaveBeenCalled();
  });
});
