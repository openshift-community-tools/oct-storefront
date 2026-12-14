/**
 * scripts/render-module-bundle.sh in a throwaway module repository, with a stub `skopeo`
 * first on PATH serving fixture manifests (no network). Needs git and python3 with PyYAML,
 * like the script.
 */
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// These tests run synchronous subprocesses, which block this worker's event loop. Yield one turn
// after each test so Vitest's progress messages are answered; otherwise a long file can exceed
// its 60 s RPC timeout on a slow CI runner ("Timeout calling onTaskUpdate").
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const ROOT = join(__dirname, '..', '..');
const Q = 'quay.io/openshift-community-tools';
const sha = (t: string | Buffer) => createHash('sha256').update(t).digest('hex');
/** One build per release: every minor's tag serves the same manifest (D7). */
const manifestOf = (ref: string) => `{"manifest":"${ref.replace(/-ocp\d+\.\d+$/, '')}"}`;
const digestOf = (ref: string) => `sha256:${sha(manifestOf(ref))}`;
const MINORS = ['4.21', '4.22', '5.0'];
const PUBLISHED = ['oct-x:1.3.0', 'oct-x-runner:1.3.0'].flatMap((r) => MINORS.map((m) => `${Q}/${r}-ocp${m}`));

const NAMESPACE = 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: oct-x\n';
const deployment = (plugin: string, runner: string) => `---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: oct-x
  namespace: oct-x
spec:
  template:
    spec:
      containers:
        - name: plugin
          image: ${plugin}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: runner
  namespace: oct-x
  annotations:
    communitytools.io/preserve-env: "AUTH_MODE"
spec:
  template:
    spec:
      containers:
        - name: runner
          # the backend
          image: "${runner}"  # quoted, with a comment
          env:
            - name: AUTH_MODE
              value: enforce
`;

const STUB = `#!/bin/sh
for a; do last=$a; done
f="$STUB_DIR/$(printf %s "\${last#docker://}" | tr '/:@' '___')"
[ -f "$f" ] || { echo "stub: manifest unknown for $last" >&2; exit 1; }
cat "$f"
`;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

type Opts = { plugin?: string; runner?: string; registry?: Record<string, string>; tag?: string; dirty?: boolean };

