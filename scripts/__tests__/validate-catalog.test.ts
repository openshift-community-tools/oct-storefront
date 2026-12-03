/**
 * scripts/validate-catalog.sh against fixture catalogs: each test copies the files the
 * script reads into a temporary repository, edits catalog/community.yaml, and runs the
 * copy offline (--skip-registry). Needs python3 with PyYAML, like the script.
 */
import { spawnSync } from 'child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const FILES = [
  'scripts/validate-catalog.sh',
  'scripts/gen-upgrade-yaml.py',
  'catalog',
  'deploy/install.yaml',
  'deploy/upgrade.yaml',
  'src/utils/catalog-actions.ts',
  'src/utils/catalog-types.ts',
  'src/utils/k8s-models.ts',
];
const SF_RAW = 'https://raw.githubusercontent.com/openshift-community-tools/oct-storefront/';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A copy of the repository whose catalog is `edit(real catalog)`, with storefront rows at their tags. */
function fixture(edit: (catalog: string) => string = (c) => c): string {
  const dir = mkdtempSync(join(tmpdir(), 'oct-validate-'));
  dirs.push(dir);
  for (const f of FILES) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  const path = join(dir, 'catalog', 'community.yaml');
  // Storefront rows as they are once they point at their own tags (no-op when they already do).
  const tagged = readFileSync(path, 'utf8').replace(
    /gitRef: (\S+)(\n\s+deployURL: https:\/\/raw\.githubusercontent\.com\/openshift-community-tools\/oct-storefront\/)main\//g,
    'gitRef: $1$2$1/',
  );
  writeFileSync(path, edit(tagged));
  return dir;
}

function run(dir: string, ...args: string[]) {
  const r = spawnSync('bash', [join(dir, 'scripts', 'validate-catalog.sh'), '--skip-registry', ...args], { cwd: dir, encoding: 'utf8' });
  // Strip colours so assertions read plainly.
  return { code: r.status, out: (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '') };
}

/** Appends a valid tool whose channel holds quotes and a Python-injection attempt. */
const QUOTED_TOOL = `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-quote-test
spec:
  displayName: 'Quote "test" tool'
  category: management
  versions:
    - version: "1.0.0"
      channel: 'x"y''''''+str(__import__("os").system("touch PWNED"))+'''''' '
      openshift: ["4.21"]
      image: quay.io/example/oct-quote-test:1.0.0-ocp4.21
    - version: "1.0.0"
      channel: "it's \\"quoted\\""
      openshift: ["4.22"]
      image: quay.io/example/oct-quote-test:1.0.0-ocp4.22
`;

