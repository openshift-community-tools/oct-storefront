/**
 * scripts/validate-catalog.sh against fixture catalogs: each test copies the files the
 * script reads into a temporary repository, edits catalog/community.yaml, and runs the
 * copy offline (--skip-registry). Needs python3 with PyYAML, like the script.
 * community.yaml is generated from catalog/tools/ (scripts/gen-catalog.py); a fixture
 * that edits it directly runs with --skip-gen-check.
 */
import { spawnSync } from 'child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

// These tests run synchronous subprocesses, which block this worker's event loop. Yield one turn
// after each test so Vitest's progress messages are answered; otherwise a long file can exceed
// its 60 s RPC timeout on a slow CI runner ("Timeout calling onTaskUpdate").
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const ROOT = join(__dirname, '..', '..');
const FILES = [
  'scripts/validate-catalog.sh',
  'scripts/gen-upgrade-yaml.py',
  'scripts/gen-catalog.py',
  'scripts/plugin-manifest-check.py',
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
  // A community.yaml edited in place no longer matches catalog/tools/: skip only that check.
  const edited = readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8') !== readFileSync(join(ROOT, 'catalog', 'community.yaml'), 'utf8');
  if (edited) args.push('--skip-gen-check');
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
  git: https://github.com/example/oct-quote-test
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

// Each test runs the script (python3 and a copy of the repository): give slow CI runners room.
describe('validate-catalog.sh', { timeout: 30_000 }, () => {
  it('passes on the real catalog (storefront rows at their tags)', () => {
    const r = run(fixture());
    expect(r.out).toContain('OK:    catalog/community.yaml matches catalog/tools/');
    expect(r.out).toContain('All checks passed');
    expect(r.code).toBe(0);
  });

  it('skips the plugin manifest checks offline (they read the images; plugin-manifest-check.test.ts covers them)', () => {
    const r = run(fixture());
    expect(r.out).toContain('Skipping plugin manifest checks (--skip-registry)');
  });

  it('fails a tool with nowhere to report issues (its tile\'s "Report an issue" needs a GitHub repository or spec.upstream.issues)', () => {
    const r = run(fixture((c) => c.replace('git: https://github.com/openshift-community-tools/oct-banner\n', 'git: https://gitlab.com/someone/oct-banner\n')));
    expect(r.out).toContain("ERROR: oct-banner: has nowhere to report issues: spec.git must be its GitHub repository (https://github.com/<owner>/<repo>, got 'https://gitlab.com/someone/oct-banner'), or set spec.upstream.issues");
    expect(r.out).not.toContain('All checks passed');
    expect(r.code).not.toBe(0);
  });

  it('passes every current tool (Resource Relationships reports through spec.upstream.issues)', () => {
    const r = run(fixture());
    expect(r.out).toMatch(/every tool's tile can open a new issue \(\d+ tools/);
  });

  describe('generated catalog (catalog/tools/<id>.yaml)', () => {
    const toolFile = (dir: string, id: string) => join(dir, 'catalog', 'tools', `${id}.yaml`);
    const regenerate = (dir: string, ...args: string[]) => spawnSync('python3', [join(dir, 'scripts', 'gen-catalog.py'), ...args], { cwd: dir, encoding: 'utf8' });
    const rename = (dir: string) => writeFileSync(toolFile(dir, 'oct-hello-world'), readFileSync(toolFile(dir, 'oct-hello-world'), 'utf8').replace(/displayName: .*/, 'displayName: Renamed'));
    /** validate-catalog.sh with the generated-catalog check on, even for an edited community.yaml. */
    const validate = (dir: string) => {
      const r = spawnSync('bash', [join(dir, 'scripts', 'validate-catalog.sh'), '--skip-registry'], { cwd: dir, encoding: 'utf8' });
      return { code: r.status, out: (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '') };
    };
    const catalog = (dir: string) => join(dir, 'catalog', 'community.yaml');

    it('fails when a tool file changed and community.yaml was not regenerated', () => {
      const dir = fixture();
      rename(dir);
      const r = run(dir);
      expect(r.out).toContain('ERROR: catalog/community.yaml is out of date with catalog/tools/ or a tool file is invalid (run scripts/gen-catalog.py)');
      expect(r.code).toBe(1);
    });

    it('passes once community.yaml is regenerated, and regenerating again changes nothing', () => {
      const dir = fixture();
      rename(dir);
      expect(regenerate(dir).status).toBe(0);
      const once = readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8');
      expect(once).toContain('displayName: Renamed');
      expect(regenerate(dir, '--check').status).toBe(0);
      expect(regenerate(dir).status).toBe(0);
      expect(readFileSync(join(dir, 'catalog', 'community.yaml'), 'utf8')).toBe(once);
      const r = validate(dir);
      expect(r.out).toContain('matches catalog/tools/');
      expect(r.code).toBe(0);
    });

    it('fails when community.yaml is edited by hand, and --check says what to run', () => {
      const dir = fixture();
      writeFileSync(catalog(dir), readFileSync(catalog(dir), 'utf8').replace('displayName: Hello World', 'displayName: Edited'));
      const r = validate(dir);
      expect(r.out).toContain('ERROR: catalog/community.yaml is out of date with catalog/tools/ or a tool file is invalid (run scripts/gen-catalog.py)');
      expect(r.out).toContain('catalog/community.yaml is out of date; run scripts/gen-catalog.py');
      expect(r.out).toContain('+  displayName: Hello World');
      expect(r.code).toBe(1);
    });

    it('compares bytes: a CRLF community.yaml is out of date, and a CRLF tool file is refused', () => {
      const dir = fixture();
      const lf = readFileSync(catalog(dir), 'utf8');
      writeFileSync(catalog(dir), lf.replace(/\n/g, '\r\n'));
      expect(regenerate(dir, '--check').status).toBe(1);
      writeFileSync(catalog(dir), lf);
      writeFileSync(toolFile(dir, 'oct-hello-world'), readFileSync(toolFile(dir, 'oct-hello-world'), 'utf8').replace(/\n/g, '\r\n'));
      const r = regenerate(dir);
      expect(r.stderr).toContain('catalog/tools/oct-hello-world.yaml: use LF line endings');
      expect(r.status).toBe(1);
    });

    it('refuses duplicate keys and names the file on a YAML error', () => {
      const dir = fixture();
      const text = readFileSync(toolFile(dir, 'oct-hello-world'), 'utf8');
      writeFileSync(toolFile(dir, 'oct-hello-world'), text.replace('spec:\n', 'spec:\n  category: x\n  category: y\n'));
      let r = regenerate(dir);
      expect(r.stderr).toMatch(/^catalog\/tools\/oct-hello-world\.yaml: .*duplicate key 'category'/s);
      expect(r.stderr).not.toContain('Traceback');
      writeFileSync(toolFile(dir, 'oct-hello-world'), `${text}  bad: [unclosed\n`);
      r = regenerate(dir);
      expect(r.stderr).toMatch(/^catalog\/tools\/oct-hello-world\.yaml: /);
      expect(r.stderr).not.toContain('Traceback');
      expect(r.status).toBe(1);
    });

    it('refuses unknown arguments instead of writing', () => {
      const dir = fixture();
      rename(dir);
      const before = readFileSync(catalog(dir), 'utf8');
      const r = regenerate(dir, '--chek');
      expect(r.stderr).toContain('usage: scripts/gen-catalog.py [--check]');
      expect(r.status).toBe(1);
      expect(readFileSync(catalog(dir), 'utf8')).toBe(before);
    });

    it('orders tools by id, not by file name', () => {
      const dir = fixture();
      writeFileSync(toolFile(dir, 'oct-hello'), readFileSync(toolFile(dir, 'oct-hello-world'), 'utf8').replace('name: oct-hello-world', 'name: oct-hello'));
      expect(regenerate(dir).status).toBe(0);
      const names = [...readFileSync(catalog(dir), 'utf8').matchAll(/^  name: (\S+)$/gm)].map((m) => m[1]);
      expect(names.indexOf('oct-hello')).toBe(names.indexOf('oct-hello-world') - 1);
    });

    it('refuses a tool file not named after its tool, or holding more than one document', () => {
      const dir = fixture();
      const text = readFileSync(toolFile(dir, 'oct-hello-world'), 'utf8');
      writeFileSync(toolFile(dir, 'oct-hello'), text);
      expect(regenerate(dir).stderr).toContain("catalog/tools/oct-hello.yaml: metadata.name is 'oct-hello-world'");
      rmSync(toolFile(dir, 'oct-hello'));
      writeFileSync(toolFile(dir, 'oct-hello-world'), `${text}---
${text}`);
      const r = regenerate(dir);
      expect(r.stderr).toContain('catalog/tools/oct-hello-world.yaml: must hold exactly one document');
      expect(r.status).toBe(1);
      expect(run(dir).code).toBe(1);
    });
  });

  it('runs every check when catalog fields contain quotes, and never executes them', () => {
    const plain = run(fixture((c) => c + QUOTED_TOOL.replace(/channel: .*/g, 'channel: stable')));
    const dir = fixture((c) => c + QUOTED_TOOL);
    const quoted = run(dir);
    expect(quoted.code).toBe(0);
    expect(quoted.out).toBe(plain.out);
    expect(quoted.out).toContain('Every (tool, version) has a row for each OpenShift minor it supports');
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
    // Every catalog minor: oct-storage-bench already lists 5.0, so a newer version needs it too.
    const sbRows = (extra: string) =>
      ['4.21', '4.22', '5.0']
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

    it('prints one line per tool whose rows bring their own manifest, without the storefront', () => {
      const r = run(fixture(addSbRows(own)));
      // The published module releases plus 9.9.9 (the fixture) bring their own bundle; the count
      // grows with every release, so only the newest version is fixed here.
      expect(r.out).toMatch(/OK: {4}oct-storage-bench: \d+ version\(s\) up to 9\.9\.9 bring their own manifest \(security-check checks module-owned bundles\)/);
      expect(r.out).not.toMatch(/oct-storefront: \d+ version\(s\) up to/);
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

  it("fails when deploy/install.yaml's cache ConfigMap carries a catalog copy", () => {
    const dir = fixture();
    const install = join(dir, 'deploy', 'install.yaml');
    const text = readFileSync(install, 'utf8');
    expect(text).toMatch(/name: community-tools-cache\n[\s\S]*?data: \{\}\n---/);
    writeFileSync(install, text.replace(/(name: community-tools-cache\n[\s\S]*?)data: \{\}\n/, '$1data:\n  community.yaml: |\n    kind: CommunityTool\n  sync.json: "{}"\n'));
    const r = run(dir);
    expect(r.out).toContain("ERROR: deploy/install.yaml's community-tools-cache ConfigMap sets community.yaml sync.json");
    expect(r.code).toBe(1);
  });

  it("fails when deploy/install.yaml's external tools ConfigMap sets tools.yaml (a re-apply would empty the list)", () => {
    const dir = fixture();
    const install = join(dir, 'deploy', 'install.yaml');
    const text = readFileSync(install, 'utf8');
    expect(text).toMatch(/name: community-tools-external\n[\s\S]*?data: \{\}\n---/);
    writeFileSync(install, text.replace(/(name: community-tools-external\n[\s\S]*?)data: \{\}\n/, '$1data:\n  tools.yaml: ""\n'));
    const r = run(dir);
    expect(r.out).toContain("ERROR: deploy/install.yaml's community-tools-external ConfigMap sets tools.yaml: leave its data empty");
    expect(r.out).not.toContain("community-tools-cache ConfigMap sets");
    expect(r.code).toBe(1);
  });

  it('fails when a storefront row has a deployURL at a different tag', () => {
    const r = run(fixture((c) => c.replace(`gitRef: v1.6.2\n      deployURL: ${SF_RAW}v1.6.2/`, `gitRef: v1.6.2\n      deployURL: ${SF_RAW}v1.6.3/`)));
    expect(r.out).toMatch(/deployURL is not .*: 1\.6\.2 $/m);
    expect(r.code).toBe(1);
  });

  // ── Tools that support only some OpenShift minors (spec.minOpenShift / maxOpenShift) ──

  /** A plugin-only tool with rows for `minors`, and the spec-level range given. */
  const rangedTool = (range: string, minors: string[], image = (m: string) => `quay.io/example/oct-range:1.0.0-ocp${m}`) => `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-range
spec:
  displayName: Range
  category: management
  git: https://github.com/example/oct-range
${range}  versions:
${minors.map((m) => `    - version: "1.0.0"\n      channel: stable\n      openshift: ["${m}"]\n      image: ${image(m)}\n`).join('')}`;

  it('requires rows only for the catalog minors within spec.minOpenShift/maxOpenShift', () => {
    expect(run(fixture((c) => c + rangedTool('  minOpenShift: "4.22"\n', ['4.22']))).code).toBe(0);
    expect(run(fixture((c) => c + rangedTool('  maxOpenShift: "4.21"\n', ['4.21']))).code).toBe(0);
    // Without a range (or with one covering both), both minors as before.
    const both = run(fixture((c) => c + rangedTool('  minOpenShift: "4.21"\n', ['4.22'])));
    expect(both.out).toContain('ERROR: oct-range v1.0.0 has no openshift 4.21 row');
    expect(both.code).toBe(1);
    expect(run(fixture((c) => c + rangedTool('', ['4.22']))).out).toContain('ERROR: oct-range v1.0.0 has no openshift 4.21 row');
  });

  it('fails a row outside the range, a range that leaves no catalog minor, and a range that is not a minor', () => {
    let r = run(fixture((c) => c + rangedTool('  minOpenShift: "4.22"\n', ['4.21', '4.22'])));
    expect(r.out).toContain("ERROR: oct-range v1.0.0 has an openshift 4.21 row, outside the tool's spec.minOpenShift/maxOpenShift (4.22..-)");
    expect(r.code).toBe(1);
    r = run(fixture((c) => c + rangedTool('  minOpenShift: "5.1"\n', ['4.22'])));
    expect(r.out).toContain("ERROR: oct-range: spec.minOpenShift/maxOpenShift (5.1..-) leaves none of the catalog's OpenShift minors (4.21, 4.22, 5.0)");
    r = run(fixture((c) => c + rangedTool('  minOpenShift: "latest"\n', ['4.22'])));
    expect(r.out).toContain('ERROR: oct-range: spec.minOpenShift/maxOpenShift (latest..-) is not <major>.<minor>');
    expect(r.code).toBe(1);
  });

  it('reads a range covering only a rolling minor the tool lists no row for yet as a range, not as one that leaves none', () => {
    const r = run(fixture((c) => c + rangedTool('  minOpenShift: "5.0"\n', ['4.22'])));
    expect(r.out).not.toContain('leaves none');
    expect(r.out).toContain("ERROR: oct-range v1.0.0 has an openshift 4.22 row, outside the tool's spec.minOpenShift/maxOpenShift (5.0..-)");
    expect(r.code).toBe(1);
  });

  // ── A rolling minor (ROLLING_MINORS, 5.0): required from a tool's first version that lists it on ──

  /** A plugin-only tool with, for each [version, minors], a row per minor. */
  const rollingTool = (versions: [string, string[]][]) => `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-rolling
spec:
  displayName: Rolling
  category: management
  git: https://github.com/example/oct-rolling
  versions:
${versions
  .flatMap(([v, minors]) => minors.map((m) => `    - version: "${v}"\n      channel: stable\n      openshift: ["${m}"]\n      image: quay.io/example/oct-rolling:${v}-ocp${m}\n`))
  .join('')}`;
  const NOTE_50 = /^note: {2}no OpenShift 5\.0 rows yet: (.*)$/m;

  /** A plugin-only tool from another author: one row naming its own release image, pinned, for every minor it supports. */
  const PIN_DIGEST = 'a'.repeat(64);
  const pinnedTool = (image: string, minors = ['4.22', '5.0']) => `
---
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-pinned
spec:
  displayName: Pinned
  category: network
  git: https://github.com/example/pinned
  consolePlugin: pinned
  minOpenShift: "4.22"
  versions:
    - version: "1.0.9"
      channel: stable
      openshift: [${minors.map((m) => `"${m}"`).join(', ')}]
      image: ${image}
`;

  it('accepts a plugin-only row naming the author\'s release image pinned by digest, for every minor it lists', () => {
    const r = run(fixture((c) => c + pinnedTool(`quay.io/example/pinned:v1.0.9@sha256:${PIN_DIGEST}`)));
    expect(r.out).not.toMatch(/oct-pinned.*(should end with|names the plugin by the tag|pinned plugin image|has no openshift)/);
    expect(r.out).toContain('All checks passed');
    expect(r.code).toBe(0);
  });

  it('still requires a row for each minor the tool supports when the image is pinned', () => {
    const r = run(fixture((c) => c + pinnedTool(`quay.io/example/pinned:v1.0.9@sha256:${PIN_DIGEST}`, ['5.0'])));
    expect(r.out).toContain('ERROR: oct-pinned v1.0.9 has no openshift 4.22 row');
  });

  it('refuses a pinned plugin image without its registry or release tag, or pinned at latest', () => {
    for (const [image, msg] of [
      [`example/pinned:v1.0.9@sha256:${PIN_DIGEST}`, 'a pinned plugin image is registry/repo:tag@sha256:<64 hex>'],
      [`quay.io/example/pinned@sha256:${PIN_DIGEST}`, 'a pinned plugin image is registry/repo:tag@sha256:<64 hex>'],
      [`quay.io/example/pinned:v1.0.9@sha256:${'a'.repeat(10)}`, 'a pinned plugin image is registry/repo:tag@sha256:<64 hex>'],
      [`quay.io/example/pinned:latest@sha256:${PIN_DIGEST}`, 'pin a release tag, not latest'],
    ]) {
      const r = run(fixture((c) => c + pinnedTool(image)));
      expect(r.out, image).toContain(`ERROR: oct-pinned v1.0.9 image=${image}: ${msg}`);
      expect(r.code, image).not.toBe(0);
    }
  });

  it('requires 5.0 from the first version that lists it on, without backfilling older versions', () => {
    const r = run(fixture((c) => c + rollingTool([['1.1.0', ['4.21', '4.22', '5.0']], ['1.0.0', ['4.21', '4.22']]])));
    expect(r.out).not.toContain('oct-rolling v1.0.0 has no openshift 5.0 row');
    expect(r.out).toContain('Every (tool, version) has a row for each OpenShift minor it supports, with the right image');
    expect(r.out.match(NOTE_50)?.[1] ?? '').not.toMatch(/\boct-rolling\b/);
    expect(r.out).toContain('All checks passed');
    expect(r.code).toBe(0);
  });

  it('fails a version after the first one with a 5.0 row that has no 5.0 row', () => {
    const r = run(fixture((c) => c + rollingTool([['1.2.0', ['4.21', '4.22']], ['1.1.0', ['4.21', '4.22', '5.0']], ['1.0.0', ['4.21', '4.22']]])));
    expect(r.out).toContain('ERROR: oct-rolling v1.2.0 has no openshift 5.0 row');
    expect(r.out).not.toContain('oct-rolling v1.0.0 has no openshift 5.0 row');
    expect(r.out).not.toContain('All checks passed');
    expect(r.code).toBe(1);
  });

  it('notes, without failing, a tool that lists no 5.0 rows yet', () => {
    const r = run(fixture((c) => c + rollingTool([['1.1.0', ['4.21', '4.22']], ['1.0.0', ['4.21', '4.22']]])));
    expect(r.out).toMatch(NOTE_50);
    expect(r.out.match(NOTE_50)![1].split(', ')).toContain('oct-rolling');
    expect(r.out).not.toContain('has no openshift 5.0 row');
    expect(r.out).toContain('Every (tool, version) has a row for each OpenShift minor it supports, with the right image');
    expect(r.out).toContain('All checks passed');
    expect(r.code).toBe(0);
  });

  // ── Packaged upstream projects (spec.upstream) ──

  const D = 'a'.repeat(64);
  const MODULE = `      deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-range/${'c'.repeat(40)}/deploy/bundle.yaml\n      deploySHA256: "${'b'.repeat(64)}"\n      minStorefront: "1.7.0"\n`;
  const upstreamTool = (upstream: string, image = `quay.io/upstream-org/console-plugin:v0.3.0@sha256:${D}`, rowExtra = MODULE) =>
    rangedTool(`  minOpenShift: "4.22"\n${upstream}`, ['4.22'], () => image).replace(/(image: .*\n)$/, `$1${rowExtra}`);
  const UPSTREAM = '  upstream:\n    git: https://github.com/upstream-org/project\n    author: Jane Doe\n    issues: https://github.com/upstream-org/project/issues\n';

  it('accepts a packaged upstream project: the row names the upstream plugin pinned by digest, without -ocp<minor>', () => {
    const r = run(fixture((c) => c + upstreamTool(UPSTREAM)));
    expect(r.out).toContain('OK:    oct-range: packaged upstream project, by Jane Doe (https://github.com/upstream-org/project)');
    expect(r.code).toBe(0);
  });

  it("fails a module-owned upstream row whose image isn't pinned", () => {
    const r = run(fixture((c) => c + upstreamTool(UPSTREAM, 'quay.io/upstream-org/console-plugin:v0.3.0')));
    expect(r.out).toContain(
      "ERROR: oct-range v1.0.0 image=quay.io/upstream-org/console-plugin:v0.3.0: a packaged upstream project's row names the plugin pinned as registry/repo:tag@sha256:<digest>",
    );
    expect(r.code).toBe(1);
  });

  // ── spec.upstream on plugin-only rows: credit only ──

  const PLUGIN_ONLY_IMAGE = 'quay.io/jane/oct-range:1.0.0-ocp4.22';
  const HINT = "(spec.upstream is credit only on a plugin-only row, whose image is the plugin's <version>-ocp<minor> tag;";

  it('accepts spec.upstream on a tool whose rows are plugin-only, as credit: the image is the usual public combined tag', () => {
    const r = run(fixture((c) => c + upstreamTool(UPSTREAM, PLUGIN_ONLY_IMAGE, '')));
    expect(r.out).toContain('OK:    oct-range: plugin-only, upstream credit, by Jane Doe (https://github.com/upstream-org/project)');
    expect(r.out).toContain('Every (tool, version) has a row for each OpenShift minor it supports, with the right image');
    expect(r.out).toContain('All checks passed');
    expect(r.code).toBe(0);
    // Both minors, as for any plugin-only tool without a range.
    const both = rangedTool(UPSTREAM, ['4.21', '4.22'], (m) => `quay.io/jane/oct-range:1.0.0-ocp${m}`);
    expect(run(fixture((c) => c + both)).code).toBe(0);
  });

  /** The same tool under the name oct-range-<i>, so one run checks several. */
  const named = (tool: string, i: number) => tool.replace('name: oct-range\n', `name: oct-range-${i}\n`);

  it('keeps the plugin-only image rules on such rows: an unpinned image not tagged <version>-ocp<minor> fails, as without spec.upstream', () => {
    const cases = [
      'quay.io/upstream-org/console-plugin:v0.3.0', // the upstream's own tag, unpinned
      'quay.io/jane/oct-range:1.0.0-ocp4.21', // another minor's tag
    ];
    const r = run(fixture((c) => c + cases.map((image, i) => named(upstreamTool(UPSTREAM, image, ''), i)).join('')));
    // Refused exactly where a plugin-only row without spec.upstream is.
    const plain = run(fixture((c) => c + cases.map((image, i) => named(upstreamTool('', image, ''), i)).join('')));
    cases.forEach((image, i) => {
      expect(r.out, image).toContain(`ERROR: oct-range-${i} v1.0.0 ocp=4.22 image=${image} should end with -ocp4.22 ${HINT}`);
      expect(plain.out, image).toContain(`ERROR: oct-range-${i} v1.0.0 ocp=4.22 image=${image} should end with -ocp4.22\n`);
    });
    expect(r.code).toBe(1);
    expect(plain.out).not.toContain(HINT);
    expect(plain.code).toBe(1);
  });

  it('accepts a pinned image on such rows, as without spec.upstream (the pinned-image standard)', () => {
    const cases = [
      `quay.io/upstream-org/console-plugin:v0.3.0@sha256:${D}`, // the author's own release, pinned
      `${PLUGIN_ONLY_IMAGE}@sha256:${D}`, // the -ocp tag, pinned
    ];
    const r = run(fixture((c) => c + cases.map((image, i) => named(upstreamTool(UPSTREAM, image, ''), i)).join('')));
    cases.forEach((image, i) => expect(r.out, image).not.toMatch(new RegExp(`oct-range-${i} v1\\.0\\.0.*image=`)));
    expect(r.out).toContain('All checks passed');
  });

  it('fails a row of an upstream tool that is neither module-owned nor plugin-only', () => {
    const cases = [
      [`      deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-range/${'c'.repeat(40)}/deploy/bundle.yaml\n`, 'deployURL'],
      [`      deploySHA256: "${'b'.repeat(64)}"\n`, 'deploySHA256'],
      ['      deployYAML: "apiVersion: v1"\n', 'deployYAML'],
    ];
    const r = run(fixture((c) => c + cases.map(([extra], i) => named(upstreamTool(UPSTREAM, PLUGIN_ONLY_IMAGE, extra), i)).join('')));
    cases.forEach(([, fields], i) => {
      expect(r.out, fields).toContain(
        `ERROR: oct-range-${i} v1.0.0: a row of a tool with spec.upstream is module-owned (deployURL and deploySHA256) or plugin-only (no deployURL, deploySHA256 or deployYAML), but this one sets only ${fields}`,
      );
    });
    expect(r.code).toBe(1);
    // A blank deployYAML is no manifest, as in the storefront: still plugin-only.
    expect(run(fixture((c) => c + upstreamTool(UPSTREAM, PLUGIN_ONLY_IMAGE, '      deployYAML: "  "\n'))).code).toBe(0);
  });

  it('counts manifest fields as the storefront reads them, trimmed: a blank deployURL or sha is none', () => {
    const url = `      deployURL: https://raw.githubusercontent.com/openshift-community-tools/oct-range/${'c'.repeat(40)}/deploy/bundle.yaml\n`;
    const sha = `      deploySHA256: "${'b'.repeat(64)}"\n`;
    const cases = [
      [`      deployURL: " "\n${sha}`, 'deploySHA256'],
      [`${url}      deploySHA256: "  "\n`, 'deployURL'],
    ];
    const r = run(fixture((c) => c + cases.map(([extra], i) => named(upstreamTool(UPSTREAM, undefined, extra), i)).join('')));
    cases.forEach(([, fields], i) => {
      expect(r.out, fields).toContain(`ERROR: oct-range-${i} v1.0.0: a row of a tool with spec.upstream is module-owned (deployURL and deploySHA256) or plugin-only (no deployURL, deploySHA256 or deployYAML), but this one sets only ${fields}`);
      // Not a packaged upstream project: no row is module-owned.
      expect(r.out).toContain(`OK:    oct-range-${i}: plugin-only, upstream credit, by Jane Doe`);
    });
    expect(r.code).toBe(1);
  });

  it('refuses spec.deployURL and spec.deployYAML on a tool with spec.upstream', () => {
    const toolLevel = (field: string) => upstreamTool(UPSTREAM, PLUGIN_ONLY_IMAGE, '').replace('  minOpenShift: "4.22"\n', `  minOpenShift: "4.22"\n${field}`);
    const r = run(
      fixture(
        (c) =>
          c +
          named(toolLevel(`  deployURL: https://raw.githubusercontent.com/jane/oct-range/${'c'.repeat(40)}/deploy/bundle.yaml\n`), 0) +
          named(toolLevel('  deployYAML: "apiVersion: v1"\n'), 1),
      ),
    );
    expect(r.out).toContain('ERROR: oct-range-0: a tool with spec.upstream sets its manifests on its rows (module-owned rows) or nowhere (plugin-only rows), not as spec.deployURL');
    expect(r.out).toContain('ERROR: oct-range-1: a tool with spec.upstream sets its manifests on its rows (module-owned rows) or nowhere (plugin-only rows), not as spec.deployYAML');
    expect(r.code).toBe(1);
  });

  // ── Rows without a manifest of their own next to rows with one (withoutOwnManifest) ──

  const PLUGIN_ROW = `    - version: "0.9.0"\n      channel: stable\n      openshift: ["4.22"]\n      image: quay.io/jane/oct-range:0.9.0-ocp4.22\n`;
  const REFUSED = "v0.9.0: has no manifest of its own while the tool's other rows bring theirs, and the storefront has no catalog/deploy file for it: the storefront refuses to install it from generated plugin-only manifests";

  it('refuses a row without a manifest next to rows with one when the storefront has no bundled file, as the storefront does, upstream or not', () => {
    const plain = MODULE.replace('/oct-range/', '/oct-range-1/');
    const r = run(
      fixture(
        (c) =>
          c +
          named(upstreamTool(UPSTREAM) + PLUGIN_ROW, 0) + // a packaged upstream project with an older plugin-only row
          named(upstreamTool('', 'quay.io/jane/oct-range:1.0.0-ocp4.22', plain) + PLUGIN_ROW, 1) + // the same without spec.upstream
          named(upstreamTool('', 'quay.io/jane/oct-range:1.0.0-ocp4.22', '      deployYAML: "apiVersion: v1"\n') + PLUGIN_ROW, 2), // next to inline YAML
      ),
    );
    for (const i of [0, 1, 2]) expect(r.out).toContain(`ERROR: oct-range-${i} ${REFUSED}`);
    expect(r.out).not.toMatch(/oct-range-\d v1\.0\.0/);
    expect(r.code).toBe(1);
  });

  it('accepts such rows when the tool sets a manifest for every row, or alone (bundled tools pass on the real catalog)', () => {
    const withToolManifest = upstreamTool('', 'quay.io/jane/oct-range:1.0.0-ocp4.22', '      deployYAML: "apiVersion: v1"\n')
      .replace('  minOpenShift: "4.22"\n', '  minOpenShift: "4.22"\n  deployYAML: "apiVersion: v1"\n') + PLUGIN_ROW;
    const r = run(fixture((c) => c + withToolManifest + named(upstreamTool(UPSTREAM, PLUGIN_ONLY_IMAGE, '') + PLUGIN_ROW, 1)));
    expect(r.out).not.toContain(REFUSED);
    expect(r.code).toBe(0);
  });

  // ── Plugin-only rows name exactly the tag the storefront installs (imageForRow) ──

  it('requires a plugin-only row to name the tag <version>-ocp<minor>, not just one ending in -ocp<minor>', () => {
    const cases = [
      'quay.io/jane/oct-range:2.0.0-ocp4.22', // another version's tag
      'quay.io/jane/oct-range:latest-ocp4.22', // not a version at all
      'quay.io/jane/oct-range-ocp4.22', // no tag
    ];
    const r = run(fixture((c) => c + cases.map((image, i) => named(upstreamTool('', image, ''), i)).join('') + named(upstreamTool(UPSTREAM, cases[0], ''), 9)));
    cases.forEach((image, i) => {
      expect(r.out, image).toContain(`ERROR: oct-range-${i} v1.0.0 ocp=4.22 image=${image}: a plugin-only row names the plugin by the tag 1.0.0-ocp4.22 (the storefront installs <repo>:<version>-ocp<minor>)\n`);
    });
    expect(r.out).toContain(`ERROR: oct-range-9 v1.0.0 ocp=4.22 image=${cases[0]}: a plugin-only row names the plugin by the tag 1.0.0-ocp4.22 (the storefront installs <repo>:<version>-ocp<minor>) ${HINT}`);
    expect(r.code).toBe(1);
    // A row with its own manifest keeps the -ocp<minor> rule only (its bundle names the plugin).
    expect(run(fixture((c) => c + upstreamTool('', 'quay.io/jane/oct-range:2.0.0-ocp4.22', '      deployYAML: "apiVersion: v1"\n'))).code).toBe(0);
  });

  it('keeps the -ocp<minor> rule for tools without spec.upstream', () => {
    const r = run(fixture((c) => c + upstreamTool('')));
    expect(r.out).toContain(`ERROR: oct-range v1.0.0 ocp=4.22 image=quay.io/upstream-org/console-plugin:v0.3.0@sha256:${D} should end with -ocp4.22`);
    expect(r.code).toBe(1);
  });

  it('validates spec.upstream: https URLs, a non-empty author, no other keys', () => {
    const bad = '  upstream:\n    git: http://github.com/upstream-org/project\n    author: " "\n    issues: javascript:alert(1)\n    homepage: https://example.com\n';
    const r = run(fixture((c) => c + upstreamTool(bad)));
    expect(r.out).toContain('ERROR: oct-range: spec.upstream has unknown keys: homepage (only git, author, issues)');
    expect(r.out).toContain("ERROR: oct-range: spec.upstream.git must be an https URL (got 'http://github.com/upstream-org/project')");
    expect(r.out).toContain("ERROR: oct-range: spec.upstream.issues must be an https URL (got 'javascript:alert(1)')");
    expect(r.out).toContain("ERROR: oct-range: spec.upstream.author must be a non-empty name of at most 100 characters, without control or invisible formatting characters (got ' ')");
    expect(r.code).toBe(1);
  });

  it('refuses an author with bidi controls or invisible characters, and counts code points like the storefront', () => {
    const author = (a: string) => `  upstream:\n    git: https://github.com/upstream-org/project\n    author: "${a}"\n    issues: https://github.com/upstream-org/project/issues\n`;
    for (const bad of ['Jane \\u202eeoD', 'Ja\\u200bne', 'Jane\\u2066Doe']) {
      const r = run(fixture((c) => c + upstreamTool(author(bad))));
      expect(r.out).toContain('ERROR: oct-range: spec.upstream.author must be a non-empty name of at most 100 characters, without control or invisible formatting characters');
      expect(r.code).toBe(1);
    }
    // 100 characters outside the BMP is 100, not 200.
    expect(run(fixture((c) => c + upstreamTool(author('\\U0001F600'.repeat(100))))).code).toBe(0);
    expect(run(fixture((c) => c + upstreamTool(author('\\U0001F600'.repeat(101))))).code).toBe(1);
  });
});
