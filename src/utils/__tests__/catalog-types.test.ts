import { describe, expect, it } from 'vitest';
import { CommunityTool, CommunityToolSpec, compareMinorsDesc, imageForRow, compareSemver, compatibleSemvers, pickAvailableUpdate, pickToolVersion, ToolVersion, upstreamRole } from '../catalog-types';

describe('upstreamRole: what spec.upstream means for one row', () => {
  const upstream = { git: 'https://github.com/jane/project', author: 'Jane Doe', issues: 'https://github.com/jane/project/issues' };
  const tool = (spec: Partial<CommunityToolSpec> = {}): CommunityTool => ({
    apiVersion: 'communitytools.io/v1alpha1',
    kind: 'CommunityTool',
    metadata: { name: 'oct-x' },
    spec: { displayName: 'X', description: '', category: 'management', source: 'community', consolePlugin: 'oct-x', validatedOn: [], versions: [], upstream, ...spec },
  });
  const row = (extra: Partial<ToolVersion> = {}): ToolVersion => ({ version: '1.0.0', openshift: '4.22', image: 'quay.io/jane/oct-x:1.0.0-ocp4.22', ...extra });

  it('a row that brings its own manifest is a packaged upstream project; a plugin-only row only credits the author', () => {
    expect(upstreamRole(tool(), row({ deployURL: 'https://raw.githubusercontent.com/o/r/c/deploy/bundle.yaml', deploySHA256: 'a'.repeat(64) }))).toBe('packaged');
    expect(upstreamRole(tool(), row({ deployYAML: 'apiVersion: v1' }))).toBe('packaged');
    expect(upstreamRole(tool({ deployURL: 'https://raw.githubusercontent.com/o/r/c/deploy/bundle.yaml' }), row())).toBe('packaged');
    expect(upstreamRole(tool(), row())).toBe('credit');
    expect(upstreamRole(tool(), row({ deployYAML: '  ' }))).toBe('credit');
    expect(upstreamRole(tool(), undefined)).toBe('credit');
  });

  it('is nothing without spec.upstream', () => {
    expect(upstreamRole(tool({ upstream: undefined }), row({ deployYAML: 'apiVersion: v1' }))).toBeUndefined();
  });
});

describe('compareSemver (finding F-17)', () => {
  it('orders releases by major, minor and patch', () => {
    expect(compareSemver('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareSemver('1.2.3', 'v1.2.3')).toBe(0);
    expect(compareSemver('0.9.0', '1.0.0')).toBeLessThan(0);
  });

  it('puts a pre-release before its release', () => {
    expect(compareSemver('1.2.0-rc.1', '1.2.0')).toBeLessThan(0);
    expect(compareSemver('1.2.0', '1.2.0-rc.1')).toBeGreaterThan(0);
    expect(compareSemver('1.2.0-rc.1', '1.1.9')).toBeGreaterThan(0);
  });

  it('follows the SemVer 2.0 pre-release precedence example', () => {
    const ordered = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(compareSemver(ordered[i], ordered[i + 1]), `${ordered[i]} < ${ordered[i + 1]}`).toBeLessThan(0);
      expect(compareSemver(ordered[i + 1], ordered[i]), `${ordered[i + 1]} > ${ordered[i]}`).toBeGreaterThan(0);
    }
    expect([...ordered].reverse().sort(compareSemver)).toEqual(ordered);
  });

  it('ignores build metadata', () => {
    expect(compareSemver('1.2.0+build.7', '1.2.0')).toBe(0);
    expect(compareSemver('1.2.0-rc.1+abc', '1.2.0-rc.1+def')).toBe(0);
    expect(compareSemver('1.2.0-rc.1+abc', '1.2.0')).toBeLessThan(0);
  });

  it('treats a string that is not a semver as 0.0.0', () => {
    expect(compareSemver('', '0.0.0')).toBe(0);
    expect(compareSemver('latest', '0.0.1')).toBeLessThan(0);
  });
});

const spec = (versions: string[]): CommunityToolSpec =>
  ({
    displayName: 'X',
    category: 'management',
    consolePlugin: 'oct-x',
    versions: versions.map((version) => ({
      version,
      channel: 'stable',
      openshift: ['4.22'],
      image: `quay.io/org/oct-x:${version}-ocp4.22`,
    })),
  }) as CommunityToolSpec;

describe('version picking with pre-releases', () => {
  const tool = spec(['1.1.0', '1.2.0-rc.1', '1.2.0', '1.2.0-beta.2']);

  it('sorts the version picker newest first, releases above their pre-releases', () => {
    expect(compatibleSemvers(tool, '4.22')).toEqual(['1.2.0', '1.2.0-rc.1', '1.2.0-beta.2', '1.1.0']);
  });

  it('defaults Add to the release, not a pre-release of it', () => {
    expect(pickToolVersion(tool, '4.22').version?.version).toBe('1.2.0');
  });

  it('offers the release as an update to its pre-release, and nothing past it', () => {
    expect(pickAvailableUpdate(tool, '1.2.0-rc.1', '4.22')?.version).toBe('1.2.0');
    expect(pickAvailableUpdate(tool, '1.2.0', '4.22')).toBeUndefined();
    expect(pickAvailableUpdate(tool, '1.1.0', '4.22')?.version).toBe('1.2.0');
  });
});

describe('compareMinorsDesc (the hub filter lists the catalog minors newest first)', () => {
  it('sorts by major, then minor, numerically', () => {
    expect(['4.21', '5.0', '4.9', '4.22', '5.1'].sort(compareMinorsDesc)).toEqual(['5.1', '5.0', '4.22', '4.21', '4.9']);
  });
});

describe('imageForRow: what a plugin-only row installs', () => {
  const row = (image: string, openshift: string[]) => ({ version: '1.0.9', channel: 'stable', openshift, image }) as ToolVersion;
  const PIN = `quay.io/example/pinned:v1.0.9@sha256:${'a'.repeat(64)}`;

  it('installs a pinned image exactly as written, on every minor the row lists (the pinned-image standard)', () => {
    for (const minor of ['4.22', '5.0', '4.21', '']) expect(imageForRow(row(PIN, ['4.22', '5.0']), minor)).toBe(PIN);
  });

  it('rewrites an unpinned tag to <version>-ocp<minor> for the cluster', () => {
    expect(imageForRow(row('quay.io/example/tool:1.0.9-ocp4.22', ['4.22', '5.0']), '5.0')).toBe('quay.io/example/tool:1.0.9-ocp5.0');
  });
});