/** A storefront copy holding the script, a module checkout with deploy/ committed, and a stub registry. */
function setup(opts: Opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'oct-render-'));
  dirs.push(base);
  const sf = join(base, 'storefront');
  const mod = join(base, 'module');
  const stub = join(base, 'stub');
  cpSync(join(ROOT, 'scripts', 'render-module-bundle.sh'), join(sf, 'scripts', 'render-module-bundle.sh'));
  // The kind map the rows' minStorefront comes from (the script refuses to guess without it).
  cpSync(join(ROOT, 'src', 'utils', 'k8s-models.ts'), join(sf, 'src', 'utils', 'k8s-models.ts'));
  mkdirSync(join(mod, 'deploy'), { recursive: true });
  mkdirSync(join(stub, 'bin'), { recursive: true });
  writeFileSync(join(stub, 'bin', 'skopeo'), STUB);
  chmodSync(join(stub, 'bin', 'skopeo'), 0o755);
  const registry = opts.registry ?? Object.fromEntries(PUBLISHED.map((r) => [r, manifestOf(r)]));
  for (const [ref, body] of Object.entries(registry)) writeFileSync(join(stub, ref.replace(/[/:@]/g, '_')), body);

  writeFileSync(join(mod, 'deploy', 'namespace.yaml'), NAMESPACE);
  writeFileSync(join(mod, 'deploy', 'deployment.yaml'), deployment(opts.plugin ?? `${Q}/oct-x:1.3.0-ocp4.22`, opts.runner ?? `${Q}/oct-x-runner:1.3.0-ocp4.22`));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', mod, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'module');
  if (opts.tag) git('tag', opts.tag);
  if (opts.dirty) writeFileSync(join(mod, 'deploy', 'namespace.yaml'), `${NAMESPACE}# edited\n`);

  /** The script with these arguments, then these manifests (default: deploy/namespace.yaml deploy/deployment.yaml), from `cwd`. */
  const runWith = (sources: string[], extra: string[] = [], cwd = mod) => {
    const r = spawnSync('bash', [join(sf, 'scripts', 'render-module-bundle.sh'), '--tool', 'oct-x', '--version', '1.3.0', ...extra, ...sources], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${join(stub, 'bin')}:${process.env.PATH}`, STUB_DIR: stub },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const run = (...extra: string[]) => runWith(['deploy/namespace.yaml', 'deploy/deployment.yaml'], extra);
  /** Commits the rendered bundle alone, as a release does; returns the commit. */
  const commitBundle = () => {
    git('add', 'deploy/bundle.yaml');
    git('commit', '-q', '-m', 'bundle');
    return execFileSync('git', ['-C', mod, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  };
  return { base, sf, mod, git, run, runWith, commitBundle, bundle: () => readFileSync(join(mod, 'deploy', 'bundle.yaml')) };
}

const ROWS_URL = (commit: string) => `https://raw.githubusercontent.com/openshift-community-tools/oct-x/${commit}/deploy/bundle.yaml`;

describe('render-module-bundle.sh', () => {
  it('joins the manifests, pins every image by digest, and prints the sha256; the rows once the bundle is committed', () => {
    const { sf, run, bundle, commitBundle } = setup();
    const r = run();
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const text = bundle().toString();
    expect(text.split('\n')[0]).toBe(
      '# Generated by oct-storefront scripts/render-module-bundle.sh for oct-x 1.3.0 from deploy/namespace.yaml, deploy/deployment.yaml. Do not edit: images are pinned by digest.',
    );
    expect(text).toContain(`${NAMESPACE}---\napiVersion: apps/v1`);
    expect(text).toContain(`          image: ${Q}/oct-x:1.3.0-ocp4.22@${digestOf(`${Q}/oct-x:1.3.0-ocp4.22`)}\n`);
    expect(text).toContain(`          # the backend\n          image: "${Q}/oct-x-runner:1.3.0-ocp4.22@${digestOf(`${Q}/oct-x-runner:1.3.0-ocp4.22`)}"  # quoted, with a comment\n`);
    const s = sha(bundle());
    expect(r.out).toContain(`sha256: ${s}\n`);
    expect(r.out).toContain('Commit it as deploy/bundle.yaml, alone, and run this again: the catalog rows point at that commit.');
    expect(r.out).not.toContain('deployURL');
    // For security-check --local-bundles in the storefront checkout.
    expect(readFileSync(join(sf, '.cache', 'oct-bundles', `${s}.yaml`))).toEqual(bundle());

    const commit = commitBundle();
    const rows = run();
    expect(rows.code).toBe(0);
    for (const m of MINORS) {
      expect(rows.out).toContain(
        `    - version: "1.3.0"\n      channel: stable\n      openshift: ["${m}"]\n      image: ${Q}/oct-x:1.3.0-ocp${m}\n` +
          `      gitRef: v1.3.0\n      deployURL: ${ROWS_URL(commit)}\n      deploySHA256: "${s}"\n      minStorefront: "1.7.0"\n`,
      );
    }
    expect(rows.out).toContain(`Tag v1.3.0 on ${commit} (annotated) and push the tag`);
  });

  it('gives byte-identical output when run again, however the manifest paths are typed or wherever it runs', () => {
    const { mod, run, runWith, bundle } = setup();
    expect(run().code).toBe(0);
    const first = bundle();
    expect(run().code).toBe(0);
    expect(bundle()).toEqual(first);
    expect(runWith(['./deploy/namespace.yaml', join(mod, 'deploy', 'deployment.yaml')]).code).toBe(0);
    expect(bundle()).toEqual(first);
    // --out (default deploy/bundle.yaml) is relative to the repository root, not the shell's directory.
    rmSync(join(mod, 'deploy', 'bundle.yaml'));
    expect(runWith(['namespace.yaml', 'deployment.yaml'], [], join(mod, 'deploy')).code).toBe(0);
    expect(bundle()).toEqual(first);
    expect(existsSync(join(mod, 'deploy', 'deploy'))).toBe(false);
  });

  it('pins container images only, by parsing: flow style works, and an image: line elsewhere is left alone', () => {
    const { mod, git, run, bundle } = setup();
    const flow = deployment(`${Q}/oct-x:1.3.0-ocp4.22`, `${Q}/oct-x-runner:1.3.0-ocp4.22`).replace(
      `        - name: plugin\n          image: ${Q}/oct-x:1.3.0-ocp4.22\n`,
      `        - { name: plugin, image: ${Q}/oct-x:1.3.0-ocp4.22 }\n`,
    );
    const configMap = `---\napiVersion: v1\nkind: ConfigMap\nmetadata: { name: notes, namespace: oct-x }\ndata:\n  notes: |\n    image: ${Q}/oct-x:1.3.0-ocp4.22\n`;
    writeFileSync(join(mod, 'deploy', 'deployment.yaml'), flow + configMap);
    git('commit', '-qam', 'flow');
    expect(run().code).toBe(0);
    const text = bundle().toString();
    expect(text).toContain(`- { name: plugin, image: ${Q}/oct-x:1.3.0-ocp4.22@${digestOf(`${Q}/oct-x:1.3.0-ocp4.22`)} }`);
    expect(text).toContain(`  notes: |\n    image: ${Q}/oct-x:1.3.0-ocp4.22\n`);
  });

  it('refuses images that are not registry/repo:tag: :latest, no tag, already pinned, no registry', () => {
    for (const [runner, why] of [
      [`${Q}/oct-x-runner:latest`, ':latest is not a release'],
      [`${Q}/oct-x-runner`, 'no tag'],
      [`${Q}/oct-x-runner@sha256:${'a'.repeat(64)}`, 'already pinned'],
      [`${Q}/oct-x-runner:1.3.0-ocp4.22@sha256:${'a'.repeat(64)}`, 'already pinned'],
      ['openshift-community-tools/oct-x-runner:1.3.0-ocp4.22', 'name the registry'],
    ]) {
      const { mod, run } = setup({ runner });
      const r = run();
      expect(r.err).toContain(`${runner}: ${why}`);
      expect(r.code).toBe(1);
      expect(existsSync(join(mod, 'deploy', 'bundle.yaml'))).toBe(false);
    }
  });

  it('refuses an image that does not exist or is not public', () => {
    const { run } = setup({ runner: `${Q}/oct-x-runner:9.9.9-ocp4.22` });
    const r = run();
    expect(r.err).toContain(`${Q}/oct-x-runner:9.9.9-ocp4.22 does not exist or is not public: stub: manifest unknown`);
    expect(r.code).toBe(1);
  });

  it('refuses minors that are different builds, or a missing minor (one bundle serves every minor)', () => {
    const differ = Object.fromEntries(PUBLISHED.map((p) => [p, manifestOf(p)]));
    differ[`${Q}/oct-x-runner:1.3.0-ocp4.21`] = '{"another":"build"}';
    const r = setup({ registry: differ }).run();
    expect(r.err).toContain(`${Q}/oct-x-runner:1.3.0-ocp4.22 and ${Q}/oct-x-runner:1.3.0-ocp4.21 are different builds`);
    expect(r.code).toBe(1);

    const missing = Object.fromEntries(PUBLISHED.filter((p) => !p.endsWith('oct-x:1.3.0-ocp4.21')).map((p) => [p, manifestOf(p)]));
    const m = setup({ registry: missing }).run();
    expect(m.err).toContain(`${Q}/oct-x:1.3.0-ocp4.21 does not exist or is not public (publish every minor the release serves: 4.21 4.22 5.0)`);
    expect(m.code).toBe(1);

    const no50 = Object.fromEntries(PUBLISHED.filter((p) => !p.endsWith('oct-x-runner:1.3.0-ocp5.0')).map((p) => [p, manifestOf(p)]));
    const n = setup({ registry: no50 }).run();
    expect(n.err).toContain(`${Q}/oct-x-runner:1.3.0-ocp5.0 does not exist or is not public (publish every minor the release serves: 4.21 4.22 5.0)`);
    expect(n.code).toBe(1);
  });

  it("refuses a release tag that isn't on the bundle's commit, unless --preview; accepts it there", () => {
    const { git, run, commitBundle } = setup({ tag: 'v1.3.0' });
    const r = run();
    expect(r.err).toMatch(/tag v1\.3\.0 is on [0-9a-f]{40}, which doesn't hold this bundle as deploy\/bundle\.yaml/);
    expect(r.code).toBe(1);
    const p = run('--preview');
    expect(p.err).toContain('WARNING: tag v1.3.0 is on');
    expect(p.out).toContain('PREVIEW: not a release bundle (see the warnings above)');
    expect(p.code).toBe(0);
    git('tag', '-d', 'v1.3.0');
    const clean = run('--preview');
    expect(clean.err).not.toContain('WARNING');
    expect(clean.out).toContain('PREVIEW: not a release bundle; CI refuses it.');
    expect(run().code).toBe(0);
    const commit = commitBundle();
    git('tag', 'v1.3.0');
    const ok = run();
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`deployURL: ${ROWS_URL(commit)}`);
    // The tag is already on the bundle's commit: no step says to tag it again.
    expect(ok.out).toContain(`Tag v1.3.0 is on ${commit}; push it: git push origin v1.3.0`);
    expect(ok.out).not.toContain('(annotated) and push the tag');
  });

  it('says the tag is on origin, and not to tag or push it, when origin already has it on the bundle\'s commit', () => {
    const { base, git, run, commitBundle } = setup();
    const origin = join(base, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'ignore' });
    git('remote', 'add', 'origin', origin);
    expect(run().code).toBe(0);
    const commit = commitBundle();
    git('tag', '-a', 'v1.3.0', '-m', 'oct-x 1.3.0');
    git('push', '-q', origin, 'refs/tags/v1.3.0');
    const ok = run();
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(`Tag v1.3.0 is on ${commit}, and on origin.`);
    expect(ok.out).toContain('  3. Open the storefront pull request');
    expect(ok.out).not.toContain('push the tag');
    expect(ok.out).not.toContain('git push origin v1.3.0');
  });

  it('refuses a tag on origin at another commit, or a branch on origin with the tag name', () => {
    const { base, mod, git, run } = setup();
    const origin = join(base, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'ignore' });
    git('remote', 'add', 'origin', origin);
    git('tag', 'v1.3.0');
    git('push', '-q', origin, 'refs/tags/v1.3.0');
    git('tag', '-d', 'v1.3.0');
    const r = run();
    expect(r.err).toMatch(/tag v1\.3\.0 on origin is on [0-9a-f]{40}, which doesn't hold this bundle/);
    expect(r.code).toBe(1);
    expect(existsSync(join(mod, 'deploy', 'bundle.yaml'))).toBe(false);
    git('push', '-q', origin, ':refs/tags/v1.3.0');
    git('push', '-q', origin, 'HEAD:refs/heads/v1.3.0');
    const b = run();
    expect(b.err).toContain('origin has a branch named v1.3.0');
    expect(b.code).toBe(1);
  });

  it('refuses a plugin image of another version, unless --preview, which marks the bundle and prints no rows', () => {
    const registry = Object.fromEntries([...PUBLISHED, ...MINORS.map((m) => `${Q}/oct-x:1.2.0-ocp${m}`)].map((p) => [p, manifestOf(p)]));
    const { sf, run, bundle } = setup({ plugin: `${Q}/oct-x:1.2.0-ocp4.22`, registry });
    const r = run();
    expect(r.err).toContain(`plugin image ${Q}/oct-x:1.2.0-ocp4.22 is not version 1.3.0`);
    expect(r.code).toBe(1);
    const p = run('--preview');
    expect(p.code).toBe(0);
    expect(bundle().toString()).toMatch(/^# PREVIEW, not a release bundle: generated by oct-storefront/);
    expect(p.out).not.toContain('deployURL');
    // Not left for security-check --local-bundles: CI refuses a preview bundle.
    expect(existsSync(join(sf, '.cache', 'oct-bundles', `${sha(bundle())}.yaml`))).toBe(false);
  });

  it("never imports Python modules from the module checkout (a planted re.py)", () => {
    const { mod, run } = setup();
    writeFileSync(join(mod, 're.py'), `open(${JSON.stringify(join(mod, 'planted-ran'))}, 'w').write('x')\nraise SystemExit(3)\n`);
    const r = run('--preview');
    expect(r.code).toBe(0);
    expect(existsSync(join(mod, 'planted-ran'))).toBe(false);
  });

  it('refuses manifests with uncommitted changes, untracked or ignored ones, and rendering the bundle from itself', () => {
    const r = setup({ dirty: true }).run();
    expect(r.err).toContain('manifests with uncommitted changes:  M deploy/namespace.yaml');
    expect(r.code).toBe(1);
    for (const ignore of [false, true]) {
      const { mod, runWith } = setup();
      writeFileSync(join(mod, 'deploy', 'extra.yaml'), 'apiVersion: v1\nkind: ServiceAccount\nmetadata: { name: x, namespace: oct-x }\n');
      if (ignore) writeFileSync(join(mod, '.git', 'info', 'exclude'), 'deploy/extra.yaml\n');
      const u = runWith(['deploy/namespace.yaml', 'deploy/deployment.yaml', 'deploy/extra.yaml']);
      expect(u.err).toContain("manifests that aren't committed");
      expect(u.code).toBe(1);
    }
    const self = setup().run('--out', 'deploy/namespace.yaml');
    expect(self.err).toContain('is the output: never render the bundle from itself');
    expect(self.code).toBe(1);
  });

  it('--minors: a release for some OpenShift minors needs only their tags, and prints only their rows', () => {
    const only422 = Object.fromEntries(PUBLISHED.filter((p) => p.endsWith('-ocp4.22')).map((p) => [p, manifestOf(p)]));
    const { run, commitBundle } = setup({ registry: only422 });
    expect(run().err).toContain('does not exist or is not public (publish every minor the release serves: 4.21 4.22 5.0)');
    expect(run('--minors', '4.22').code).toBe(0);
    commitBundle();
    const rows = run('--minors', '4.22');
    expect(rows.code).toBe(0);
    expect(rows.out).toContain(`      openshift: ["4.22"]\n      image: ${Q}/oct-x:1.3.0-ocp4.22\n`);
    expect(rows.out).not.toContain('openshift: ["4.21"]');
    expect(rows.out).not.toContain('openshift: ["5.0"]');
    // The same bundle for any set of minors: --minors changes the checks and the rows, never the bytes.
    const both = setup();
    expect(both.run('--minors', '4.21,4.22').code).toBe(0);
    const again = setup();
    expect(again.run().code).toBe(0);
    expect(sha(both.bundle())).toBe(sha(again.bundle()));
  });

  it('--minors refuses a minor the catalog does not support', () => {
    const r = setup().run('--minors', '4.20');
    expect(r.err).toContain('--minors: 4.20 is not an OpenShift minor the catalog supports (4.21 4.22 5.0)');
    expect(r.code).toBe(1);
  });

  it("--upstream: the plugin is the plugin container's image, from any registry and with the upstream's tag; rows name it pinned", () => {
    const upstream = 'docker.io/upstream-org/console-plugin:v0.3.0';
    const registry = { ...Object.fromEntries(PUBLISHED.map((r) => [r, manifestOf(r)])), [upstream]: manifestOf(upstream) };
    const { run, commitBundle, bundle } = setup({ plugin: upstream, registry });
    // Without --upstream it isn't the tool's plugin image.
    expect(run().err).toContain('no plugin image .../oct-x:<semver>-ocp<minor> in the manifests');
    const r = run('--upstream');
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    expect(bundle().toString()).toContain(`image: ${upstream}@${digestOf(upstream)}\n`);
    const commit = commitBundle();
    const rows = run('--upstream', '--minors', '4.22');
    expect(rows.code).toBe(0);
    expect(rows.out).toContain(
      `    - version: "1.3.0"\n      channel: stable\n      openshift: ["4.22"]\n      image: ${upstream}@${digestOf(upstream)}\n      gitRef: v1.3.0\n      deployURL: ${ROWS_URL(commit)}\n`,
    );
    expect(rows.out).not.toContain('openshift: ["4.21"]');
    expect(rows.out).not.toContain('openshift: ["5.0"]');
  });

  it('--upstream needs the plugin Deployment (--plugin, default --tool) with a container named plugin; --plugin needs --upstream', () => {
    const r = setup().run('--upstream', '--plugin', 'chronos');
    expect(r.err).toContain('no plugin image: --upstream needs one Deployment chronos with a container named plugin');
    expect(r.code).toBe(1);
    const p = setup().run('--plugin', 'chronos');
    expect(p.err).toContain('--plugin only applies with --upstream');
    expect(p.code).toBe(1);
  });

  it("prints the minStorefront the bundle's newest kind needs (KIND_SINCE in this storefront: admission objects, 1.9.0)", () => {
    const { sf, mod, git, run, runWith, commitBundle } = setup();
    const vap = 'apiVersion: admissionregistration.k8s.io/v1\nkind: ValidatingAdmissionPolicy\nmetadata: { name: oct-x }\nspec: {}\n';
    writeFileSync(join(mod, 'deploy', 'policy.yaml'), vap);
    git('add', '.');
    git('commit', '-q', '-m', 'policy');
    const sources = ['deploy/namespace.yaml', 'deploy/deployment.yaml', 'deploy/policy.yaml'];
    expect(runWith(sources).code).toBe(0);
    commitBundle();
    const rows = runWith(sources);
    expect(rows.code).toBe(0);
    expect(rows.out).toContain('minStorefront: "1.9.0"');
    expect(rows.out).not.toContain('minStorefront: "1.7.0"');
    // Without the kind map it refuses instead of printing a minStorefront that may be too old.
    rmSync(join(sf, 'src', 'utils', 'k8s-models.ts'));
    const blind = run();
    expect(blind.err).toContain("can't read KIND_SINCE from");
    expect(blind.code).toBe(1);
  });
});
