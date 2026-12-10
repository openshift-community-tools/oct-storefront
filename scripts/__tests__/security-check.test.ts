/**
 * scripts/security-check.ts end to end, in a throwaway git repository holding a copy of
 * the checker, src/utils and the catalog, with the storefront's own rows reduced to
 * STOREFRONT_VERSION at its tag. Proves the storefront's deployURL is checked at the
 * row's gitRef tag, not at the working tree, and that module-owned rows are looked up,
 * fetched, pinned by their sha256 and checked like any bundle.
 *
 * Every run has stub `skopeo`, `curl` and `git ls-remote` first on PATH, serving fixture
 * files (other git commands run the real git), so nothing touches the network. Rows the
 * real catalog installs from other repositories are taken out of the copy: these tests
 * check their own fixtures, and keep working once real module rows exist.
 */
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalBundle } from '../../src/utils/bundle-fingerprint';
import { STOREFRONT_VERSION } from '../../src/utils/catalog-types';

// These tests run synchronous subprocesses, which block this worker's event loop. Yield one turn
// after each test so Vitest's progress messages are answered; otherwise a long file can exceed
// its 60 s RPC timeout on a slow CI runner ("Timeout calling onTaskUpdate").
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const ROOT = join(__dirname, '..', '..');
const TAG = `v${STOREFRONT_VERSION}`;
const RAW = 'https://raw.githubusercontent.com/openshift-community-tools/oct-storefront';
const SECRET = '---\napiVersion: v1\nkind: Secret\nmetadata: { name: leaked, namespace: oct-storefront }\nstringData: { password: x }\n';
const GIT_BIN = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const sha = (t: string) => createHash('sha256').update(t).digest('hex');

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const gitIn = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });

