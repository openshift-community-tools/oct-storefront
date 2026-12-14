/**
 * scripts/check-module.ts (module CI) against a throwaway module repository and a
 * storefront copy holding the catalog entry, baseline, review file and render script.
 * Tag mode renders with the real render-module-bundle.sh and a stub `skopeo` first on
 * PATH, and resolves digests with a stub, so nothing touches the network. Needs git and
 * python3 with PyYAML, like the render script.
 */
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkModule, formatText, Options } from '../check-module';
import { deriveProfile, findingKeys } from '../../src/utils/security-profile';

// These tests run synchronous subprocesses, which block this worker's event loop. Yield one turn
// after each test so Vitest's progress messages are answered; otherwise a long file can exceed
// its 60 s RPC timeout on a slow CI runner ("Timeout calling onTaskUpdate").
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const ROOT = join(__dirname, '..', '..');
const Q = 'quay.io/openshift-community-tools';
const sha = (t: string | Buffer) => createHash('sha256').update(t).digest('hex');
/** One build per release: every minor's tag serves the same manifest. */
const manifestOf = (ref: string) => `{"manifest":"${ref.replace(/-ocp\d+\.\d+$/, '')}"}`;
/** The catalog's OpenShift minors (CATALOG_MINORS). */
const MINORS = ['4.21', '4.22', '5.0'];
/** A packaged upstream project's plugin image: the upstream's registry and tag. */
const UPSTREAM_PLUGIN = 'docker.io/upstream-org/console-plugin:v0.3.0';
const PUBLISHED = [...['oct-x:1.3.0', 'oct-x-runner:1.3.0'].flatMap((r) => MINORS.map((m) => `${Q}/${r}-ocp${m}`)), UPSTREAM_PLUGIN];
/** Tags the stub registry answers as missing or private. */
const hidden = new Set<string>();
const resolve = (ref: string) => {
  if (!PUBLISHED.includes(ref) || hidden.has(ref)) throw new Error(`manifest unknown: ${ref}`);
  return `sha256:${sha(manifestOf(ref))}`;
};

const NAMESPACE = 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: oct-x\n';
const RBAC = `apiVersion: v1
kind: ServiceAccount
metadata: { name: runner, namespace: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: runner, namespace: oct-x }
rules:
  - { apiGroups: [""], resources: [configmaps], verbs: [get, update] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: runner, namespace: oct-x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: runner }
subjects: [{ kind: ServiceAccount, name: runner, namespace: oct-x }]
`;
const WIDER = `---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-x-secrets }
rules:
  - { apiGroups: [""], resources: [secrets], verbs: [list] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: oct-x-secrets }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: oct-x-secrets }
subjects: [{ kind: ServiceAccount, name: runner, namespace: oct-x }]
`;
const DEPLOYMENT = `apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec:
  template:
    spec:
      containers:
        - name: plugin
          image: ${Q}/oct-x:1.3.0-ocp4.22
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
      serviceAccountName: runner
      containers:
        - name: runner
          image: ${Q}/oct-x-runner:1.3.0-ocp4.22
          env:
            - { name: AUTH_MODE, value: enforce }
`;
const SOURCES = ['deploy/namespace.yaml', 'deploy/rbac.yaml', 'deploy/deployment.yaml'];
const TOOL = `apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-x
spec:
  displayName: X
  category: management
  git: https://github.com/openshift-community-tools/oct-x
  consolePlugin: oct-x
  security:
    schema: 1
    level: namespaced
    rbac:
      rules:
        - { apiGroups: [""], resources: [configmaps], verbs: [get, update], why: "Saved results." }
  versions: []
`;

/** A tool declared privileged, as Storage Bench is: a level comparison can't catch a widening. */
const PRIVILEGED_TOOL = TOOL.replace('level: namespaced', 'level: privileged');
const HOST = DEPLOYMENT.replace('      serviceAccountName: runner\n', '      serviceAccountName: runner\n      hostNetwork: true\n      hostPID: true\n');
const SCC_BINDING = `---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: runner-privileged, namespace: oct-x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: system:openshift:scc:privileged }
subjects: [{ kind: ServiceAccount, name: runner, namespace: oct-x }]
`;
/** Baseline entries for oct-x: the newest release holds what `yaml` derives; an older one knows one more key. */
const OLDER_KEY = 'rbac-cluster-secrets-read Role/oct-x-rados'; // as Storage Bench's 0.2.1-era entry has it
const baselineOf = (yaml: string) => ({
  'oct-x': [OLDER_KEY],
  'oct-x deploy/bundle.yaml@v1.1.0': [OLDER_KEY],
  'oct-x deploy/bundle.yaml@v1.2.0': findingKeys(deriveProfile(yaml)),
});

