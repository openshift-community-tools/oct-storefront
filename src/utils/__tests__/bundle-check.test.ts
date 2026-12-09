import { readdirSync, readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { bundleBlocker, bundleHasCompanions, bundlePluginImage, bundleVersion, pluginContainerImage, semverFromImage, storefrontBlocker } from '../bundle-check';
import { CommunityTool, compatibleSemvers, findVersionForSemver, STOREFRONT_VERSION, ToolVersion } from '../catalog-types';
import { parseToolList } from '../parse-tools';

describe('semverFromImage', () => {
  it('reads the semver from an -ocp tag', () => {
    expect(semverFromImage('quay.io/org/oct-x:1.2.3-ocp4.22')).toBe('1.2.3');
    expect(semverFromImage('quay.io/org/oct-x:v1.2.3')).toBe('1.2.3');
  });
  it('keeps working for digest-pinned references that still carry the tag', () => {
    expect(semverFromImage('quay.io/org/oct-x:1.2.3-ocp4.22@sha256:' + 'a'.repeat(64))).toBe('1.2.3');
  });
  it('returns undefined when there is no usable tag', () => {
    expect(semverFromImage('quay.io/org/oct-x@sha256:' + 'b'.repeat(64))).toBeUndefined();
    expect(semverFromImage('quay.io/org/oct-x')).toBeUndefined();
    expect(semverFromImage('quay.io/org/oct-x:latest')).toBeUndefined();
    expect(semverFromImage('registry:5000/oct-x')).toBeUndefined();
  });
});

const deployment = (name: string, image: string) => `---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  template:
    spec:
      containers:
        - name: ${name === 'oct-x' ? 'plugin' : 'main'}
          image: ${image}
`;
const crd = `---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: things.example.io
`;
const pluginOnly = deployment('oct-x', 'quay.io/org/oct-x:1.2.0-ocp4.22');
const withCompanion = pluginOnly + deployment('oct-x-backend', 'quay.io/org/oct-x-backend:3.0.0');
const withCrd = pluginOnly + crd;

describe('bundlePluginImage', () => {
  it("is the plugin Deployment's plugin container, whatever else the bundle runs", () => {
    expect(bundlePluginImage(withCompanion, 'oct-x')).toBe('quay.io/org/oct-x:1.2.0-ocp4.22');
    expect(bundlePluginImage(withCompanion, 'oct-y')).toBe('');
  });
});

describe('bundleBlocker', () => {
  it('lets plugin-only tools install any version, older or newer', () => {
    expect(bundleHasCompanions(pluginOnly, 'oct-x')).toBe(false);
    for (const v of ['1.1.0', '1.2.0', '1.3.0']) expect(bundleBlocker('X', 'oct-x', pluginOnly, v)).toBe('');
  });

  it('installs the bundle version of a tool with companions', () => {
    expect(bundleBlocker('X', 'oct-x', withCompanion, '1.2.0')).toBe('');
    expect(bundleBlocker('X', 'oct-x', withCrd, '1.2.0')).toBe('');
    expect(bundleBlocker('X', 'oct-x', withCompanion, '1.2.0+build.5')).toBe('');
  });

  it('refuses a newer version: the storefront needs updating first', () => {
    for (const bundle of [withCompanion, withCrd]) {
      expect(bundleBlocker('X', 'oct-x', bundle, '1.3.0')).toBe(
        'X 1.3.0 needs a newer Community Tools Storefront: this one only has the 1.2.0 manifests. Update the storefront first.',
      );
    }
  });

  it('refuses an older version, which would mix versions (finding F-01)', () => {
    for (const bundle of [withCompanion, withCrd]) {
      expect(bundleBlocker('X', 'oct-x', bundle, '1.1.0')).toBe(
        "X 1.1.0 can't be installed by this storefront: it only has the 1.2.0 manifests, and installing another version would mix versions.",
      );
    }
    expect(bundleBlocker('X', 'oct-x', withCompanion, '1.2.0-rc.1')).toContain("can't be installed");
  });

  it('does not block when the version or the bundle version is unknown', () => {
    expect(bundleBlocker('X', 'oct-x', withCompanion, undefined)).toBe('');
    expect(bundleBlocker('X', 'oct-x', withCompanion.replace('1.2.0-ocp4.22', 'latest'), '1.1.0')).toBe('');
  });
});

/**
 * What a tool with companions needs from the catalog: the newest row that installs from
 * the bundled file is the bundle's version (rows with their own deployURL or deployYAML,
 * such as module-owned releases, don't install from it, and the file stays frozen), and
 * the newest row overall installs on this storefront (as installBlocker in
 * catalog-actions.ts decides: minStorefront, then its own manifest or the bundle).
 */
function bundledToolProblems(tool: CommunityTool, yaml: string): string[] {
  const { displayName, consolePlugin } = tool.spec;
  const ownManifest = (v: ToolVersion) => Boolean(v.deployYAML?.trim() || v.deployURL);
  const newestOf = (rows: ToolVersion[]) => compatibleSemvers({ ...tool.spec, versions: rows }, '')[0];
  const problems: string[] = [];
  const fromBundle = newestOf((tool.spec.versions || []).filter((v) => !ownManifest(v)));
  if (fromBundle !== bundleVersion(yaml, consolePlugin)) {
    problems.push(`newest row without its own manifest is ${fromBundle}, the bundle is ${bundleVersion(yaml, consolePlugin)}`);
  }
  const newest = newestOf(tool.spec.versions || []);
  const row = findVersionForSemver(tool.spec, newest, '');
  const blocker =
    storefrontBlocker(displayName, STOREFRONT_VERSION, row?.minStorefront) ||
    (row && ownManifest(row) ? '' : bundleBlocker(displayName, consolePlugin, yaml, newest));
  if (blocker) problems.push(blocker);
  return problems;
}

describe('bundled catalog', () => {
  const catalogDir = new URL('../../../catalog/', import.meta.url);
  const tools = parseToolList(readFileSync(new URL('community.yaml', catalogDir), 'utf8'), 'community');

  it("offers the bundle's version as the newest bundled row of every tool with companions, and the newest row installs", () => {
    let checked = 0;
    for (const file of readdirSync(new URL('deploy/', catalogDir)).filter((f) => f.endsWith('.yaml'))) {
      const id = file.replace(/\.yaml$/, '');
      const tool = tools.find((t) => t.metadata.name === id);
      const yaml = readFileSync(new URL(`deploy/${file}`, catalogDir), 'utf8');
      if (!tool || !bundleHasCompanions(yaml, tool.spec.consolePlugin)) continue;
      expect({ id, problems: bundledToolProblems(tool, yaml) }).toEqual({ id, problems: [] });
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });

  describe('a tool with companions that moved to module-owned releases', () => {
    const row = (version: string, extra: Partial<ToolVersion> = {}): ToolVersion => ({
      version,
      openshift: ['4.21', '4.22'],
      image: `quay.io/org/oct-x:${version}-ocp4.22`,
      ...extra,
    });
    const own = { deployURL: 'https://raw.githubusercontent.com/openshift-community-tools/oct-x/v1.3.0/deploy/bundle.yaml', minStorefront: '1.7.0' };
    const tool = (versions: ToolVersion[]) =>
      ({ metadata: { name: 'oct-x' }, spec: { displayName: 'X', consolePlugin: 'oct-x', versions } }) as unknown as CommunityTool;

    it('is valid with a newer module-owned row above the frozen bundle', () => {
      expect(bundledToolProblems(tool([row('1.3.0', own), row('1.2.0'), row('1.1.0')]), withCompanion)).toEqual([]);
    });

    it('still catches a bundled file that is behind its newest bundled row', () => {
      expect(bundledToolProblems(tool([row('1.3.0'), row('1.2.0')]), withCompanion)).toEqual([
        'newest row without its own manifest is 1.3.0, the bundle is 1.2.0',
        'X 1.3.0 needs a newer Community Tools Storefront: this one only has the 1.2.0 manifests. Update the storefront first.',
      ]);
    });

    it('catches a newest row this storefront is too old for', () => {
      expect(bundledToolProblems(tool([row('1.3.0', { ...own, minStorefront: '99.0.0' }), row('1.2.0')]), withCompanion)).toEqual([
        `X needs storefront 99.0.0 or newer (this is ${STOREFRONT_VERSION}). Update the storefront first.`,
      ]);
    });
  });
});

describe('pluginContainerImage (a packaged upstream project\'s plugin)', () => {
  const dep = (name: string, containers: string) =>
    `---\napiVersion: apps/v1\nkind: Deployment\nmetadata: { name: ${name} }\nspec: { template: { spec: { containers: [${containers}] } } }\n`;
  it('is the container named plugin in the one Deployment named after the plugin', () => {
    expect(pluginContainerImage(dep('chronos', '{ name: plugin, image: "docker.io/u/p:v1" }, { name: x, image: "docker.io/u/x:v1" }'), 'chronos')).toBe('docker.io/u/p:v1');
  });
  it('is empty without a container named plugin (no fallback), or when it is ambiguous', () => {
    expect(pluginContainerImage(dep('chronos', '{ name: console, image: "docker.io/u/p:v1" }'), 'chronos')).toBe('');
    expect(pluginContainerImage(dep('chronos', '{ name: plugin, image: a:1 }') + dep('chronos', '{ name: plugin, image: b:1 }'), 'chronos')).toBe('');
    expect(pluginContainerImage(dep('chronos', '{ name: plugin, image: a:1 }, { name: plugin, image: b:1 }'), 'chronos')).toBe('');
    expect(pluginContainerImage(dep('other', '{ name: plugin, image: a:1 }'), 'chronos')).toBe('');
  });
});
