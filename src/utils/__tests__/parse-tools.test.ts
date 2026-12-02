import { describe, expect, it } from 'vitest';
import { CommunityTool, openshiftList, pickToolVersion, ToolVersion } from '../catalog-types';
import { mergePublicIntoTool } from '../parse-tools';

const RAW = 'https://raw.githubusercontent.com/openshift-community-tools/oct-storefront';
const tool = (name: string, versions: ToolVersion[]): CommunityTool => ({
  apiVersion: 'communitytools.io/v1alpha1',
  kind: 'CommunityTool',
  metadata: { name },
  spec: { displayName: name, description: '', category: 'management', source: 'community', consolePlugin: name, validatedOn: [], versions },
});
const row = (version: string, minor: string, extra: Partial<ToolVersion> = {}): ToolVersion => ({
  version,
  channel: 'stable',
  openshift: [minor],
  image: `quay.io/x/img:${version}-ocp${minor}`,
  ...extra,
});

describe('mergePublicIntoTool: the storefront installs itself from its release tag', () => {
  const bundled = tool('oct-storefront', [
    row('1.6.3', '4.21', { gitRef: 'v1.6.3', deployURL: `${RAW}/v1.6.3/deploy/upgrade.yaml` }),
    row('1.6.3', '4.22', { gitRef: 'v1.6.3', deployURL: `${RAW}/v1.6.3/deploy/upgrade.yaml` }),
  ]);

  it('keeps the bundled tag URL when a public row for the same version points at main', () => {
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-storefront',
      versions: [{ version: '1.6.3', openshift: ['4.21', '4.22'], gitRef: 'v1.6.3', deployURL: `${RAW}/main/deploy/upgrade.yaml` }],
    });
    expect(merged.spec.versions?.map((v) => v.deployURL)).toEqual([`${RAW}/v1.6.3/deploy/upgrade.yaml`]);
  });

  it('takes the public URL for a storefront version the bundle does not have', () => {
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-storefront',
      versions: [{ version: '1.7.0', openshift: '4.22', gitRef: 'v1.7.0', deployURL: `${RAW}/v1.7.0/deploy/upgrade.yaml` }],
    });
    expect(merged.spec.versions?.find((v) => v.version === '1.7.0')?.deployURL).toBe(`${RAW}/v1.7.0/deploy/upgrade.yaml`);
  });

  it('drops public storefront rows that would install from a branch, not their own tag', () => {
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-storefront',
      versions: [
        { version: '1.4.5', openshift: '4.22', gitRef: 'v1.4.5', deployURL: `${RAW}/main/deploy/upgrade.yaml` },
        { version: '1.4.4', openshift: '4.22', gitRef: 'v1.4.4' },
        { version: '1.7.0', openshift: '4.22', gitRef: 'v1.7.0', deployURL: `${RAW}/v1.7.0/deploy/upgrade.yaml` },
      ],
    });
    expect(Array.from(new Set(merged.spec.versions?.map((v) => v.version))).sort()).toEqual(['1.6.3', '1.7.0']);
  });

  it('lets a public deployURL win for every other tool', () => {
    const other = tool('oct-x', [row('1.0.0', '4.22', { deployURL: 'https://example.com/bundled.yaml' })]);
    const merged = mergePublicIntoTool(other, { id: 'oct-x', versions: [{ version: '1.0.0', openshift: '4.22', deployURL: 'https://example.com/public.yaml' }] });
    expect(merged.spec.versions?.map((v) => v.deployURL)).toEqual(['https://example.com/public.yaml']);
  });
});

describe('mergePublicIntoTool: public rows never remove bundled versions', () => {
  const versions = (t: CommunityTool) => t.spec.versions?.map((v) => `${v.version} ${openshiftList(v).join(',')} ${v.image}`);

  it('keeps the bundle version when the public catalog lags it, so Add can still install it', () => {
    const bundled = tool('oct-sos', [row('0.6.0', '4.22'), row('0.7.0', '4.21'), row('0.7.0', '4.22')]);
    const merged = mergePublicIntoTool(bundled, { id: 'oct-sos', versions: [{ version: '0.6.0', openshift: ['4.21', '4.22'], image: 'quay.io/x/img:0.6.0' }] });
    expect(versions(merged)).toEqual([
      '0.6.0 4.21,4.22 quay.io/x/img:0.6.0',
      '0.7.0 4.21 quay.io/x/img:0.7.0-ocp4.21',
      '0.7.0 4.22 quay.io/x/img:0.7.0-ocp4.22',
    ]);
    expect(pickToolVersion(merged.spec, '4.22').version?.version).toBe('0.7.0');
  });

  it('replaces the bundled rows a public row covers, per version and OpenShift minor', () => {
    const bundled = tool('oct-x', [row('1.0.0', '4.21'), row('1.0.0', '4.22'), { ...row('1.1.0', '4.21'), openshift: ['4.21', '4.22'] }]);
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-x',
      versions: [
        { version: '1.0.0', openshift: ['4.21', '4.22'], image: 'quay.io/x/public:1.0.0' },
        { version: '1.1.0', openshift: '4.22', image: 'quay.io/x/public:1.1.0' },
      ],
    });
    expect(versions(merged)).toEqual([
      '1.0.0 4.21,4.22 quay.io/x/public:1.0.0',
      '1.1.0 4.22 quay.io/x/public:1.1.0',
      '1.1.0 4.21 quay.io/x/img:1.1.0-ocp4.21',
    ]);
  });

  it('a public row with an OpenShift range covers the bundled rows of that version in the range', () => {
    const bundled = tool('oct-x', [row('1.0.0', '4.20'), row('1.0.0', '4.21'), row('1.0.0', '4.22')]);
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-x',
      versions: [{ version: '1.0.0', openshift: [], minOpenShift: '4.21', image: 'quay.io/x/public:1.0.0' }],
    });
    // The public row lists no minors (hence the empty middle field); 4.20 is outside its range.
    expect(versions(merged)).toEqual(['1.0.0  quay.io/x/public:1.0.0', '1.0.0 4.20 quay.io/x/img:1.0.0-ocp4.20']);
  });
});