const STUB = `#!/bin/sh
for a; do last=$a; done
f="$STUB_DIR/$(printf %s "\${last#docker://}" | tr '/:@' '___')"
[ -f "$f" ] || { echo "stub: manifest unknown for $last" >&2; exit 1; }
cat "$f"
`;

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A storefront copy (catalog entry in it unless `draft`) and a module repository with deploy/ committed. */
function setup(opts: { declaration?: 'storefront' | 'draft' | 'none'; rbac?: string; tool?: string; baseline?: Record<string, string[]>; deployment?: string } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'oct-check-module-'));
  dirs.push(base);
  const sf = join(base, 'storefront');
  const mod = join(base, 'module');
  const stub = join(base, 'stub');
  mkdirSync(join(sf, 'catalog', 'tools'), { recursive: true });
  mkdirSync(join(mod, 'deploy'), { recursive: true });
  mkdirSync(join(stub, 'bin'), { recursive: true });
  cpSync(join(ROOT, 'scripts', 'render-module-bundle.sh'), join(sf, 'scripts', 'render-module-bundle.sh'));
  cpSync(join(ROOT, 'src', 'utils', 'k8s-models.ts'), join(sf, 'src', 'utils', 'k8s-models.ts'));
  writeFileSync(join(stub, 'bin', 'skopeo'), STUB);
  chmodSync(join(stub, 'bin', 'skopeo'), 0o755);
  for (const ref of PUBLISHED) writeFileSync(join(stub, ref.replace(/[/:@]/g, '_')), manifestOf(ref));
  const declaration = opts.declaration ?? 'storefront';
  if (declaration === 'storefront') writeFileSync(join(sf, 'catalog', 'tools', 'oct-x.yaml'), opts.tool ?? TOOL);
  if (declaration === 'draft') {
    mkdirSync(join(mod, 'catalog', 'tools'), { recursive: true });
    writeFileSync(join(mod, 'catalog', 'tools', 'oct-x.yaml'), opts.tool ?? TOOL);
  }
  writeFileSync(join(sf, 'catalog', 'security-baseline.json'), JSON.stringify({ tools: opts.baseline ?? {} }));
  writeFileSync(join(sf, 'catalog', 'declaration-review.json'), JSON.stringify({ tools: {} }));
  writeFileSync(join(mod, 'deploy', 'namespace.yaml'), NAMESPACE);
  writeFileSync(join(mod, 'deploy', 'rbac.yaml'), opts.rbac ?? RBAC);
  writeFileSync(join(mod, 'deploy', 'deployment.yaml'), opts.deployment ?? DEPLOYMENT);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', mod, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      encoding: 'utf8',
    }).trim();
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'module');
  const env = { ...process.env, PATH: `${join(stub, 'bin')}:${process.env.PATH}`, STUB_DIR: stub };
  /** Renders deploy/bundle.yaml with the real script and commits it alone, as a release does. */
  const release = (version = '1.3.0', extra: string[] = []) => {
    const r = spawnSync('bash', [join(sf, 'scripts', 'render-module-bundle.sh'), '--tool', 'oct-x', '--version', version, ...extra, ...SOURCES], { cwd: mod, encoding: 'utf8', env });
    expect(r.status, r.stderr).toBe(0);
    git('add', 'deploy/bundle.yaml');
    git('commit', '-q', '-m', 'bundle');
    return git('rev-parse', 'HEAD');
  };
  const check = (o: Partial<Options> = {}) => {
    const opts: Options = { tool: 'oct-x', module: mod, storefront: sf, ...o };
    const r = checkModule(opts, { resolve, env });
    return { ...r, text: formatText(r, opts), failed: r.failures.map((s) => s.title) };
  };
  /** The stub registry no longer serves `ref` (render) and the resolver treats it as missing (check). */
  const unpublish = (ref: string) => {
    rmSync(join(stub, ref.replace(/[/:@]/g, '_')));
    hidden.add(ref);
  };
  return { sf, mod, git, release, check, unpublish, write: (f: string, t: string) => writeFileSync(join(mod, f), t) };
}