/** Rows whose deployURL points outside this repository, cut out of catalog text (one `    - ` block each). */
function withoutOtherRepoRows(catalog: string): string {
  const lines = catalog.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    if (!/^ {4}- /.test(lines[i])) {
      out.push(lines[i++]);
      continue;
    }
    let j = i + 1;
    while (j < lines.length && (/^ {6}/.test(lines[j]) || (lines[j] === '' && /^ {6}/.test(lines[j + 1] || '')))) j++;
    const block = lines.slice(i, j);
    const url = block.join('\n').match(/deployURL:\s*["']?([^\s"']+)/)?.[1];
    if (!url || url.startsWith(`${RAW}/`)) out.push(...block);
    i = j;
  }
  return out.join('\n');
}

/** A Storage Bench 0.2.1 module release as the real catalog will have it (for the H1 regression). */
const REAL_LOOKING_ROWS = ['4.21', '4.22']
  .map(
    (m) =>
      `    - version: "0.2.1"\n      channel: stable\n      openshift: ["${m}"]\n` +
      `      image: quay.io/openshift-community-tools/oct-storage-bench:0.2.1-ocp${m}\n      gitRef: v0.2.1\n` +
      `      deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-storage-bench/${'f'.repeat(40)}/deploy/bundle.yaml\n` +
      `      deploySHA256: "${'f'.repeat(64)}"\n      minStorefront: "1.7.0"\n`,
  )
  .join('');

/**
 * A repository whose tag TAG holds `tagged` as deploy/upgrade.yaml (default: the real
 * one) and whose working tree holds the real one; storefront rows point at `ref`. With
 * `older`, an earlier commit tagged v0.0.1 holds that upgrade.yaml and has a row too.
 * With `realModuleRow`, the copied catalog first gets a real-looking module release and
 * baseline and review entries for it, as the real files will.
 */
function repo(opts: { tagged?: string; ref?: string; older?: string; realModuleRow?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'oct-security-check-'));
  dirs.push(dir);
  for (const f of ['scripts/security-check.ts', 'scripts/repo-url.ts', 'scripts/module-bundle.ts', 'src/utils', 'catalog', 'deploy/upgrade.yaml']) {
    cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\nstub\n.cache\n');

  const catalogPath = join(dir, 'catalog', 'community.yaml');
  const baselineFile = join(dir, 'catalog', 'security-baseline.json');
  const reviewFile = join(dir, 'catalog', 'declaration-review.json');
  const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
  const review = JSON.parse(readFileSync(reviewFile, 'utf8'));
  let catalog = readFileSync(catalogPath, 'utf8');
  if (opts.realModuleRow) {
    catalog = catalog.replace(/(name: oct-storage-bench\n[\s\S]*?\n {2}versions:\n)/, `$1${REAL_LOOKING_ROWS}`);
    baseline.tools['oct-storage-bench deploy/bundle.yaml@v0.2.1'] = baseline.tools['oct-storage-bench'];
    review.tools['oct-storage-bench deploy/bundle.yaml@v0.2.1'] = review.tools['oct-storage-bench'];
  }
  // The module rows of the real catalog, and their entries, are not these tests' fixtures.
  catalog = withoutOtherRepoRows(catalog);
  for (const file of [baseline, review]) for (const id of Object.keys(file.tools)) if (id.includes('@')) delete file.tools[id];
  writeFileSync(baselineFile, JSON.stringify(baseline));

  const docs = catalog.split(/^---$/m);
  const i = docs.findIndex((d) => /^\s*name: oct-storefront$/m.test(d));
  const [head] = docs[i].split(/^  versions:$/m);
  const row = (version: string, minor: string, ref = `v${version}`) =>
    `    - version: "${version}"\n      channel: stable\n      openshift: ["${minor}"]\n` +
    `      image: quay.io/openshift-community-tools/oct-storefront:${version}-ocp${minor}\n` +
    `      gitRef: v${version}\n      deployURL: ${RAW}/${ref}/deploy/upgrade.yaml\n`;
  const older = opts.older === undefined ? '' : row('0.0.1', '4.22');
  docs[i] = `${head}  versions:\n${older}${row(STOREFRONT_VERSION, '4.21', opts.ref)}${row(STOREFRONT_VERSION, '4.22', opts.ref)}`;
  writeFileSync(catalogPath, docs.join('---'));

  const upgrade = join(dir, 'deploy', 'upgrade.yaml');
  const real = readFileSync(upgrade, 'utf8');
  // Its declaration counts as reviewed against what TAG holds here. The real review file
  // has the fingerprint of the last release's bytes, and the working tree's upgrade.yaml
  // can be ahead of it until the next release PR marks it reviewed.
  review.tools['oct-storefront deploy/upgrade.yaml'] = `sha256:${sha(canonicalBundle(opts.tagged ?? real))}`;
  writeFileSync(reviewFile, JSON.stringify(review));
  gitIn(dir, 'init', '-q');
  if (opts.older !== undefined) {
    writeFileSync(upgrade, opts.older);
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'old release');
    gitIn(dir, 'tag', 'v0.0.1');
  }
  writeFileSync(upgrade, opts.tagged ?? real);
  gitIn(dir, 'add', '.');
  gitIn(dir, 'commit', '-q', '-m', 'release');
  gitIn(dir, 'tag', TAG);
  gitIn(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(upgrade, real);
  return dir;
}

const STUB = (name: string) => `#!/bin/sh
# ${name}: serves $STUB_DIR/<last argument, or the URL after ls-remote, with / : @ ? replaced by _>.
echo "${name} $*" >>"$STUB_DIR/calls"
${name === 'git' ? `[ "$1" = ls-remote ] || exec "${GIT_BIN}" "$@"\nlast=$2` : 'for a; do last=$a; done'}
f="$STUB_DIR/$(printf %s "\${last#docker://}" | tr '/:@?' '____')"
[ -f "$f" ] || { echo "stub: no $last" >&2; exit 1; }
cat "$f"
`;

/** Stub skopeo, curl and git ls-remote for `dir`; `serve` adds a file one of them answers with. */
function stubs(dir: string) {
  const stubDir = join(dir, 'stub');
  mkdirSync(join(stubDir, 'bin'), { recursive: true });
  for (const tool of ['skopeo', 'curl', 'git']) {
    writeFileSync(join(stubDir, 'bin', tool), STUB(tool));
    chmodSync(join(stubDir, 'bin', tool), 0o755);
  }
  return {
    env: { ...process.env, PATH: `${join(stubDir, 'bin')}:${process.env.PATH}`, STUB_DIR: stubDir },
    serve: (name: string, body: string) => writeFileSync(join(stubDir, name.replace(/[/:@?]/g, '_')), body),
    calls: () => (existsSync(join(stubDir, 'calls')) ? readFileSync(join(stubDir, 'calls'), 'utf8') : ''),
  };
}

function check(dir: string, args = ['--strict'], env: NodeJS.ProcessEnv = stubs(dir).env) {
  const r = spawnSync(join(dir, 'node_modules', '.bin', 'tsx'), [join(dir, 'scripts', 'security-check.ts'), ...args], {
    cwd: dir,
    encoding: 'utf8',
    env,
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('security-check.ts deployURLs into this repository', { timeout: 30_000 }, () => {
  it('passes when the storefront rows point at their existing tag', () => {
    const r = check(repo());
    expect(r.out).toContain('oct-storefront deploy/upgrade.yaml');
    expect(r.code).toBe(0);
  });

  it('checks the bytes at the tag, not the working tree', () => {
    const r = check(repo({ tagged: readFileSync(join(ROOT, 'deploy', 'upgrade.yaml'), 'utf8') + SECRET }));
    expect(r.out).toMatch(/HARD RULES FAILED:\n {2}x oct-storefront deploy\/upgrade\.yaml: secret-with-data Secret\/leaked/);
    expect(r.code).toBe(1);
  });

  it('also checks older tags of the same file, under the same bundle', () => {
    const real = readFileSync(join(ROOT, 'deploy', 'upgrade.yaml'), 'utf8');
    expect(check(repo({ older: real.replace(/oct-storefront:\S+/g, 'oct-storefront:0.0.1-ocp4.22') })).code).toBe(0);
    const r = check(repo({ older: real + SECRET }));
    expect(r.out).toContain('x oct-storefront deploy/upgrade.yaml: secret-with-data Secret/leaked');
    expect(r.code).toBe(1);
  });

  it('fails --strict when a row installs from main', () => {
    const r = check(repo({ ref: 'main' }));
    expect(r.out).toContain(`URL ref main is not the row's gitRef ${TAG}`);
    expect(r.out).toContain('STRICT MODE FAILED');
    expect(r.code).toBe(1);
  });

  it('keeps working, offline, once the real catalog has module-owned rows (H1)', () => {
    const dir = repo({ realModuleRow: true });
    const s = stubs(dir);
    const r = check(dir, ['--strict'], s.env);
    expect(r.out).not.toContain('oct-storage-bench deploy/bundle.yaml');
    expect(r.code).toBe(0);
    expect(s.calls()).not.toMatch(/^(curl|skopeo|git ls-remote)/m);
  });

  it('treats spec.upstream on plugin-only rows as credit only: no module checks, no spec.security required', () => {
    const dir = repo();
    const s = stubs(dir);
    const credit = `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-credit-test
spec:
  displayName: Credit
  category: management
  source: community
  git: https://github.com/jane/oct-credit-test
  consolePlugin: oct-credit-test
  upstream: { git: "https://github.com/jane/oct-credit-test", author: "Jane Doe", issues: "https://github.com/jane/oct-credit-test/issues" }
  versions:
${['4.21', '4.22'].map((m) => `    - version: "1.0.0"\n      openshift: ["${m}"]\n      image: quay.io/jane/oct-credit-test:1.0.0-ocp${m}\n      gitRef: v1.0.0\n`).join('')}`;
    writeFileSync(join(dir, 'catalog', 'community.yaml'), readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8') + credit);
    const r = check(dir, ['--strict'], s.env);
    expect(r.out).not.toContain('oct-credit-test:');
    expect(r.out).not.toContain('module-owned rows need spec.security');
    expect(r.code).toBe(0);
    // Plugin-only rows have no bundle to fetch and no plugin image to look up.
    expect(s.calls()).not.toMatch(/^(curl|skopeo|git ls-remote)/m);
  });
});

describe('security-check.ts inline deployYAML', { timeout: 30_000 }, () => {
  const tool = (min: string, url = '') => `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-np-test
spec:
  displayName: NP
  category: network
  consolePlugin: oct-np-test
  versions:
    - version: "1.0.0"
      openshift: ["4.22"]
      image: quay.io/example/oct-np-test:1.0.0-ocp4.22
${min}${url}      deployYAML: |
        apiVersion: networking.k8s.io/v1
        kind: NetworkPolicy
        metadata: { name: x, namespace: oct-np-test }
        spec: {}
`;
  const withTool = (min: string, url = '') => {
    const dir = repo();
    writeFileSync(join(dir, 'catalog', 'community.yaml'), readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8') + tool(min, url));
    return check(dir, []);
  };

  it('is a hard failure when a kind from KIND_SINCE has no minStorefront of that release', () => {
    for (const min of ['', '      minStorefront: "1.5.0"\n']) {
      const r = withTool(min);
      expect(r.out).toContain('x oct-np-test 1.0.0: inline deployYAML has a NetworkPolicy; set versions[].minStorefront: "1.6.0" or newer');
      expect(r.code).toBe(1);
    }
    expect(withTool('      minStorefront: "1.6.0"\n').code).toBe(0);
  });

  it('is a hard failure when a row sets deployYAML and a deployURL (the public catalog carries only the URL)', () => {
    const r = withTool('      minStorefront: "1.6.0"\n', '      deployURL: https://example.com/other.yaml\n');
    expect(r.out).toContain('x oct-np-test 1.0.0 (4.22): sets both deployYAML and deployURL; set only one');
    expect(r.out).toContain('? oct-np-test 1.0.0 (4.22): https://example.com/other.yaml');
    expect(r.code).toBe(1);
  });

  it("is a hard failure when an admission object checks more than the bundle's own CRDs (the apply engine's rule)", () => {
    const dir = repo();
    const admissionTool = `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-adm-test
spec:
  displayName: Adm
  category: management
  consolePlugin: oct-adm-test
  versions:
    - version: "1.0.0"
      openshift: ["4.22"]
      image: quay.io/example/oct-adm-test:1.0.0-ocp4.22
      minStorefront: "1.9.0"
      deployYAML: |
        apiVersion: admissionregistration.k8s.io/v1
        kind: ValidatingAdmissionPolicy
        metadata: { name: pods-too }
        spec:
          matchConstraints:
            resourceRules: [{ apiGroups: [""], apiVersions: [v1], operations: [CREATE], resources: [pods] }]
          validations: [{ expression: "true" }]
`;
    writeFileSync(join(dir, 'catalog', 'community.yaml'), readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8') + admissionTool);
    const r = check(dir, []);
    expect(r.out).toMatch(
      /x oct-adm-test inline [0-9a-f]{12}: ValidatingAdmissionPolicy\/pods-too: matchConstraints\.resourceRules\[0\]: API group "" \(the core group: pods, Secrets, ConfigMaps\.\.\.\) is not the group of a CustomResourceDefinition in this bundle/,
    );
    expect(r.code).toBe(1);
  });

  it('is a hard failure when a bundle defines a CRD in a reserved API group (the apply engine refuses it)', () => {
    const dir = repo();
    const crdTool = `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-crd-test
spec:
  displayName: Crd
  category: management
  consolePlugin: oct-crd-test
  versions:
    - version: "1.0.0"
      openshift: ["4.22"]
      image: quay.io/example/oct-crd-test:1.0.0-ocp4.22
      deployYAML: |
        apiVersion: apiextensions.k8s.io/v1
        kind: CustomResourceDefinition
        metadata: { name: routes.route.openshift.io }
        spec: { group: route.openshift.io, names: { kind: Route, plural: routes }, scope: Namespaced, versions: [{ name: v1, served: true, storage: true }] }
`;
    writeFileSync(join(dir, 'catalog', 'community.yaml'), readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8') + crdTool);
    const r = check(dir, []);
    expect(r.out).toMatch(
      /x oct-crd-test inline [0-9a-f]{12}: CustomResourceDefinition\/routes\.route\.openshift\.io: API group "route\.openshift\.io" is reserved for Kubernetes, OpenShift, a platform operator or the storefront/,
    );
    expect(r.code).toBe(1);
  });
});

// ── Module-owned bundles ─────────────────────────────────────────────

const SB = 'oct-storage-bench';
const Q = 'quay.io/openshift-community-tools';
const V = '9.9.9';
const COMMIT = '1234567890abcdef1234567890abcdef12345678';
const GITHUB = `https://github.com/openshift-community-tools/${SB}`;
const urlAt = (commit: string) => `https://raw.githubusercontent.com/openshift-community-tools/${SB}/${commit}/deploy/bundle.yaml`;
const SB_URL = urlAt(COMMIT);
/** What the stub registry serves for an image; both minors of a release are one build (D7). */
const manifestOf = (ref: string) => `{"manifest":"${ref.replace(/-ocp4\.2[12]$/, '')}"}`;
const digestOf = (ref: string) => `sha256:${sha(manifestOf(ref))}`;
const published = (v = V) => [`${Q}/${SB}:${v}-ocp4.21`, `${Q}/${SB}:${v}-ocp4.22`, `${Q}/${SB}-runner:${v}-ocp4.22`];
/** git ls-remote: an annotated tag (the peeled line names the commit). */
const tagLines = (tags: Record<string, string>) =>
  Object.entries(tags)
    .map(([t, c]) => `${'e'.repeat(40)}\trefs/tags/${t}\n${c}\trefs/tags/${t}^{}\n`)
    .join('');

/** The bundled Storage Bench file as a module bundle of `v`: images pinned at the stub registry's digests. */
const sbBundle = (v = V) =>
  readFileSync(join(ROOT, 'catalog', 'deploy', `${SB}.yaml`), 'utf8').replace(
    /(quay\.io\/openshift-community-tools\/oct-storage-bench(?:-runner)?):0\.2\.0-ocp4\.22/g,
    (_m, repo: string) => `${repo}:${v}-ocp4.22@${digestOf(`${repo}:${v}-ocp4.22`)}`,
  );

type Fields = Record<string, string | undefined>;
type ModuleOpts = {
  /** The release (default 9.9.9): its rows, bundle, images and tag. */
  version?: string;
  /** The module bundle (default: sbBundle(version)). */
  bundle?: string;
  /** Row fields for both rows over the defaults (deploySHA256 defaults to the bundle's); row421 only for the 4.21 row. */
  row?: Fields;
  row421?: Fields;
  /** Images the stub registry serves (default published()), with manifestOf(ref) unless given. */
  registry?: Record<string, string>;
  /** What git ls-remote lists for the repository (default: tag v9.9.9 at COMMIT); null: the lookup fails. */
  tags?: string | null;
  /** Put the bundle in .cache/oct-bundles and pass --local-bundles; otherwise the stub curl serves `served` (default: the bundle). */
  local?: boolean;
  served?: string | null;
  /** Commit the catalog with rows for this bundle and make that origin/main first, then switch to `bundle` (a published release changing). */
  publishedBundle?: string;
  /** More catalog edits after the rows went in. */
  edit?: (catalog: string) => string;
  args?: string[];
};

const rowsFor = (fields: Fields, row421: Fields = {}, version = V) =>
  ['4.21', '4.22']
    .map((m) => {
      const f = { gitRef: `v${version}`, deployURL: SB_URL, minStorefront: '1.7.0', ...fields, ...(m === '4.21' ? row421 : {}) };
      return [
        `    - version: "${version}"`,
        `      channel: stable`,
        `      openshift: ["${m}"]`,
        `      image: ${Q}/${SB}:${version}-ocp${m}`,
        ...Object.entries(f)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => `      ${k}: "${v}"`),
      ].join('\n');
    })
    .join('\n');
const addRows = (catalog: string, rows: string) => catalog.replace(new RegExp(`(name: ${SB}\\n[\\s\\S]*?\\n {2}versions:\\n)`), `$1${rows}\n`);

/** security-check on a repository whose Storage Bench has 9.9.9 rows installing a module-owned bundle. */
function moduleCheck(opts: ModuleOpts = {}) {
  const dir = repo();
  const s = stubs(dir);
  const version = opts.version ?? V;
  const bundle = opts.bundle ?? sbBundle(version);
  const catalogPath = join(dir, 'catalog', 'community.yaml');
  const base = readFileSync(catalogPath, 'utf8');
  if (opts.publishedBundle !== undefined) {
    writeFileSync(catalogPath, addRows(base, rowsFor({ deploySHA256: sha(opts.publishedBundle) }, {}, version)));
    gitIn(dir, 'add', 'catalog');
    gitIn(dir, 'commit', '-q', '-m', 'publish');
    gitIn(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  const catalog = addRows(base, rowsFor({ deploySHA256: sha(bundle), ...opts.row }, opts.row421, version));
  writeFileSync(catalogPath, (opts.edit || ((c: string) => c))(catalog));

  const registry = opts.registry ?? Object.fromEntries(published(version).map((r) => [r, manifestOf(r)]));
  Object.entries(registry).forEach(([ref, body]) => s.serve(ref, body));
  if (opts.tags !== null) s.serve(GITHUB, opts.tags ?? tagLines({ [`v${version}`]: COMMIT }));
  const served = opts.served === undefined ? bundle : opts.served;
  if (served !== null) s.serve(SB_URL, served);
  const local = opts.local ?? false;
  if (local) {
    mkdirSync(join(dir, '.cache', 'oct-bundles'), { recursive: true });
    writeFileSync(join(dir, '.cache', 'oct-bundles', `${sha(bundle)}.yaml`), bundle);
  }
  const args = opts.args ?? ['--strict', ...(local ? ['--local-bundles'] : [])];
  return { dir, serve: s.serve, env: s.env, ...check(dir, args, s.env) };
}

const ID = `${SB} deploy/bundle.yaml@v${V}`;

describe('security-check.ts module-owned bundles', { timeout: 30_000 }, () => {
  it("passes --strict for rows at their tag's commit, pinned to the bundle's sha256, using the tool's baseline and review", () => {
    const r = moduleCheck();
    expect(r.out).toMatch(new RegExp(`${ID} +level=privileged`));
    expect(r.out).toContain('0 new finding(s)');
    expect(r.code).toBe(0);
  });

  it('with --local-bundles, reads the cache and skips the tag lookup (checks before the tag is pushed)', () => {
    const r = moduleCheck({ local: true, tags: null, served: null });
    expect(r.out).toContain(`Read from .cache/oct-bundles (--local-bundles; tag and URL not checked): ${ID}`);
    expect(r.code).toBe(0);
  });

  it('never reads the cache without --local-bundles: CI checks what the URL serves', () => {
    const r = moduleCheck({ local: true, served: null, args: ['--strict'] });
    expect(r.out).toContain(`(fetch failed: stub: no ${SB_URL})`);
    expect(r.out).toContain('STRICT MODE FAILED');
    expect(r.code).toBe(1);
  });

  it('is a hard failure, even without --strict, when the bytes, the tag or a same-named branch are wrong', () => {
    const bytes = moduleCheck({ served: `${sbBundle()}# changed\n`, args: [] });
    expect(bytes.out).toMatch(/x oct-storage-bench 9\.9\.9 \(4\.21\): .* has sha256 [0-9a-f]{64}, but the row's deploySHA256 is/);
    expect(bytes.code).toBe(1);
    const moved = moduleCheck({ tags: tagLines({ [`v${V}`]: 'd'.repeat(40) }), args: [] });
    expect(moved.out).toContain(`x ${SB} 9.9.9 (4.21): tag v9.9.9 of openshift-community-tools/${SB} names commit ${'d'.repeat(40)}, but the row's deployURL is at ${COMMIT}`);
    expect(moved.code).toBe(1);
    const branch = moduleCheck({ tags: `${tagLines({ [`v${V}`]: COMMIT })}${COMMIT}\trefs/heads/v${V}\n`, args: [] });
    expect(branch.out).toContain(`has a branch named v${V}`);
    expect(branch.code).toBe(1);
  });

  it("fails --strict for rows it can't check: tag not pushed, failed lookup, a tag instead of a commit, another repository, no sha256", () => {
    const cases: [ModuleOpts, string][] = [
      [{ tags: '' }, `has no tag v${V} (push it before the catalog pull request)`],
      [{ tags: null }, `can't list the tags of openshift-community-tools/${SB}: stub: no ${GITHUB}`],
      [{ row: { deployURL: urlAt(`v${V}`) } }, `URL ref v${V} is not a commit`],
      [{ row: { deployURL: SB_URL.replace(`/${SB}/`, '/oct-baremetal/') } }, `URL repository oct-baremetal is not the tool's spec.git repository ${SB}`],
      [{ row: { deployURL: SB_URL.replace('openshift-community-tools', 'someone-else') } }, 'not a file in an openshift-community-tools module repository'],
      [{ row: { deploySHA256: undefined } }, 'no deploySHA256 (64 lowercase hex characters) pins the file'],
    ];
    for (const [opts, reason] of cases) {
      const r = moduleCheck(opts);
      expect(r.out).toContain(reason);
      expect(r.out).toContain('STRICT MODE FAILED');
      expect(r.code).toBe(1);
    }
  });

  it('is a hard failure when the bundle breaks the module rules: unpinned image, minStorefront, kind, AUTH_MODE, --preview', () => {
    const hardFor = (opts: ModuleOpts) => moduleCheck({ ...opts, args: [] }).out;
    const unpinned = sbBundle().replace(/(oct-storage-bench-runner:9\.9\.9-ocp4\.22)@sha256:[0-9a-f]+/, '$1');
    expect(hardFor({ bundle: unpinned })).toContain(`x ${SB} 9.9.9 (4.21): Deployment/benchmark-runner: image ${Q}/${SB}-runner:9.9.9-ocp4.22 is not pinned`);
    expect(hardFor({ row: { minStorefront: '1.6.3' } })).toContain(`x ${SB} 9.9.9 (4.22): module-owned rows need versions[].minStorefront: "1.7.0" or newer`);
    const scc = `${sbBundle()}---\napiVersion: security.openshift.io/v1\nkind: SecurityContextConstraints\nmetadata: { name: x }\n`;
    expect(hardFor({ bundle: scc })).toContain('kind SecurityContextConstraints is not one the storefront can apply');
    const noPreserve = sbBundle().replace(/communitytools\.io\/preserve-env: "AUTH_MODE"/, 'communitytools.io/preserve-env: ""');
    expect(hardFor({ bundle: noPreserve })).toContain("Deployment/benchmark-runner: sets AUTH_MODE but doesn't list it in communitytools.io/preserve-env");
    expect(hardFor({ bundle: `# PREVIEW, not a release bundle\n${sbBundle()}` })).toContain('a --preview bundle is not a release bundle');
  });

  it("is a hard failure when the plugin storefront 1.7 runs is another build or version; unchecked when an image isn't public", () => {
    const rebuilt = { ...Object.fromEntries(published().map((p) => [p, manifestOf(p)])), [`${Q}/${SB}:${V}-ocp4.21`]: '{"other":"build"}' };
    const r = moduleCheck({ registry: rebuilt, args: [] });
    expect(r.out).toContain(`x ${SB} 9.9.9 (4.21): the row's image ${Q}/${SB}:${V}-ocp4.21 resolves to sha256:`);
    expect(r.out).not.toContain(`x ${SB} 9.9.9 (4.22): the row's image`);
    expect(r.code).toBe(1);

    const older = sbBundle('9.9.8');
    const registry = Object.fromEntries([...published(), ...published('9.9.8')].map((p) => [p, manifestOf(p)]));
    expect(moduleCheck({ bundle: older, registry, args: [] }).out).toContain(`the bundle's plugin image ${Q}/${SB}:9.9.8-ocp4.22@`);

    const privateTag = Object.fromEntries(published().filter((p) => !p.endsWith('4.21')).map((p) => [p, manifestOf(p)]));
    const u = moduleCheck({ registry: privateTag });
    expect(u.out).toContain(`? ${SB} 9.9.9 (4.21): can't resolve ${Q}/${SB}:${V}-ocp4.21 without credentials`);
    expect(u.out).not.toContain('HARD RULES FAILED');
    expect(u.code).toBe(1);
  });

  it("a packaged upstream project (spec.upstream): its rows name the upstream's plugin pinned; without spec.upstream they fail", () => {
    const UP = 'docker.io/upstream-org/bench-plugin:v3.1.4';
    const pinned = `${UP}@${digestOf(UP)}`;
    const bundle = sbBundle().replace(new RegExp(`${Q}/${SB}:${V}-ocp4\\.22@sha256:[0-9a-f]{64}`), pinned);
    const registry = { ...Object.fromEntries(published().map((r) => [r, manifestOf(r)])), [UP]: manifestOf(UP) };
    const rowImages = (c: string) => c.replace(new RegExp(`image: ${Q}/${SB}:${V}-ocp4\\.2[12]\\n`, 'g'), `image: ${pinned}\n`);
    const upstream = (c: string) =>
      rowImages(c).replace(
        new RegExp(`(name: ${SB}\\nspec:\\n)`),
        '$1  upstream: { git: "https://github.com/upstream-org/bench", author: "Jane Doe", issues: "https://github.com/upstream-org/bench/issues" }\n',
      );
    // Hard rules only: the new image repository is declaration drift, which --strict also reports.
    const ok = moduleCheck({ bundle, registry, edit: upstream, args: [] });
    expect(ok.out).not.toContain('HARD RULES FAILED');
    expect(ok.code).toBe(0);
    const plain = moduleCheck({ bundle, registry, edit: rowImages, args: [] });
    expect(plain.out).toContain(`the bundle's plugin image ${pinned} is not version ${V}`);
    expect(plain.code).toBe(1);
  });

  it('is a hard failure when the rows of a release differ, or the tool has no spec.security', () => {
    const other = sbBundle().replace('# The only cluster-scoped access', '# other');
    const r = moduleCheck({ row421: { deploySHA256: sha(other) }, args: [] });
    expect(r.out).toContain(`x ${SB} 9.9.9: its rows differ in deploySHA256`);
    expect(r.code).toBe(1);
    const noSecurity = moduleCheck({ edit: (c) => c.replace(new RegExp(`(name: ${SB}\\n[\\s\\S]*?)\\n {2}security:\\n(?: {4}.*\\n)+`), '$1\n'), args: [] });
    expect(noSecurity.out).toContain(`x ${SB}: module-owned rows need spec.security`);
    expect(noSecurity.code).toBe(1);
  });

  it('is a hard failure when a release published on origin/main changes its bundle', () => {
    expect(moduleCheck({ publishedBundle: sbBundle() }).code).toBe(0);
    const changed = sbBundle().replace('# The only cluster-scoped access', '# changed after release');
    const r = moduleCheck({ publishedBundle: sbBundle(), bundle: changed, args: [] });
    expect(r.out).toContain(`x ${SB} ${V}: a published release changed its deployURL or deploySHA256 (origin/main has ${SB_URL} ${sha(sbBundle())})`);
    expect(r.code).toBe(1);
  });

  it('checks every release as its own bundle, so an older release with new RBAC needs a review too', () => {
    const older = `${sbBundle('9.9.8')}---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-storage-bench-nodes }
rules:
  - apiGroups: [""]
    resources: ["nodes"]
    verbs: ["patch"]
`;
    const OLD = 'abcdef1234567890abcdef1234567890abcdef12';
    const r = moduleCheck({
      registry: Object.fromEntries([...published(), ...published('9.9.8')].map((p) => [p, manifestOf(p)])),
      tags: tagLines({ [`v${V}`]: COMMIT, 'v9.9.8': OLD }),
      edit: (c) => addRows(c, rowsFor({ deployURL: urlAt(OLD), deploySHA256: sha(older) }, {}, '9.9.8')),
    });
    // The stub curl serves one file per URL.
    const dir = r.dir;
    writeFileSync(join(dir, 'stub', urlAt(OLD).replace(/[/:@?]/g, '_')), older);
    const again = check(dir, ['--strict'], stubs(dir).env);
    expect(again.out).toMatch(new RegExp(`${SB} deploy/bundle.yaml@v9\\.9\\.8 .*NEW=`));
    expect(again.out).toContain(`~ ${SB} deploy/bundle.yaml@v9.9.8: bundle changed since its declaration was last reviewed`);
    expect(again.out).not.toContain(`~ ${ID}`);
    expect(again.out).not.toContain('no longer present');
    expect(again.code).toBe(1);
  });

  it('compares a release with the newest earlier reviewed release: identical passes, widened trips', () => {
    // 9.9.8 widened RBAC, was reviewed and accepted (its own baseline and review entries).
    const nodes = `---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: oct-storage-bench-nodes }
rules:
  - apiGroups: [""]
    resources: ["nodes"]
    verbs: ["patch"]
`;
    const first = moduleCheck({ version: '9.9.8', bundle: sbBundle('9.9.8') + nodes, args: ['--update-baseline'] });
    expect(first.code).toBe(0);
    expect(check(first.dir, ['--mark-reviewed', SB], first.env).code).toBe(0);
    expect(check(first.dir, ['--strict'], first.env).code).toBe(0);
    // A later release adds rows of its own at another commit.
    const NEXT = 'abcdef1234567890abcdef1234567890abcdef12';
    const release = (text: string) => {
      const catalogPath = join(first.dir, 'catalog', 'community.yaml');
      const catalog = readFileSync(catalogPath, 'utf8').replace(/\n {4}- version: "9\.9\.9"[\s\S]*?(?=\n {4}- version: "9\.9\.8")/, '');
      writeFileSync(catalogPath, addRows(catalog, rowsFor({ deployURL: urlAt(NEXT), deploySHA256: sha(text) }, {}, '9.9.9')));
      first.serve(urlAt(NEXT), text);
      first.serve(GITHUB, tagLines({ 'v9.9.8': COMMIT, 'v9.9.9': NEXT }));
      published().forEach((r) => first.serve(r, manifestOf(r)));
      return check(first.dir, ['--strict'], first.env);
    };
    const same = release(sbBundle('9.9.9') + nodes);
    expect(same.out).toMatch(new RegExp(`${ID} +level=`));
    expect(same.out).toContain('0 new finding(s)');
    expect(same.code).toBe(0);
    const widened = release(
      sbBundle('9.9.9') + nodes.replace('oct-storage-bench-nodes', 'oct-storage-bench-nodes2').replace('"patch"', '"delete"'),
    );
    expect(widened.out).toMatch(new RegExp(`${ID} .*NEW=`));
    expect(widened.out).toContain(`~ ${ID}: bundle changed since its declaration was last reviewed`);
    expect(widened.code).toBe(1);
  });

  it('fails --strict when it cannot compare module rows with origin/main', () => {
    const { dir, env } = moduleCheck();
    gitIn(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
    const r = check(dir, ['--strict'], env);
    expect(r.out).toContain("? module-owned rows: can't compare them with origin/main (");
    expect(r.out).toContain('run git fetch origin main');
    expect(r.code).toBe(1);
  });

  it("doesn't call an unreadable bundle's entries gone, and won't rewrite the baseline or review without it", () => {
    const { dir } = moduleCheck({ args: ['--mark-reviewed', SB] });
    const review = JSON.parse(readFileSync(join(dir, 'catalog', 'declaration-review.json'), 'utf8'));
    expect(review.tools[ID]).toBe(review.tools[SB]);
    const baselineFile = join(dir, 'catalog', 'security-baseline.json');
    const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
    baseline.tools[ID] = baseline.tools[SB];
    writeFileSync(baselineFile, JSON.stringify(baseline));
    rmSync(join(dir, 'stub'), { recursive: true });
    const s = stubs(dir); // no files: the lookup fails
    const r = check(dir, ['--strict'], s.env);
    expect(r.out).toContain(`can't list the tags of openshift-community-tools/${SB}`);
    expect(r.out).not.toContain('bundle removed');
    expect(r.out).not.toContain('review entry for a tool without a declared bundle');
    for (const args of [['--update-baseline'], ['--mark-reviewed', 'all']]) {
      const w = check(dir, args, s.env);
      expect(w.out).toContain("Can't read every module-owned bundle, so nothing was written");
      expect(w.code).toBe(1);
    }
    expect(JSON.parse(readFileSync(baselineFile, 'utf8')).tools[ID]).toEqual(baseline.tools[SB]);
  });
});
