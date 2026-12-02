import { readdirSync, readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { bundleBlocker, bundleHasCompanions, bundleVersion, semverFromImage } from '../bundle-check';
import { compatibleSemvers } from '../catalog-types';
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

describe('bundled catalog', () => {
  const catalogDir = new URL('../../../catalog/', import.meta.url);
  const tools = parseToolList(readFileSync(new URL('community.yaml', catalogDir), 'utf8'), 'community');

  it("offers the bundle's version as the newest row of every tool with companions", () => {
    let checked = 0;
    for (const file of readdirSync(new URL('deploy/', catalogDir)).filter((f) => f.endsWith('.yaml'))) {
      const id = file.replace(/\.yaml$/, '');
      const tool = tools.find((t) => t.metadata.name === id);
      const yaml = readFileSync(new URL(`deploy/${file}`, catalogDir), 'utf8');
      if (!tool || !bundleHasCompanions(yaml, tool.spec.consolePlugin)) continue;
      const newest = compatibleSemvers(tool.spec, '')[0];
      expect({ id, newest }).toEqual({ id, newest: bundleVersion(yaml, tool.spec.consolePlugin) });
      expect(bundleBlocker(tool.spec.displayName, tool.spec.consolePlugin, yaml, newest)).toBe('');
      checked += 1;
    }
    expect(checked).toBeGreaterThan(0);
  });
});