describe('check-module.ts sources mode', () => {
  it("passes manifests that stay within the storefront's declaration", () => {
    const { check } = setup();
    const r = check();
    expect(r.text).toContain('declaration: the storefront catalog (catalog/tools/oct-x.yaml)');
    expect(r.failures).toEqual([]);
    expect(r.sources).toEqual(['deploy/deployment.yaml', 'deploy/namespace.yaml', 'deploy/rbac.yaml']);
    expect(r.text).toMatch(/PASSED/);
  });

  it('fails a source that widens RBAC beyond the declaration, and says what to change', () => {
    const { check } = setup({ rbac: RBAC + WIDER });
    const r = check();
    expect(r.failed).toEqual(["The manifests exceed the tool's spec.security"]);
    expect(r.failures[0].items).toContain('RBAC not in spec.security.rbac.rules: ClusterRole/oct-x-secrets (cluster-wide): core/secrets list');
    expect(r.failures[0].items).toContain('declares level namespaced, but the bundle needs privileged');
    expect(r.failures[0].fix).toContain('widen spec.security in oct-storefront catalog/tools/oct-x.yaml first');
    // The new finding is a warning: the baseline can only accept it in the release's catalog PR.
    expect(r.warnings.map((w) => w.items).flat()).toContain('rbac-cluster-secrets-read ClusterRole/oct-x-secrets');
    expect(r.text).toMatch(/FAILED: The manifests exceed/);
  });

  it('fails an object in a namespace a cluster may lack, unless allowed', () => {
    const inOdf = `${RBAC}---\napiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: { name: runner, namespace: openshift-storage }\nrules: []\n`;
    const { check } = setup({ rbac: inOdf });
    const r = check();
    expect(r.failed).toContain('Module rules');
    expect(r.failures.find((s) => s.title === 'Module rules')!.items[0]).toMatch(/^Role\/runner is in namespace openshift-storage, which the manifests don't create/);
    expect(check({ allowNamespaces: ['openshift-storage'] }).failed).not.toContain('Module rules');
  });

  it('applies the other module rules before rendering: kinds, AUTH_MODE, image tags', () => {
    const { check, write } = setup();
    write('deploy/deployment.yaml', DEPLOYMENT.replace('"AUTH_MODE"', '""').replace('oct-x-runner:1.3.0-ocp4.22', 'oct-x-runner:latest') + '---\napiVersion: batch/v1\nkind: Job\nmetadata: { name: j, namespace: oct-x }\n');
    const items = check().failures.find((s) => s.title === 'Module rules')!.items.join('\n');
    expect(items).toContain('kind Job is not one the storefront can apply');
    expect(items).toContain("sets AUTH_MODE but doesn't list it in communitytools.io/preserve-env");
    expect(items).toContain('oct-x-runner:latest is not repo:tag');
  });

  it("checks the files the bundle's header lists, wherever they are, in its order, then new deploy/ files", () => {
    const { check, write, mod } = setup();
    mkdirSync(join(mod, 'sub', 'deploy'), { recursive: true });
    write('sub/deploy/extra.yaml', WIDER.replace('resources: [secrets], verbs: [list]', 'resources: ["*"], verbs: ["*"]').replace('apiGroups: [""]', 'apiGroups: ["*"]'));
    write('deploy/bundle.yaml', '# Generated by oct-storefront scripts/render-module-bundle.sh for oct-x 1.3.0 from deploy/rbac.yaml, sub/deploy/extra.yaml, deploy/gone.yaml, deploy/namespace.yaml. Do not edit: images are pinned by digest.\n');
    const r = check();
    expect(r.sources).toEqual(['deploy/rbac.yaml', 'sub/deploy/extra.yaml', 'deploy/namespace.yaml', 'deploy/deployment.yaml']);
    expect(r.notes.join('\n')).toContain("deploy/gone.yaml, listed in deploy/bundle.yaml's header, no longer exists; not checked");
    expect(r.notes.join('\n')).toContain("deploy/deployment.yaml is not in deploy/bundle.yaml's file list; checked too");
    expect(r.failures[0].items).toContain('RBAC not in spec.security.rbac.rules: ClusterRole/oct-x-secrets (cluster-wide): */* *');
  });

  it('checks exactly the sources given, in their order', () => {
    const { check } = setup({ rbac: RBAC + WIDER });
    const r = check({ sources: ['deploy/namespace.yaml', 'deploy/deployment.yaml'] });
    expect(r.sources).toEqual(['deploy/namespace.yaml', 'deploy/deployment.yaml']);
    expect(r.failures).toEqual([]);
    expect(check({ sources: ['deploy/nope.yaml'] }).failures[0]).toMatchObject({ title: 'Missing manifests', items: ['deploy/nope.yaml'] });
  });

  it('fails host access, an SCC and new high findings of a tool already declared privileged; passes it unchanged', () => {
    const before = NAMESPACE + '---\n' + RBAC + '---\n' + DEPLOYMENT;
    const unchanged = setup({ tool: PRIVILEGED_TOOL, baseline: baselineOf(before) }).check();
    expect(unchanged.failures).toEqual([]);

    const { check } = setup({ tool: PRIVILEGED_TOOL, baseline: baselineOf(before), rbac: RBAC + SCC_BINDING, deployment: HOST });
    const r = check();
    const exceeds = r.failures.find((s) => s.title === "The manifests exceed the tool's spec.security")!.items;
    expect(exceeds).toEqual([
      "uses SCC privileged, which spec.security.privileged.scc doesn't list",
      "host access hostNetwork (Deployment/runner), which spec.security.privileged.hostAccess doesn't list",
      "host access hostPID (Deployment/runner), which spec.security.privileged.hostAccess doesn't list",
    ]);
    const high = r.failures.find((s) => s.title.startsWith('New high-severity findings'))!;
    expect(high.items).toEqual(['host-hostNetwork Deployment/runner', 'host-hostPID Deployment/runner', 'scc-use RoleBinding/runner-privileged']);
    expect(high.fix).toContain("Change the module's deploy/ manifests");
  });

  it('turns an accepted new high finding into a warning, warns about a stale accept, and never accepts what exceeds the declaration', () => {
    const before = NAMESPACE + '---\n' + RBAC + '---\n' + DEPLOYMENT;
    const secrets = WIDER.replace('oct-x-secrets }\nrules:\n  - { apiGroups: [""], resources: [secrets], verbs: [list] }', 'oct-x-secrets }\nrules:\n  - { apiGroups: [""], resources: [secrets], verbs: [get] }');
    // Declared, so only the baseline check (b) sees the cluster-wide Secret read.
    const tool = PRIVILEGED_TOOL.replace('resources: [configmaps]', 'resources: [configmaps, secrets]');
    const { check } = setup({ tool, baseline: baselineOf(before), rbac: RBAC + secrets });
    const key = 'rbac-cluster-secrets-read ClusterRole/oct-x-secrets';
    expect(check().failures.find((s) => s.title.startsWith('New high-severity findings'))!.items).toEqual([key]);

    const r = check({ accept: [key, 'host-hostPID Deployment/runner'] });
    expect(r.failures).toEqual([]);
    const accepted = r.warnings.find((w) => w.title === "New high-severity findings accepted in this module's CI")!;
    expect(accepted.items).toEqual([key]);
    expect(accepted.fix).toContain('the catalog pull request reviews them against the baseline');
    expect(r.warnings.find((w) => w.title === 'Stale accepts')!.items).toEqual(['host-hostPID Deployment/runner']);

    // Exceeding spec.security is never accepted: widen the declaration first.
    const wide = setup({ tool: PRIVILEGED_TOOL, baseline: baselineOf(before), rbac: RBAC + WIDER }).check({ accept: ['rbac-cluster-secrets-read ClusterRole/oct-x-secrets'] });
    expect(wide.failed).toEqual(["The manifests exceed the tool's spec.security"]);
    expect(wide.failures[0].items).toEqual(['RBAC not in spec.security.rbac.rules: ClusterRole/oct-x-secrets (cluster-wide): core/secrets list']);
  });

  it('fails the Storage Bench repro: a platform Namespace shipped to make a Secret-reading Role there look like its own', () => {
    const repro = `${RBAC}---
apiVersion: v1
kind: Namespace
metadata: { name: openshift-storage }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: oct-x-rados, namespace: openshift-storage }
rules: [{ apiGroups: [""], resources: [secrets], verbs: [get] }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: oct-x-rados, namespace: openshift-storage }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: oct-x-rados }
subjects: [{ kind: ServiceAccount, name: runner, namespace: oct-x }]
`;
    // Declared, even unnamed, and known to an older release: only the namespace rules and
    // the newest baseline entry stand in the way.
    const tool = PRIVILEGED_TOOL.replace('resources: [configmaps]', 'resources: [configmaps, secrets]');
    const before = NAMESPACE + '---\n' + RBAC + '---\n' + DEPLOYMENT;
    const r = setup({ tool, baseline: baselineOf(before), rbac: repro }).check();
    const rules = r.failures.find((s) => s.title === 'Module rules')!.items;
    expect(rules).toContain("Namespace openshift-storage is the platform's or the storefront's: a module never creates or owns one (use its own namespace)");
    expect(rules.some((i) => i.startsWith("Role/oct-x-rados is in namespace openshift-storage, which the manifests don't create"))).toBe(true);
    expect(r.failures.find((s) => s.title.startsWith('New high-severity findings'))!.items).toContain(OLDER_KEY);
  });

  it('compares with the newest release entry: a key only an older entry has fails', () => {
    const before = NAMESPACE + '---\n' + RBAC + '---\n' + DEPLOYMENT;
    const r = setup({ tool: PRIVILEGED_TOOL, baseline: { 'oct-x deploy/bundle.yaml@v1.1.0': findingKeys(deriveProfile(before + SCC_BINDING)), 'oct-x deploy/bundle.yaml@v1.2.0': findingKeys(deriveProfile(before)) }, rbac: RBAC + SCC_BINDING }).check();
    const high = r.failures.find((s) => s.title.startsWith('New high-severity findings'))!;
    expect(high.title).toContain('for oct-x deploy/bundle.yaml@v1.2.0');
    expect(high.items).toEqual(['scc-use RoleBinding/runner-privileged']);
  });

  it('reports accepts as stale for a tool without baseline entries only when they match no high finding', () => {
    const r = setup({ tool: PRIVILEGED_TOOL, rbac: RBAC + SCC_BINDING }).check({ accept: ['scc-use RoleBinding/runner-privileged', 'host-hostPID Deployment/runner'] });
    expect(r.warnings.find((w) => w.title === 'Stale accepts')!.items).toEqual(['host-hostPID Deployment/runner']);
  });

  it('fails a binding to a built-in role, which no declaration can list (the template plus an admin RoleBinding)', () => {
    const base = mkdtempSync(join(tmpdir(), 'oct-check-module-template-'));
    dirs.push(base);
    cpSync(join(ROOT, 'docs', 'extension-template'), base, { recursive: true });
    const opts: Options = { tool: 'oct-example', module: base };
    expect(checkModule(opts).failures).toEqual([]);
    writeFileSync(
      join(base, 'deploy', 'rbac.yaml'),
      `${readFileSync(join(base, 'deploy', 'rbac.yaml'), 'utf8')}---\napiVersion: rbac.authorization.k8s.io/v1\nkind: RoleBinding\nmetadata: { name: admin, namespace: oct-example }\n` +
        'roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: admin }\nsubjects: [{ kind: ServiceAccount, name: oct-example-backend, namespace: oct-example }]\n',
    );
    const r = checkModule(opts);
    expect(r.failures.map((s) => s.title)).toEqual(["Bindings to roles the bundle doesn't define"]);
    expect(r.failures[0].items).toEqual(["RoleBinding/admin binds ClusterRole admin in namespace oct-example, whose rules aren't in the bundle"]);
  });

  it('reports RBAC on non-resource URLs on its own: no declaration can list it', () => {
    const urls = `${RBAC}---\napiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: { name: m }\nrules: [{ nonResourceURLs: [/metrics], verbs: [get] }]\n`;
    const r = setup({ tool: PRIVILEGED_TOOL, rbac: urls }).check();
    const s = r.failures.find((f) => f.title === 'RBAC on non-resource URLs')!;
    expect(s.items).toEqual(['ClusterRole/m (cluster-wide): get on /metrics']);
    expect(s.fix).toContain("spec.security can't declare non-resource URLs");
  });

  it("falls back to the module's draft catalog entry, and says when there is none", () => {
    const draft = setup({ declaration: 'draft', rbac: RBAC + WIDER });
    const r = draft.check();
    expect(r.declaration).toMatch(/^the module's draft catalog\/tools\/oct-x.yaml/);
    expect(r.failures[0].fix).toContain("update spec.security in the module's catalog/tools/oct-x.yaml");

    const none = setup({ declaration: 'none' }).check();
    expect(none.failures).toEqual([]);
    expect(none.warnings[0].title).toBe('No declaration');
    expect(none.text).toContain('nothing was compared with spec.security');
  });
});

describe('check-module.ts tag mode', { timeout: 30_000 }, () => {
  it('passes the committed release bundle, and prints its sha256 and the catalog rows', () => {
    const { release, check, mod, git } = setup();
    const commit = release();
    git('tag', 'v1.3.0');
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures).toEqual([]);
    expect(r.sources).toEqual(SOURCES); // the bundle header's order
    expect(r.sha256).toBe(sha(readFileSync(join(mod, 'deploy', 'bundle.yaml'))));
    for (const m of MINORS) expect(r.rows).toContain(`      openshift: ["${m}"]\n      image: ${Q}/oct-x:1.3.0-ocp${m}\n      gitRef: v1.3.0\n`);
    expect(r.rows).toContain(`deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-x/${commit}/deploy/bundle.yaml\n      deploySHA256: "${r.sha256}"`);
  });

  it('fails an unpinned image', () => {
    const { release, check, mod, git } = setup();
    release();
    const bundle = join(mod, 'deploy', 'bundle.yaml');
    writeFileSync(bundle, readFileSync(bundle, 'utf8').replace(/(oct-x-runner:1\.3\.0-ocp4\.22)@sha256:[0-9a-f]{64}/, '$1'));
    git('commit', '-qam', 'unpin');
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures.find((s) => s.title === 'Release bundle')!.items.join('\n')).toContain(`image ${Q}/oct-x-runner:1.3.0-ocp4.22 is not pinned`);
    expect(r.rows).toBeUndefined();
  });

  it('fails a stale bundle (its sources changed after rendering)', () => {
    const { release, check, write, git } = setup();
    release();
    write('deploy/namespace.yaml', `${NAMESPACE}  labels: { a: b }\n`);
    git('commit', '-qam', 'change a source');
    const r = check({ tag: 'v1.3.0' });
    expect(r.failed).toEqual(['Drift']);
    expect(r.failures[0].items[0]).toMatch(/^deploy\/bundle.yaml is not what deploy\/namespace.yaml, deploy\/rbac.yaml, deploy\/deployment.yaml render to; first difference at line 6/);
  });

  it('fails a --preview bundle', () => {
    const { release, check } = setup();
    release('1.3.0', ['--preview']);
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures.find((s) => s.title === 'Release bundle')!.items).toContain('a --preview bundle is not a release bundle (render it again without --preview)');
  });

  it("fails when the tag isn't the plugin image's version, or names another commit", () => {
    const { release, check, git } = setup();
    release();
    git('tag', 'v1.3.1');
    const items = check({ tag: 'v1.3.1' }).failures.find((s) => s.title === 'Release bundle')!.items;
    expect(items).toContain(`the bundle's plugin image ${Q}/oct-x:1.3.0-ocp4.22@${resolve(`${Q}/oct-x:1.3.0-ocp4.22`)} is not version 1.3.1 (the tag)`);

    git('tag', 'v1.3.0', 'HEAD~1');
    expect(check({ tag: 'v1.3.0' }).failures.find((s) => s.title === 'Release bundle')!.items[0]).toMatch(/^tag v1.3.0 names [0-9a-f]{40}, but the checkout is at/);
  });

  it('fails when there is no bundle at the tag, and checks a tag that only exists remotely', () => {
    const { release, check } = setup();
    expect(check({ tag: 'v1.3.0' }).failures).toEqual([{ title: 'Release bundle', items: ['no deploy/bundle.yaml at v1.3.0'], fix: expect.any(String) }]);
    release(); // not tagged here: the tag check is skipped, everything else runs
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures).toEqual([]);
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fails a bundle larger than catalog-service fetches (2 MiB)', () => {
    const { release, check, mod, git } = setup();
    release();
    const bundle = join(mod, 'deploy', 'bundle.yaml');
    writeFileSync(bundle, `${readFileSync(bundle, 'utf8')}# ${'x'.repeat(2 << 20)}\n`);
    git('commit', '-qam', 'big');
    expect(check({ tag: 'v1.3.0' }).failures.find((s) => s.title === 'Release bundle')!.items).toContain("deploy/bundle.yaml is larger than 2 MiB; catalog-service won't fetch it");
  });

  it('fails an image that is not public, and an uncommitted bundle', () => {
    const { release, check, mod } = setup();
    release();
    hidden.add(`${Q}/oct-x-runner:1.3.0-ocp4.22`);
    try {
      expect(check({ tag: 'v1.3.0' }).failures.find((s) => s.title === 'Images')!.items.join('\n')).toContain(`can't resolve ${Q}/oct-x-runner:1.3.0-ocp4.22 without credentials`);
    } finally {
      hidden.clear();
    }
    writeFileSync(join(mod, 'deploy', 'bundle.yaml'), `${readFileSync(join(mod, 'deploy', 'bundle.yaml'), 'utf8')}# edited\n`);
    expect(check({ tag: 'v1.3.0' }).failures.find((s) => s.title === 'Release bundle')!.items[0]).toMatch(/^uncommitted changes/);
  });
});

