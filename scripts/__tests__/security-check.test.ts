/**
 * scripts/security-check.ts end to end, in a throwaway git repository holding a copy of
 * the checker, src/utils and the catalog, with the storefront's own rows reduced to
 * STOREFRONT_VERSION at its tag. Proves the storefront's deployURL is checked at the
 * row's gitRef tag, not at the working tree.
 */
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalBundle } from '../../src/utils/bundle-fingerprint';
import { STOREFRONT_VERSION } from '../../src/utils/catalog-types';

const ROOT = join(__dirname, '..', '..');
const TAG = `v${STOREFRONT_VERSION}`;
const RAW = 'https://raw.githubusercontent.com/openshift-community-tools/oct-storefront';
const SECRET = '---\napiVersion: v1\nkind: Secret\nmetadata: { name: leaked, namespace: oct-storefront }\nstringData: { password: x }\n';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * A repository whose tag TAG holds `tagged` as deploy/upgrade.yaml (default: the real
 * one) and whose working tree holds the real one; storefront rows point at `ref`. With
 * `older`, an earlier commit tagged v0.0.1 holds that upgrade.yaml and has a row too.
 */
function repo(opts: { tagged?: string; ref?: string; older?: string } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'oct-security-check-'));
  dirs.push(dir);
  for (const f of ['scripts/security-check.ts', 'scripts/repo-url.ts', 'src/utils', 'catalog', 'deploy/upgrade.yaml']) {
    cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n');

  const catalogPath = join(dir, 'catalog', 'community.yaml');
  const docs = readFileSync(catalogPath, 'utf8').split(/^---$/m);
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
  const reviewFile = join(dir, 'catalog', 'declaration-review.json');
  const review = JSON.parse(readFileSync(reviewFile, 'utf8'));
  review.tools['oct-storefront deploy/upgrade.yaml'] = `sha256:${createHash('sha256').update(canonicalBundle(opts.tagged ?? real)).digest('hex')}`;
  writeFileSync(reviewFile, JSON.stringify(review));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      stdio: 'ignore',
    });
  git('init', '-q');
  if (opts.older !== undefined) {
    writeFileSync(upgrade, opts.older);
    git('add', '.');
    git('commit', '-q', '-m', 'old release');
    git('tag', 'v0.0.1');
  }
  writeFileSync(upgrade, opts.tagged ?? real);
  git('add', '.');
  git('commit', '-q', '-m', 'release');
  git('tag', TAG);
  writeFileSync(upgrade, real);
  return dir;
}

function check(dir: string) {
  const r = spawnSync(join(dir, 'node_modules', '.bin', 'tsx'), [join(dir, 'scripts', 'security-check.ts'), '--strict'], {
    cwd: dir,
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('security-check.ts deployURLs into this repository', () => {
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
});
