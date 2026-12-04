/**
 * scripts/module-bundle.ts with fixtures only: fetches, tag lookups and registry lookups
 * are injected, so nothing here touches the network.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkModuleBundle, checkModuleImages, gitTagLookup, MAX_BUNDLE_BYTES, memo, moduleURLParts, readModuleURL, splitImage, TagLookup } from '../module-bundle';

const sha = (t: string | Buffer) => createHash('sha256').update(t).digest('hex');
const COMMIT = 'c'.repeat(40);
const GIT = 'https://github.com/openshift-community-tools/oct-x';
const URL = `https://raw.githubusercontent.com/openshift-community-tools/oct-x/${COMMIT}/deploy/bundle.yaml`;
const D = (c: string) => `sha256:${c.repeat(64)}`;
const Q = 'quay.io/openshift-community-tools';
const PLUGIN = `${Q}/oct-x:1.3.0-ocp4.22@${D('a')}`;
const RUNNER = `${Q}/oct-x-runner:1.3.0-ocp4.22@${D('b')}`;

const bundle = (opts: { plugin?: string; runner?: string; preserve?: string; extra?: string; head?: string } = {}) => `${opts.head ?? '# generated'}
apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec:
  template:
    spec:
      containers:
        - name: plugin
          image: ${opts.plugin ?? PLUGIN}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: runner
  namespace: oct-x
  annotations: { communitytools.io/preserve-env: "${opts.preserve ?? 'AUTH_MODE'}" }
spec:
  template:
    spec:
      initContainers:
        - name: init
          image: ${opts.runner ?? RUNNER}
      containers:
        - name: runner
          image: ${opts.runner ?? RUNNER}
          env:
            - { name: AUTH_MODE, value: enforce }
${opts.extra ?? ''}`;
const TEXT = bundle();
const ROW = { version: '1.3.0', gitRef: 'v1.3.0', deploySHA256: sha(TEXT) };
const serve = (body: string | Buffer) => () => Buffer.from(body);
const tagAt = (commit?: string, branch = false): TagLookup => () => ({ commit, branch });
const OK = { fetch: serve(TEXT), tags: tagAt(COMMIT) };

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

describe('readModuleURL', () => {
  it("returns the file when its tag names the URL's commit and its bytes match deploySHA256", () => {
    expect(readModuleURL(URL, ROW, GIT, OK)).toEqual({ repo: 'oct-x', ref: COMMIT, path: 'deploy/bundle.yaml', text: TEXT, local: false });
    expect(readModuleURL(URL, ROW, `${GIT}.git`, OK)).toHaveProperty('text', TEXT);
  });

  it('is an error when the bytes differ, the tag names another commit, or a branch has the tag name', () => {
    const r = readModuleURL(URL, ROW, GIT, { ...OK, fetch: serve(`${TEXT}# changed\n`) });
    expect((r as { error: string }).error).toContain(`but the row's deploySHA256 is ${ROW.deploySHA256}`);
    expect(readModuleURL(URL, ROW, GIT, { ...OK, tags: tagAt('d'.repeat(40)) })).toEqual({
      error: `tag v1.3.0 of openshift-community-tools/oct-x names commit ${'d'.repeat(40)}, but the row's deployURL is at ${COMMIT}`,
    });
    expect(readModuleURL(URL, ROW, GIT, { ...OK, tags: tagAt(COMMIT, true) })).toEqual({
      error: 'openshift-community-tools/oct-x has a branch named v1.3.0; delete it (a release tag\'s name must not also be a branch)',
    });
  });

  it('leaves rows it cannot check to the caller (unchecked: fails --strict)', () => {
    const other = (u: string, row: Record<string, string | undefined> = ROW, git = GIT) => readModuleURL(u, row, git, OK);
    expect(other(URL.replace(COMMIT, 'v1.3.0'))).toEqual({
      reason: 'URL ref v1.3.0 is not a commit (module rows point at the 40-hex commit their v<version> tag names)',
    });
    expect(other(URL.replace(COMMIT, 'main'))).toHaveProperty('reason');
    expect(other(URL, { ...ROW, gitRef: 'main' })).toEqual({ reason: "gitRef main is not the row's release tag v1.3.0" });
    expect(other(URL, { ...ROW, version: '1.3.1' })).toEqual({ reason: "gitRef v1.3.0 is not the row's release tag v1.3.1" });
    expect(other(URL, ROW, 'https://github.com/openshift-community-tools/oct-y')).toEqual({
      reason: "URL repository oct-x is not the tool's spec.git repository oct-y",
    });
    expect(other(URL, ROW, 'https://gitlab.com/openshift-community-tools/oct-x')).toHaveProperty('reason');
    expect(other(URL.replace('openshift-community-tools', 'someone-else'))).toHaveProperty('reason');
    for (const repo of ['oct-storefront', 'OCT-Storefront']) {
      expect(other(URL.replace('/oct-x/', `/${repo}/`), ROW, `https://github.com/openshift-community-tools/${repo}`)).toEqual({
        reason: 'not a file in an openshift-community-tools module repository',
      });
    }
    expect(other(URL.replace('https://', 'http://'))).toHaveProperty('reason');
    expect(other(URL.replace('deploy/bundle.yaml', 'deploy/../../x.yaml'))).toEqual({ reason: 'path leaves the repository' });
    expect(other(URL.replace('/oct-x/', '/./'))).toEqual({ reason: 'path leaves the repository' });
    expect(other(`${URL}?token=x`)).toEqual({ reason: 'path leaves the repository' });
    for (const deploySHA256 of [undefined, '', 'ABC', ROW.deploySHA256.toUpperCase()]) {
      expect(other(URL, { ...ROW, deploySHA256 })).toEqual({ reason: 'no deploySHA256 (64 lowercase hex characters) pins the file' });
    }
  });

  it('treats a tag not pushed yet, a failed lookup and a failed fetch as unchecked, never as a pass', () => {
    const fail = (stderr: string) => () => {
      throw Object.assign(new Error('Command failed'), { stderr: Buffer.from(`${stderr}\n`) });
    };
    expect(readModuleURL(URL, ROW, GIT, { ...OK, tags: tagAt(undefined) })).toEqual({
      reason: 'openshift-community-tools/oct-x has no tag v1.3.0 (push it before the catalog pull request)',
    });
    expect(readModuleURL(URL, ROW, GIT, { ...OK, tags: fail('fatal: unable to access') })).toEqual({
      reason: "can't list the tags of openshift-community-tools/oct-x: fatal: unable to access",
    });
    expect(readModuleURL(URL, ROW, GIT, { ...OK, fetch: fail('curl: (6) Could not resolve host') })).toEqual({
      reason: 'fetch failed: curl: (6) Could not resolve host',
    });
  });

  it('refuses a file clusters could not use: over 2 MiB, or not UTF-8', () => {
    const big = Buffer.alloc(MAX_BUNDLE_BYTES + 1, 'a');
    expect(readModuleURL(URL, { ...ROW, deploySHA256: sha(big) }, GIT, { ...OK, fetch: serve(big) })).toHaveProperty('error');
    const latin1 = Buffer.from([0x6b, 0x69, 0x6e, 0x64, 0x3a, 0xe9, 0x0a]);
    expect(readModuleURL(URL, { ...ROW, deploySHA256: sha(latin1) }, GIT, { ...OK, fetch: serve(latin1) })).toEqual({ error: `${URL} is not valid UTF-8` });
  });

  it('reads <cacheDir>/<sha256>.yaml instead, without the tag lookup, only when its bytes match', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oct-bundles-'));
    dirs.push(dir);
    const offline = { fetch: () => Buffer.from(''), tags: tagAt(undefined), cacheDir: dir };
    expect(readModuleURL(URL, ROW, GIT, offline)).toHaveProperty('reason');
    writeFileSync(join(dir, `${ROW.deploySHA256}.yaml`), `${TEXT}# tampered\n`);
    expect(readModuleURL(URL, ROW, GIT, offline)).toHaveProperty('reason');
    writeFileSync(join(dir, `${ROW.deploySHA256}.yaml`), TEXT);
    expect(readModuleURL(URL, ROW, GIT, offline)).toEqual({ repo: 'oct-x', ref: COMMIT, path: 'deploy/bundle.yaml', text: TEXT, local: true });
  });
});

describe('checkModuleBundle', () => {
  it('refuses a Namespace with a platform or storefront name: a module never creates or owns one', () => {
    for (const ns of ['openshift-storage', 'kube-system', 'default', 'oct-storefront']) {
      expect(checkModuleBundle(`${TEXT}\n---\napiVersion: v1\nkind: Namespace\nmetadata: { name: ${ns} }\n`, '1.7.0')).toEqual([
        `Namespace ${ns} is the platform's or the storefront's: a module never creates or owns one (use its own namespace)`,
      ]);
    }
  });
  it('passes a pinned bundle for storefront 1.7.0 or newer', () => {
    expect(checkModuleBundle(TEXT, '1.7.0')).toEqual([]);
    expect(checkModuleBundle(TEXT, '1.8.2')).toEqual([]);
  });

  it('needs minStorefront 1.7.0 (D6), and refuses a --preview bundle', () => {
    for (const min of [undefined, '1.6.3']) {
      expect(checkModuleBundle(TEXT, min)).toEqual([
        'module-owned rows need versions[].minStorefront: "1.7.0" or newer (the first storefront that converges a whole bundle on Update)',
      ]);
    }
    expect(checkModuleBundle(bundle({ head: '# PREVIEW, not a release bundle: generated by ...' }), '1.7.0')).toEqual([
      'a --preview bundle is not a release bundle (render it again without --preview)',
    ]);
  });

  it('refuses images not pinned as registry/repo:tag@sha256, in containers and init containers', () => {
    for (const runner of [`${Q}/oct-x-runner:1.3.0-ocp4.22`, `${Q}/oct-x-runner@${D('b')}`, `${Q}/oct-x-runner:latest`]) {
      expect(checkModuleBundle(bundle({ runner }), '1.7.0')).toEqual([
        `Deployment/runner: image ${runner} is not pinned as repo:tag@sha256:<digest> (render the bundle with scripts/render-module-bundle.sh)`,
      ]);
    }
    const noRegistry = `openshift-community-tools/oct-x-runner:1.3.0-ocp4.22@${D('b')}`;
    expect(checkModuleBundle(bundle({ runner: noRegistry }), '1.7.0')).toEqual([
      `Deployment/runner: image ${noRegistry} doesn't name its registry (write quay.io/..., docker.io/...)`,
    ]);
  });

  it('refuses image triggers, which would replace the pinned images', () => {
    const trigger = TEXT.replace('metadata: { name: oct-x, namespace: oct-x }', 'metadata: { name: oct-x, namespace: oct-x, annotations: { image.openshift.io/triggers: "[]" } }');
    expect(checkModuleBundle(trigger, '1.7.0')).toEqual(['Deployment/oct-x: has image.openshift.io/triggers, which would replace the pinned images']);
  });

  it('refuses kinds the storefront cannot apply (also names on Object.prototype), and kinds newer than minStorefront', () => {
    for (const kind of ['SecurityContextConstraints', 'constructor', '__proto__']) {
      const extra = `---\napiVersion: v1\nkind: ${kind}\nmetadata: { name: x }\n`;
      expect(checkModuleBundle(bundle({ extra }), '1.7.0')).toEqual([`kind ${kind} is not one the storefront can apply (KIND_MODELS in src/utils/k8s-models.ts)`]);
    }
    const np = '---\napiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: { name: x, namespace: oct-x }\nspec: {}\n';
    expect(checkModuleBundle(bundle({ extra: np }), '1.7.0')).toEqual([]);
    expect(checkModuleBundle(bundle({ extra: np }), '1.5.0')).toContain('kind NetworkPolicy needs versions[].minStorefront: "1.6.0" or newer');
  });

  it('refuses AUTH_MODE an update would undo: not in preserve-env, or from a ConfigMap the bundle resets', () => {
    expect(checkModuleBundle(bundle({ preserve: 'HTTP_PROXY' }), '1.7.0')).toEqual([
      "Deployment/runner: sets AUTH_MODE but doesn't list it in communitytools.io/preserve-env (an update would undo an admin's auth mode)",
    ]);
    expect(checkModuleBundle(bundle({ preserve: 'HTTP_PROXY, AUTH_MODE' }), '1.7.0')).toEqual([]);
    const fromConfigMap =
      bundle().replace('          env:\n            - { name: AUTH_MODE, value: enforce }\n', '          envFrom:\n            - configMapRef: { name: settings }\n') +
      '---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: settings, namespace: oct-x }\ndata: { AUTH_MODE: enforce }\n';
    expect(checkModuleBundle(fromConfigMap, '1.7.0')).toEqual([
      'Deployment/runner: takes AUTH_MODE from ConfigMap/settings, whose keys an update resets; set it as an env var listed in communitytools.io/preserve-env',
    ]);
  });
});

describe('checkModuleImages', () => {
  const registry = (tags: Record<string, string>) => (ref: string) => {
    if (!Object.prototype.hasOwnProperty.call(tags, ref)) throw new Error(`manifest unknown: ${ref}`);
    return tags[ref];
  };
  const PUBLISHED = {
    [`${Q}/oct-x:1.3.0-ocp4.21`]: D('a'),
    [`${Q}/oct-x:1.3.0-ocp4.22`]: D('a'),
    [`${Q}/oct-x-runner:1.3.0-ocp4.22`]: D('b'),
  };
  const row = (minor: string, extra = {}) => ({ version: '1.3.0', openshift: [minor], image: `${Q}/oct-x:1.3.0-ocp${minor}`, ...extra });

  it('passes when every tag still has its pinned digest and the plugin storefront 1.7 runs is the bundle\'s build', () => {
    expect(checkModuleImages(TEXT, 'oct-x', row('4.21'), registry(PUBLISHED))).toEqual({ errors: [], unchecked: [] });
    expect(checkModuleImages(TEXT, 'oct-x', row('4.22'), registry(PUBLISHED))).toEqual({ errors: [], unchecked: [] });
  });

  it('checks the tag storefront 1.7 rewrites the row image to on each minor, not the image as written', () => {
    // A bare tag is rewritten to <version>-ocp<minor>: that tag must be the row's image.
    const r = checkModuleImages(TEXT, 'oct-x', row('4.21', { image: `${Q}/oct-x:latest` }), registry({ ...PUBLISHED, [`${Q}/oct-x:latest`]: D('a') }));
    expect(r.errors).toEqual([`on OpenShift 4.21 storefront 1.7 runs ${Q}/oct-x:1.3.0-ocp4.21, not the row's image ${Q}/oct-x:latest: write the image as that tag`]);
    const both = checkModuleImages(TEXT, 'oct-x', row('4.21', { openshift: ['4.21', '4.22'] }), registry(PUBLISHED));
    expect(both.errors).toEqual([`on OpenShift 4.22 storefront 1.7 runs ${Q}/oct-x:1.3.0-ocp4.22, not the row's image ${Q}/oct-x:1.3.0-ocp4.21: write the image as that tag`]);
  });

  it("is an error when the row's tag is another build, or the bundle's plugin another version", () => {
    const r = checkModuleImages(TEXT, 'oct-x', row('4.21'), registry({ ...PUBLISHED, [`${Q}/oct-x:1.3.0-ocp4.21`]: D('c') }));
    expect(r.errors).toEqual([
      `the row's image ${Q}/oct-x:1.3.0-ocp4.21 resolves to ${D('c')}, but the bundle pins the plugin at ${D('a')} (storefront 1.7 runs the row's tag)`,
    ]);
    const older = bundle({ plugin: `${Q}/oct-x:1.2.0-ocp4.22@${D('a')}` });
    expect(checkModuleImages(older, 'oct-x', row('4.21'), registry({ ...PUBLISHED, [`${Q}/oct-x:1.2.0-ocp4.22`]: D('a') })).errors).toEqual([
      `the bundle's plugin image ${Q}/oct-x:1.2.0-ocp4.22@${D('a')} is not version 1.3.0`,
    ]);
  });

  it('is an error when a pinned tag was overwritten', () => {
    const r = checkModuleImages(TEXT, 'oct-x', row('4.21'), registry({ ...PUBLISHED, [`${Q}/oct-x-runner:1.3.0-ocp4.22`]: D('d') }));
    expect(r.errors).toEqual([`${Q}/oct-x-runner:1.3.0-ocp4.22 now resolves to ${D('d')}, not the pinned ${D('b')} (a published tag was overwritten)`]);
  });

  it('leaves images it cannot resolve unchecked (not public, missing, no network)', () => {
    const { [`${Q}/oct-x:1.3.0-ocp4.21`]: _, ...missing } = PUBLISHED;
    const r = checkModuleImages(TEXT, 'oct-x', row('4.21'), registry(missing));
    expect(r.errors).toEqual([]);
    expect(r.unchecked).toEqual([
      `can't resolve ${Q}/oct-x:1.3.0-ocp4.21 without credentials (manifest unknown: ${Q}/oct-x:1.3.0-ocp4.21); every image must be a public tag`,
    ]);
  });

  it("is an error when the row's image is not the plugin, or the bundle has no pinned plugin", () => {
    expect(checkModuleImages(TEXT, 'oct-x', row('4.21', { image: `${Q}/oct-y:1.3.0-ocp4.21` }), registry(PUBLISHED)).errors).toEqual([
      `the row's image ${Q}/oct-y:1.3.0-ocp4.21 is not the bundle's plugin image ${Q}/oct-x`,
    ]);
    expect(checkModuleImages(TEXT, 'oct-x', row('4.21', { image: undefined }), registry(PUBLISHED)).errors[0]).toContain('the row has no image');
    expect(checkModuleImages(TEXT, 'oct-other', row('4.21'), registry(PUBLISHED)).errors[0]).toContain('no pinned plugin image');
  });
});

describe('helpers', () => {
  it('splitImage keeps a registry port out of the tag', () => {
    expect(splitImage(PLUGIN)).toEqual({ repo: `${Q}/oct-x`, tag: '1.3.0-ocp4.22', digest: D('a') });
    expect(splitImage('registry:5000/x')).toEqual({ repo: 'registry:5000/x', digest: undefined });
  });

  it('moduleURLParts names org module files only (the storefront in any case is not one)', () => {
    expect(moduleURLParts(URL)).toEqual({ repo: 'oct-x', ref: COMMIT, path: 'deploy/bundle.yaml' });
    expect(moduleURLParts(URL.replace('/oct-x/', '/Oct-Storefront/'))).toBeUndefined();
    expect(moduleURLParts('https://example.com/x.yaml')).toBeUndefined();
  });

  it('memo asks once per input, failures included', () => {
    let calls = 0;
    const r = memo((ref: string) => {
      calls += 1;
      if (ref === 'bad') throw new Error('no');
      return D('a');
    });
    expect([r('good'), r('good')]).toEqual([D('a'), D('a')]);
    expect(() => r('bad')).toThrow('no');
    expect(() => r('bad')).toThrow('no');
    expect(calls).toBe(2);
  });
});

describe('gitTagLookup (the real git ls-remote, offline)', () => {
  // github.com/openshift-community-tools/<repo> is rewritten to a local bare repository
  // (url.<dir>/.insteadOf through GIT_CONFIG_COUNT), so the real command runs offline.
  it('names the commit a tag points at (annotated or lightweight) and sees a branch with its name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oct-ls-remote-'));
    dirs.push(dir);
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    const work = join(dir, 'work');
    git('init', '-q', work);
    git('-C', work, 'commit', '-q', '--allow-empty', '-m', 'one');
    const one = git('-C', work, 'rev-parse', 'HEAD');
    git('-C', work, 'commit', '-q', '--allow-empty', '-m', 'two');
    const two = git('-C', work, 'rev-parse', 'HEAD');
    git('-C', work, 'tag', '-a', 'v1.0.0', '-m', 'annotated', one);
    git('-C', work, 'tag', 'v1.1.0', two);
    git('-C', work, 'branch', 'v1.1.0', two);
    git('clone', '-q', '--bare', work, join(dir, 'oct-x'));
    const saved = { ...process.env };
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${dir}/.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/openshift-community-tools/',
    });
    try {
      expect(gitTagLookup('oct-x', 'v1.0.0')).toEqual({ commit: one, branch: false });
      expect(gitTagLookup('oct-x', 'v1.1.0')).toEqual({ commit: two, branch: true });
      expect(gitTagLookup('oct-x', 'v1.2.0')).toEqual({ commit: undefined, branch: false });
      expect(gitTagLookup('oct-x', 'v1.0')).toEqual({ commit: undefined, branch: false });
      expect(() => gitTagLookup('oct-missing', 'v1.0.0')).toThrow();
    } finally {
      for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});
