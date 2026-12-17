/** scripts/check-api.ts against fixture API responses (no network). */
import { describe, expect, it } from 'vitest';
import type { CommunityTool } from '../../src/utils/catalog-types';
import { API_CONSOLE_PLUGIN_SINCE, API_SHA_SINCE, API_UPSTREAM_SINCE, apiProblems } from '../check-api';

const Q = 'quay.io/openshift-community-tools/oct-x';
const URL = `https://raw.githubusercontent.com/openshift-community-tools/oct-x/${'c'.repeat(40)}/deploy/bundle.yaml`;
const row = (minor: string, extra = {}) => ({ version: '1.3.0', openshift: minor, image: `${Q}:1.3.0-ocp${minor}`, deployURL: URL, minStorefront: '1.7.0', ...extra });
const TOOLS = [{ metadata: { name: 'oct-x' }, spec: { displayName: 'X', consolePlugin: 'oct-x', versions: [row('4.21'), row('4.22')] } }] as unknown as CommunityTool[];
/** The API's shape: one row per version, minors merged, one image; consolePlugin as every worker serves it for a tool named after its plugin. */
const api = (r: Record<string, unknown> = {}, id = 'oct-x') => ({
  extensions: [{ id, consolePlugin: id, versions: [{ version: '1.3.0', openshift: ['4.21', '4.22'], image: `${Q}:1.3.0-ocp4.21`, deployUrl: URL, minStorefront: '1.7.0', ...r }] }],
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

  describe('deploySHA256 (checked by storefront 1.8)', () => {
    const SHA = 'a'.repeat(64);
    const PINNED = [{ metadata: { name: 'oct-x' }, spec: { displayName: 'X', consolePlugin: 'oct-x', versions: [row('4.21', { deploySHA256: SHA }), row('4.22', { deploySHA256: SHA })] } }] as unknown as CommunityTool[];

    it("accepts the catalog's sha, in either spelling", () => {
      expect(apiProblems(PINNED, api({ deploySHA256: SHA }), { apiVersion: API_SHA_SINCE })).toEqual([]);
      expect(apiProblems(PINNED, api({ deploySha256: SHA.toUpperCase() }), { apiVersion: API_SHA_SINCE })).toEqual([]);
      expect(apiProblems(TOOLS, api({ deploySHA256: null }), { apiVersion: API_SHA_SINCE })).toEqual([]);
    });

    it('refuses another sha, a sha the catalog has none for, and a sha without a URL, whatever the API version', () => {
      const other = 'b'.repeat(64);
      expect(apiProblems(PINNED, api({ deploySHA256: other }))).toEqual([`oct-x 1.3.0: the API's deploySHA256 ${other} is not the catalog's (${SHA})`]);
      expect(apiProblems(TOOLS, api({ deploySHA256: other }))).toEqual([`oct-x 1.3.0: the API's deploySHA256 ${other} is not the catalog's (none)`]);
      expect(apiProblems(PINNED, api({ deployUrl: null, deploySHA256: SHA }))).toEqual(['oct-x 1.3.0: the API serves a deploySHA256 without a deployUrl']);
    });

    const missing = "oct-x 1.3.0: the API serves the deployUrl without the catalog's deploySHA256 (re-seed the tool)";

    it('a missing sha is only a note while /health says the API is older than 1.4.0', () => {
      const notes: string[] = [];
      expect(apiProblems(PINNED, api(), { apiVersion: '1.3.0', notes })).toEqual([]);
      expect(notes).toEqual([`${missing}; accepted while the API is older than 1.4.0 (1.3.0)`]);
    });

    it('fails from API 1.4.0, when the version is unknown, or when any API row carries a sha (schema v7)', () => {
      expect(apiProblems(PINNED, api(), { apiVersion: '1.4.0' })).toEqual([missing]);
      expect(apiProblems(PINNED, api(), { apiVersion: '1.10.2' })).toEqual([missing]);
      expect(apiProblems(PINNED, api())).toEqual([missing]);
      expect(apiProblems(PINNED, api(), { apiVersion: '' })).toEqual([missing]);
      const other = { id: 'oct-y', consolePlugin: 'oct-y', versions: [{ version: '1.0.0', deployUrl: URL, deploySHA256: SHA }] };
      const tools = [...PINNED, { metadata: { name: 'oct-y' }, spec: { displayName: 'Y', consolePlugin: 'oct-y', versions: [{ version: '1.0.0', openshift: '4.22', deployURL: URL, deploySHA256: SHA }] } }] as unknown as CommunityTool[];
      const notes: string[] = [];
      expect(apiProblems(tools, { extensions: [...api().extensions, other] }, { apiVersion: '1.3.0', notes })).toEqual([missing]);
      expect(notes).toEqual([]);
    });
  });

  describe('spec.upstream (a packaged upstream project)', () => {
    const UP = { git: 'https://github.com/upstream-org/project', author: 'Jane Doe', issues: 'https://github.com/upstream-org/project/issues' };
    const UPSTREAM = [{ ...TOOLS[0], spec: { ...TOOLS[0].spec, upstream: UP } }] as unknown as CommunityTool[];
    const withUp = (upstream: unknown) => ({ extensions: [{ ...api().extensions[0], upstream }] });

    it("accepts the catalog's value, and none on both sides", () => {
      expect(apiProblems(UPSTREAM, withUp(UP), { apiVersion: API_UPSTREAM_SINCE })).toEqual([]);
      expect(apiProblems(TOOLS, api(), { apiVersion: API_UPSTREAM_SINCE })).toEqual([]);
    });

    it('refuses another value, one the catalog lacks, and one the storefront would drop', () => {
      expect(apiProblems(UPSTREAM, withUp({ ...UP, issues: 'https://example.com/issues' }))).toEqual([
        `oct-x: the API's spec.upstream (Jane Doe, ${UP.git}, https://example.com/issues) is not the catalog's (Jane Doe, ${UP.git}, ${UP.issues})`,
      ]);
      expect(apiProblems(TOOLS, withUp(UP))).toEqual([`oct-x: the API serves a spec.upstream the catalog doesn't have (Jane Doe, ${UP.git}, ${UP.issues})`]);
      expect(apiProblems(UPSTREAM, withUp({ ...UP, git: 'javascript:alert(1)' }))).toEqual([
        'oct-x: the API serves a spec.upstream the storefront would drop (not https URLs and an author)',
      ]);
    });

    it('a missing value is a note before API 1.5.0, and fails from it or when the version is unknown', () => {
      const missing = "oct-x: the API doesn't serve the catalog's spec.upstream (re-seed the tool)";
      const notes: string[] = [];
      expect(apiProblems(UPSTREAM, api(), { apiVersion: '1.4.0', notes })).toEqual([]);
      expect(notes).toEqual([`${missing}; accepted while the API is older than 1.5.0 (1.4.0)`]);
      expect(apiProblems(UPSTREAM, api(), { apiVersion: '1.5.0' })).toEqual([missing]);
      expect(apiProblems(UPSTREAM, api())).toEqual([missing]);
    });
  });

  describe('spec.consolePlugin (the plugin name storefronts create and enable)', () => {
    /** A tool whose plugin is not named after it, as oct-resource-relationships (plugin resource-relationships). */
    const NAMED = [{ ...TOOLS[0], spec: { ...TOOLS[0].spec, consolePlugin: 'x-plugin' } }] as unknown as CommunityTool[];
    const withPlugin = (consolePlugin: unknown) => ({ extensions: [{ ...api().extensions[0], consolePlugin }] });
    const wrong = "oct-x: the API's consolePlugin oct-x is not the catalog's x-plugin (storefronts would create and enable the wrong plugin; re-seed the tool)";

    it("accepts the catalog's name, and the id for a tool that sets none", () => {
      expect(apiProblems(NAMED, withPlugin('x-plugin'), { apiVersion: API_CONSOLE_PLUGIN_SINCE })).toEqual([]);
      expect(apiProblems(TOOLS, api(), { apiVersion: API_CONSOLE_PLUGIN_SINCE })).toEqual([]);
      const unset = [{ ...TOOLS[0], spec: { ...TOOLS[0].spec, consolePlugin: '' } }] as unknown as CommunityTool[];
      expect(apiProblems(unset, api(), { apiVersion: API_CONSOLE_PLUGIN_SINCE })).toEqual([]);
      expect(apiProblems(unset, withPlugin('x-plugin'), { apiVersion: API_CONSOLE_PLUGIN_SINCE })).toEqual([
        "oct-x: the API's consolePlugin x-plugin is not the catalog's oct-x (storefronts would create and enable the wrong plugin; re-seed the tool)",
      ]);
    });

    it('a different or missing name is a note before API 1.6.0 (older workers serve the id)', () => {
      const notes: string[] = [];
      expect(apiProblems(NAMED, api(), { apiVersion: '1.5.0', notes })).toEqual([]);
      expect(apiProblems(NAMED, withPlugin(undefined), { apiVersion: '1.5.0', notes })).toEqual([]);
      expect(notes).toEqual([
        `${wrong}; accepted while the API is older than 1.6.0 (1.5.0)`,
        'oct-x: the API serves no consolePlugin, the catalog\'s is x-plugin (re-seed the tool); accepted while the API is older than 1.6.0 (1.5.0)',
      ]);
    });

    it('fails from API 1.6.0, when the version is unknown, or when any extension serves a name other than its id', () => {
      expect(apiProblems(NAMED, api(), { apiVersion: '1.6.0' })).toEqual([wrong]);
      expect(apiProblems(NAMED, api(), { apiVersion: '1.10.0' })).toEqual([wrong]);
      expect(apiProblems(NAMED, api())).toEqual([wrong]);
      expect(apiProblems(NAMED, withPlugin(null), { apiVersion: '1.6.0' })).toEqual(["oct-x: the API serves no consolePlugin, the catalog's is x-plugin (re-seed the tool)"]);
      expect(apiProblems(NAMED, withPlugin('X-Plugin'), { apiVersion: '1.6.0' })).toEqual([
        "oct-x: the API's consolePlugin X-Plugin is not the catalog's x-plugin (storefronts would create and enable the wrong plugin; re-seed the tool)",
      ]);
      // Another tool served under its own plugin name proves the API carries the field.
      const tools = [...NAMED, { metadata: { name: 'oct-y' }, spec: { displayName: 'Y', consolePlugin: 'y-plugin', versions: [{ version: '1.0.0', openshift: '4.22', image: `${Q}:1.0.0-ocp4.22` }] } }] as unknown as CommunityTool[];
      const other = { id: 'oct-y', consolePlugin: 'y-plugin', versions: [{ version: '1.0.0', openshift: ['4.22'], image: `${Q}:1.0.0-ocp4.22` }] };
      const notes: string[] = [];
      expect(apiProblems(tools, { extensions: [...api().extensions, other] }, { apiVersion: '1.5.0', notes })).toEqual([wrong]);
      expect(notes).toEqual([]);
    });
  });

  it('fails on a response that is not a catalog', () => {
    expect(apiProblems(TOOLS, { error: 'rate limited' })).toEqual(['the API response has no extensions list']);
  });

  describe('spec.git (the tile links "Report an issue" there)', () => {
    const GIT = 'https://github.com/openshift-community-tools/oct-x';
    const tools = [{ ...TOOLS[0], spec: { ...TOOLS[0].spec, git: GIT } }] as unknown as CommunityTool[];
    const withGit = (git: unknown) => ({ extensions: [{ ...api().extensions[0], git }] });

    it("passes when the API serves the catalog's repository", () => {
      expect(apiProblems(tools, withGit(GIT), { apiVersion: '1.6.0' })).toEqual([]);
    });

    it('fails when the API serves another repository, or none', () => {
      expect(apiProblems(tools, withGit('https://github.com/someone/else'), { apiVersion: '1.6.0' })).toEqual([
        `oct-x: the API's git https://github.com/someone/else is not the catalog's ${GIT} (tiles would open issues there; re-seed the tool)`,
      ]);
      expect(apiProblems(tools, withGit(undefined), { apiVersion: '1.6.0' })[0]).toMatch(/the API's git \(none\) is not the catalog's/);
    });

    it('checks nothing when the catalog sets no spec.git', () => {
      expect(apiProblems(TOOLS, withGit('https://github.com/someone/else'), { apiVersion: '1.6.0' })).toEqual([]);
    });
  });
});
