/**
 * Module-owned rows (a module's own bundle at deployURL, pinned by deploySHA256) may be
 * compiled into the storefront's catalog because the storefront verifies the sha itself
 * (card P1-E, from storefront 1.8.0): a compiled row counts as the bundled catalog's, so its
 * review no longer always shows, and only the sha check holds it to the reviewed bytes.
 * These guards check what the code does, not what its source says: resolveDeployYaml must
 * refuse bytes that don't match and return matching bytes unchanged, and every compiled
 * module row must carry its sha. Storefront 1.7.0 had neither, and compiled no module rows.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@openshift-console/dynamic-plugin-sdk', () => ({
  k8sCreate: vi.fn(),
  k8sDelete: vi.fn(),
  k8sGet: vi.fn(),
  k8sListItems: vi.fn(),
  k8sPatch: vi.fn(),
  k8sUpdate: vi.fn(),
}));
vi.mock('../public-catalog', () => ({ fetchDeployYaml: vi.fn(), fetchPublicCatalog: vi.fn(), postPublicDownload: vi.fn(), postPublicRating: vi.fn() }));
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

import { resolveDeployYaml } from '../catalog-actions';
import { CommunityTool } from '../catalog-types';
import { parseToolList } from '../parse-tools';
import { fetchDeployYaml } from '../public-catalog';

const SRC = join(__dirname, '..', '..');
const MODULE_URL = /^https:\/\/raw\.githubusercontent\.com\/openshift-community-tools\/(?!oct-storefront\/)[^/]+\//i;

describe('module-owned rows and the storefront sha check (P1-E)', () => {
  it('resolveDeployYaml checks deploySHA256 (required from storefront 1.8.0): wrong bytes are refused, matching bytes returned unchanged', async () => {
    // Not a catalog tool, and not in the stream's canonical YAML form, so a re-serialized copy would differ.
    const bundle = "# a module bundle\napiVersion: v1\nkind: Namespace\nmetadata: { name: 'oct-guard' }\n";
    const url = `https://raw.githubusercontent.com/openshift-community-tools/oct-guard/${'c'.repeat(40)}/deploy/bundle.yaml`;
    const row = { version: '1.0.0', openshift: '4.22', image: 'quay.io/openshift-community-tools/oct-guard:1.0.0-ocp4.22', deployURL: url, deploySHA256: createHash('sha256').update(bundle).digest('hex') };
    const tool = {
      apiVersion: 'communitytools.io/v1alpha1',
      kind: 'CommunityTool',
      metadata: { name: 'oct-guard' },
      spec: { displayName: 'Guard', description: '', category: 'management', source: 'community', consolePlugin: 'oct-guard', validatedOn: [], versions: [row] },
    } as CommunityTool;

    vi.mocked(fetchDeployYaml).mockResolvedValue({ ok: true, yaml: bundle });
    expect((await resolveDeployYaml(tool, row, '4.22')).yaml).toBe(bundle);
    vi.mocked(fetchDeployYaml).mockResolvedValue({ ok: true, yaml: `${bundle}# changed\n` });
    await expect(resolveDeployYaml(tool, row, '4.22')).rejects.toThrow(/isn't the reviewed file/);
  });

  it('every module row compiled into the catalog is pinned by deploySHA256 (a compiled row counts as reviewed)', () => {
    const tools = parseToolList(readFileSync(join(SRC, '..', 'catalog', 'community.yaml'), 'utf8'), 'community');
    const unpinned = tools.flatMap((t) =>
      (t.spec.versions || [])
        .filter((v) => MODULE_URL.test(v.deployURL || '') && !/^[0-9a-f]{64}$/.test(v.deploySHA256 || ''))
        .map((v) => `${t.metadata.name} ${v.version}`),
    );
    expect(unpinned).toEqual([]);
  });
});