describe('validate-catalog.sh', () => {
  it('passes on the real catalog (storefront rows at their tags)', () => {
    const r = run(fixture());
    expect(r.out).toContain('All checks passed');
    expect(r.code).toBe(0);
  });

  it('runs every check when catalog fields contain quotes, and never executes them', () => {
    const plain = run(fixture((c) => c + QUOTED_TOOL.replace(/channel: .*/g, 'channel: stable')));
    const dir = fixture((c) => c + QUOTED_TOOL);
    const quoted = run(dir);
    expect(quoted.code).toBe(0);
    expect(quoted.out).toBe(plain.out);
    expect(quoted.out).toContain('All (tool, version) pairs have both OCP minor rows');
    expect(existsSync(join(dir, 'PWNED'))).toBe(false);
  });

  it('still reports errors in rows that follow a quoted field', () => {
    const r = run(fixture((c) => c + QUOTED_TOOL.replace('oct-quote-test:1.0.0-ocp4.22', 'oct-quote-test:1.0.0-ocp4.21')));
    expect(r.out).toContain('oct-quote-test v1.0.0 ocp=4.22 image=quay.io/example/oct-quote-test:1.0.0-ocp4.21 should end with -ocp4.22');
    expect(r.code).toBe(1);
  });

  it('fails, without "All checks passed", when the catalog cannot be parsed', () => {
    const r = run(fixture((c) => `${c}\n---\nmetadata: {name: [unclosed\n`));
    expect(r.out).toContain('the catalog was NOT validated');
    expect(r.out).not.toContain('All checks passed');
    expect(r.code).toBe(2);
  });

  it('fails when a storefront row installs from a branch instead of its gitRef', () => {
    const toMain = (c: string) => c.replace(`${SF_RAW}v1.6.3/deploy/upgrade.yaml`, `${SF_RAW}main/deploy/upgrade.yaml`);
    const r = run(fixture(toMain));
    expect(r.out).toMatch(/ERROR: oct-storefront rows whose deployURL is not .*: 1\.6\.3 $/m);
    expect(r.code).toBe(1);

    const skipped = run(fixture(toMain), '--skip-self-row-ref-check');
    expect(skipped.out).toContain('(not failing: --skip-self-row-ref-check)');
    expect(skipped.code).toBe(0);
  });

  describe('check 5 with module-owned rows (the bundled file stays frozen)', () => {
    const sbRows = (extra: string) =>
      ['4.21', '4.22']
        .map(
          (m) =>
            `    - version: "9.9.9"\n      channel: stable\n      openshift: ["${m}"]\n` +
            `      image: quay.io/openshift-community-tools/oct-storage-bench:9.9.9-ocp${m}\n      gitRef: v9.9.9\n${extra}`,
        )
        .join('');
    const addSbRows = (extra: string) => (c: string) =>
      c.replace(/(name: oct-storage-bench\n[\s\S]*?\n {2}versions:\n)/, `$1${sbRows(extra)}`);
    const own =
      `      deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-storage-bench/${'c'.repeat(40)}/deploy/bundle.yaml\n` +
      `      deploySHA256: "${'a'.repeat(64)}"\n      minStorefront: "1.7.0"\n`;

    it('accepts a newer row that brings its own bundle', () => {
      const r = run(fixture(addSbRows(own)));
      expect(r.out).toContain('OK:    oct-storage-bench: deploy plugin image matches the newest catalog row without its own manifest');
      expect(r.out).toContain('All checks passed');
      expect(r.code).toBe(0);
    });

    it('treats a blank deployYAML as no manifest, as the storefront does', () => {
      const r = run(fixture(addSbRows('      deployYAML: "  "\n')));
      expect(r.out).toContain('ERROR: oct-storage-bench: deploy=');
      expect(r.code).toBe(1);
    });

    it('fails a row that sets both deployYAML and deployURL (the public catalog carries only the URL)', () => {
      const r = run(fixture(addSbRows(`${own}      deployYAML: "apiVersion: v1"\n`)));
      expect(r.out).toContain('ERROR: oct-storage-bench 9.9.9: sets both deployYAML and deployURL; set only one');
      expect(r.code).toBe(1);
    });

    it('still fails a bundled file behind its newest row without a manifest', () => {
      const r = run(fixture(addSbRows('')));
      expect(r.out).toContain(
        'ERROR: oct-storage-bench: deploy=quay.io/openshift-community-tools/oct-storage-bench:0.2.0-ocp4.22 vs catalog=quay.io/openshift-community-tools/oct-storage-bench:9.9.9-ocp4.22',
      );
      expect(r.code).toBe(1);
    });
  });

  it('reads the kinds older storefronts cannot apply from KIND_SINCE when checking upgrade.yaml', () => {
    const dir = fixture();
    const upgrade = join(dir, 'deploy', 'upgrade.yaml');
    writeFileSync(upgrade, `${readFileSync(upgrade, 'utf8')}---\napiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: { name: x }\n`);
    const r = run(dir);
    expect(r.out).toContain('ERROR: deploy/upgrade.yaml has kinds older storefronts cannot apply when they update themselves: NetworkPolicy (storefront 1.6.0)');
    expect(r.code).toBe(1);
  });

  it('fails when a storefront row has a deployURL at a different tag', () => {
    const r = run(fixture((c) => c.replace(`gitRef: v1.6.2\n      deployURL: ${SF_RAW}v1.6.2/`, `gitRef: v1.6.2\n      deployURL: ${SF_RAW}v1.6.3/`)));
    expect(r.out).toMatch(/deployURL is not .*: 1\.6\.2 $/m);
    expect(r.code).toBe(1);
  });
});