describe('check-module.ts command line', { timeout: 30_000 }, () => {
  const run = (args: string[]) => {
    const r = spawnSync(join(ROOT, 'node_modules', '.bin', 'tsx'), [join(ROOT, 'scripts', 'check-module.ts'), ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  it('exits 0 on a pass, 1 on a failure, 2 on bad usage', () => {
    // --storefront: the test storefront's catalog and baseline, not this checkout's.
    const ok = setup();
    expect(run(['--tool', 'oct-x', '--module', ok.mod, '--storefront', ok.sf])).toMatchObject({ code: 0, out: expect.stringContaining('declaration: the storefront catalog') });
    expect(run(['--tool', 'oct-x', '--module', ok.mod, '--storefront', ok.sf]).out).toContain('PASSED');
    const wide = setup({ rbac: RBAC + WIDER });
    expect(run(['--tool', 'oct-x', '--module', wide.mod, '--storefront', wide.sf])).toMatchObject({ code: 1, out: expect.stringContaining('FAILED') });
    expect(run(['--module', ok.mod])).toMatchObject({ code: 2, out: expect.stringContaining('--tool <id> is required') });
    expect(run(['--tool', 'oct-x', '--module', ok.mod, '--bogus'])).toMatchObject({ code: 2, out: expect.stringContaining('unknown option --bogus') });
  });
});

// ── Tools that support only some OpenShift minors, and packaged upstream projects ──

/** From 4.22 on: 4.22 and 5.0 of the catalog's minors (minors compare numerically across the major). */
const FROM_422 = TOOL.replace('  consolePlugin: oct-x\n', '  consolePlugin: oct-x\n  minOpenShift: "4.22"\n');
const UPSTREAM_TOOL = TOOL.replace(
  '  consolePlugin: oct-x\n',
  '  consolePlugin: oct-x\n  upstream:\n    git: https://github.com/upstream-org/project\n    author: Jane Doe\n    issues: https://github.com/upstream-org/project/issues\n',
);
const UPSTREAM_DEPLOYMENT = DEPLOYMENT.replace(`image: ${Q}/oct-x:1.3.0-ocp4.22`, `image: ${UPSTREAM_PLUGIN}`);

describe('check-module.ts OpenShift minors', { timeout: 30_000 }, () => {
  afterEach(() => hidden.clear());

  it("checks the minors within the tool's spec.minOpenShift/maxOpenShift by default, and prints rows for them only", () => {
    const { release, check, git, unpublish } = setup({ tool: FROM_422 });
    expect(check().minors).toEqual(['4.22', '5.0']);
    for (const ref of PUBLISHED.filter((r) => r.endsWith('-ocp4.21'))) unpublish(ref);
    release('1.3.0', ['--minors', '4.22 5.0']);
    git('tag', 'v1.3.0');
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures).toEqual([]);
    expect(r.text).toContain('minors:      OpenShift 4.22, 5.0');
    expect(r.rows).toContain('openshift: ["4.22"]');
    expect(r.rows).toContain('openshift: ["5.0"]');
    expect(r.rows).not.toContain('4.21');
    // Asking for a minor outside the tool's range fails, as the catalog would refuse its row.
    const outside = check({ tag: 'v1.3.0', minors: ['4.21', '4.22'] });
    expect(outside.failed).toEqual(['OpenShift minors']);
    expect(outside.failures[0].items).toEqual(["4.21: outside oct-x's spec.minOpenShift/maxOpenShift (4.22..-); its rows may list only 4.22, 5.0"]);
  });

  it('fails a malformed range, and a minor whose images are not published', () => {
    expect(setup({ tool: TOOL.replace('  consolePlugin: oct-x\n', '  consolePlugin: oct-x\n  minOpenShift: latest\n') }).check().failures[0].items).toEqual([
      'oct-x: spec.minOpenShift (latest) is not <major>.<minor>',
    ]);
    const { release, check, git, unpublish } = setup();
    for (const ref of PUBLISHED.filter((r) => r.endsWith('-ocp4.21'))) unpublish(ref);
    release('1.3.0', ['--minors', '4.22']);
    git('tag', 'v1.3.0');
    // A tool supporting every minor is checked on each: 4.21's images are missing.
    expect(check({ tag: 'v1.3.0' }).failures.find((x) => x.title === 'Images')!.items.join('\n')).toContain(`can't resolve ${Q}/oct-x:1.3.0-ocp4.21 without credentials`);
  });

  it('keeps every catalog minor for a tool without a range, and refuses a minor the catalog does not support', () => {
    const { check } = setup();
    expect(check().minors).toEqual(['4.21', '4.22', '5.0']);
    const r = check({ minors: ['4.20'] });
    expect(r.failed).toEqual(['OpenShift minors']);
    expect(r.failures[0].items).toEqual(['4.20: not an OpenShift minor the catalog supports (4.21, 4.22, 5.0)']);
  });
});

describe('check-module.ts packaged upstream projects (spec.upstream)', { timeout: 30_000 }, () => {
  it("takes the plugin container's image, from the upstream's registry and with its tag, as the plugin", () => {
    expect(setup({ tool: UPSTREAM_TOOL, deployment: UPSTREAM_DEPLOYMENT }).check().failures).toEqual([]);
    // Without spec.upstream the plugin image must be .../<tool>:<semver>-ocp<minor>.
    const plain = setup({ deployment: UPSTREAM_DEPLOYMENT }).check();
    expect(plain.failures.find((x) => x.title === 'Module rules')!.items).toContain(
      `no plugin image .../oct-x:<semver>-ocp<minor> in Deployment oct-x (container plugin): it has ${UPSTREAM_PLUGIN}`,
    );
    // The plugin container must be named plugin.
    const unnamed = setup({ tool: UPSTREAM_TOOL, deployment: UPSTREAM_DEPLOYMENT.replace('- name: plugin', '- name: console') }).check();
    expect(unnamed.failures.find((x) => x.title === 'Module rules')!.items).toContain(
      'no plugin image: a packaged upstream project (spec.upstream) needs a Deployment oct-x (named after spec.consolePlugin) with a container named plugin',
    );
  });

  it('passes the release bundle and prints rows naming the plugin pinned by digest', () => {
    const { release, check, git, mod } = setup({ tool: UPSTREAM_TOOL, deployment: UPSTREAM_DEPLOYMENT });
    release('1.3.0', ['--upstream']);
    git('tag', 'v1.3.0');
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures).toEqual([]);
    const pinned = `${UPSTREAM_PLUGIN}@sha256:${sha(manifestOf(UPSTREAM_PLUGIN))}`;
    expect(readFileSync(join(mod, 'deploy', 'bundle.yaml'), 'utf8')).toContain(`image: ${pinned}`);
    for (const m of MINORS) expect(r.rows).toContain(`      openshift: ["${m}"]\n      image: ${pinned}\n      gitRef: v1.3.0\n`);
  });
});

describe('check-module.ts admission objects (storefront 1.9.0)', { timeout: 30_000 }, () => {
  const ADMISSION = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: widgets.example.io }
spec: { group: example.io, names: { kind: Widget, plural: widgets }, scope: Namespaced, versions: [{ name: v1, served: true, storage: true }] }
---
apiVersion: v1
kind: Service
metadata: { name: webhook, namespace: oct-x }
spec: { ports: [{ port: 443, targetPort: 9443 }], selector: { app: runner } }
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingWebhookConfiguration
metadata: { name: oct-x }
webhooks:
  - name: v.example.io
    clientConfig: { service: { name: webhook, namespace: oct-x } }
    rules: [{ apiGroups: [GROUP], apiVersions: [v1], operations: [CREATE], resources: [widgets] }]
    sideEffects: None
    admissionReviewVersions: [v1]
`;

  it("passes admission objects limited to the bundle's own CRDs, and prints rows with minStorefront 1.9.0", () => {
    const { check, write, git, release } = setup({ tool: PRIVILEGED_TOOL });
    write('deploy/admission.yaml', ADMISSION.replace('GROUP', 'example.io'));
    git('add', '.');
    git('commit', '-q', '-m', 'admission');
    expect(check().failures).toEqual([]);
    release('1.3.0', ['deploy/admission.yaml']);
    git('tag', 'v1.3.0');
    const r = check({ tag: 'v1.3.0' });
    expect(r.failures).toEqual([]);
    expect(r.rows).toContain('minStorefront: "1.9.0"');
  });

  it('fails a CRD in a reserved API group, even one nothing checks', () => {
    const { check, write, git } = setup({ tool: PRIVILEGED_TOOL });
    write('deploy/crd.yaml', ADMISSION.split('---')[0].replace(/widgets\.example\.io/g, 'routes.route.openshift.io').replace('group: example.io', 'group: route.openshift.io').replace('plural: widgets', 'plural: routes'));
    git('add', '.');
    git('commit', '-q', '-m', 'crd');
    const r = check();
    expect(r.failures.find((x) => x.title === 'Module rules')!.items).toContain(
      'CustomResourceDefinition/routes.route.openshift.io: API group "route.openshift.io" is reserved for Kubernetes, OpenShift, a platform operator or the storefront, and a tool never ships a CustomResourceDefinition in it: that would redefine an API someone else owns (give your CRDs a group of your own, such as <tool>.<your domain>)',
    );
  });

  it('fails one that checks pods, saying what to change', () => {
    const { check, write, git } = setup({ tool: PRIVILEGED_TOOL });
    write('deploy/admission.yaml', ADMISSION.replace('GROUP', '""').replace('resources: [widgets]', 'resources: [pods]'));
    git('add', '.');
    git('commit', '-q', '-m', 'admission');
    const r = check();
    expect(r.failures.find((x) => x.title === 'Module rules')!.items).toContain(
      'ValidatingWebhookConfiguration/oct-x: webhook v.example.io rules[0]: API group "" (the core group: pods, Secrets, ConfigMaps...) is not the group of a CustomResourceDefinition in this bundle; an admission object may check only the bundle\'s own resources',
    );
  });
});
