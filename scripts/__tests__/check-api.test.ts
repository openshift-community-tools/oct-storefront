/** scripts/check-api.ts against fixture API responses (no network). */
import { describe, expect, it } from 'vitest';
import type { CommunityTool } from '../../src/utils/catalog-types';
import { apiProblems } from '../check-api';

const Q = 'quay.io/openshift-community-tools/oct-x';
const URL = `https://raw.githubusercontent.com/openshift-community-tools/oct-x/${'c'.repeat(40)}/deploy/bundle.yaml`;
const row = (minor: string, extra = {}) => ({ version: '1.3.0', openshift: minor, image: `${Q}:1.3.0-ocp${minor}`, deployURL: URL, minStorefront: '1.7.0', ...extra });
const TOOLS = [{ metadata: { name: 'oct-x' }, spec: { displayName: 'X', consolePlugin: 'oct-x', versions: [row('4.21'), row('4.22')] } }] as unknown as CommunityTool[];
/** The API's shape: one row per version, minors merged, one image. */
const api = (r: Record<string, unknown> = {}, id = 'oct-x') => ({
  extensions: [{ id, versions: [{ version: '1.3.0', openshift: ['4.21', '4.22'], image: `${Q}:1.3.0-ocp4.21`, deployUrl: URL, minStorefront: '1.7.0', ...r }] }],
});

describe('apiProblems', () => {
  it('accepts the API serving the catalog rows (minors merged under one image)', () => {
    expect(apiProblems(TOOLS, api())).toEqual([]);
    expect(apiProblems(TOOLS, { extensions: [] })).toEqual([]);
  });

  it('refuses tools and versions the catalog does not list', () => {
    expect(apiProblems(TOOLS, api({}, 'oct-y'))).toEqual(["oct-y: the API serves a tool the catalog doesn't have"]);
    expect(apiProblems(TOOLS, api({ version: '1.3.1' }))).toEqual([
      "oct-x 1.3.1: the API serves a version the catalog doesn't list (delete the API row, or add the version)",
    ]);
  });

  it('refuses a deployUrl, a plugin image or a minor the catalog does not have, and a dropped minStorefront', () => {
    const moved = URL.replace('c'.repeat(40), 'd'.repeat(40));
    expect(apiProblems(TOOLS, api({ deployUrl: moved }))).toEqual([`oct-x 1.3.0: the API's deployUrl ${moved} is not the catalog's (${URL})`]);
    expect(apiProblems(TOOLS, api({ image: 'quay.io/someone/oct-x:1.3.0-ocp4.21' }))[0]).toContain('on OpenShift 4.21 the API\'s row runs quay.io/someone/oct-x:1.3.0-ocp4.21');
    expect(apiProblems(TOOLS, api({ openshift: ['4.20'] }))).toEqual(["oct-x 1.3.0: the API lists OpenShift 4.20, which the catalog doesn't for this version"]);
    expect(apiProblems(TOOLS, api({ minStorefront: undefined }))).toEqual(["oct-x 1.3.0: the API's minStorefront (none) is not the catalog's 1.7.0"]);
  });

  it('compares a row without a usable minor against every catalog minor', () => {
    for (const openshift of [[], undefined]) {
      expect(apiProblems(TOOLS, api({ openshift }))).toEqual([]);
      expect(apiProblems(TOOLS, api({ openshift, image: 'quay.io/someone/oct-x:1.3.0-ocp4.21' }))).toEqual([
        "oct-x 1.3.0: on OpenShift 4.21 the API's row runs quay.io/someone/oct-x:1.3.0-ocp4.21, the catalog's " + `${Q}:1.3.0-ocp4.21`,
        "oct-x 1.3.0: on OpenShift 4.22 the API's row runs quay.io/someone/oct-x:1.3.0-ocp4.22, the catalog's " + `${Q}:1.3.0-ocp4.22`,
      ]);
    }
  });

  it('fails on a response that is not a catalog', () => {
    expect(apiProblems(TOOLS, { error: 'rate limited' })).toEqual(['the API response has no extensions list']);
  });
});
