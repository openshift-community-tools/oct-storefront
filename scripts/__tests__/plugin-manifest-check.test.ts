/**
 * scripts/plugin-manifest-check.py: the plugin-manifest.json checks validate-catalog.sh runs with
 * the registry (check 11). These tests run it offline (--manifests DIR) and compare its
 * @console/pluginAPI range rules with node-semver, which the console uses.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createRequire } from 'module';
import { afterEach, describe, expect, it } from 'vitest';

// node-semver, the console's own range rules (a dependency of the build tools; no typings needed here).
const semver = createRequire(__filename)('semver') as { satisfies(v: string, r: string, o?: { includePrerelease?: boolean }): boolean };

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const SCRIPT = join(__dirname, '..', 'plugin-manifest-check.py');
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

type Row = {
  tool: string;
  version: string;
  openshift: string[];
  image: string;
  ownManifest?: boolean;
  bundled?: boolean;
  toolManifest?: boolean;
  consolePlugin?: string;
};

const py = (...args: string[]) => spawnSync('python3', [SCRIPT, ...args], { encoding: 'utf8' });

/** Runs the check on rows, with plugin manifests keyed by image (absent: no manifest in the image). */
function check(rows: Row[], manifests: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'oct-pm-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'rows.json'), JSON.stringify(rows));
  for (const [image, doc] of Object.entries(manifests)) {
    writeFileSync(join(dir, image.replace(/[/:@]/g, '_') + '.json'), JSON.stringify(doc));
  }
  const r = py(join(dir, 'rows.json'), '--manifests', dir);
  return { code: r.status, lines: r.stdout.trim().split('\n').filter(Boolean), err: r.stderr };
}

const IMG = (v: string, m: string) => `ghcr.io/someone/plugin:${v}-ocp${m}`;
const row = (version: string, minor: string, extra: Partial<Row> = {}): Row => ({
  tool: 'oct-thing',
  version,
  openshift: [minor],
  image: IMG(version, minor),
  consolePlugin: 'thing',
  ...extra,
});
const manifest = (name: string, range?: string) => ({ name, version: '1.0.0', ...(range === undefined ? {} : { dependencies: { '@console/pluginAPI': range } }) });

describe('plugin-manifest-check: @console/pluginAPI ranges as node-semver reads them', () => {
  const ranges = [
    '*', '', 'x', '4.22', '4.22.x', '4', '5.x', '>=4.22.0-0 <4.23.0-0', '>=4.22.0-0 <5.1.0-0', '>=4.22 <5.1',
    '^4.22.0', '^5.0.0', '^0.2.3', '^0.0.3', '^4.22', '^0.0', '~4.22.1', '~5.0', '~4', '>4.22', '>4', '>=4.22', '<5.0', '<=4.22',
    '<=4', '>= 4.21.0 < 5.1.0', '4.21 - 5.0', '4.21.3 - 5.0.2', '4.21.x || 5.0.x', '>=4.21.0 <4.22.0 || >=5.0.0 <5.1.0',
    '=5.0.4', '5.0.4', 'v5.0.4', '>=5.0.0-0', '<4.23.0-0', '>x', '<x',
  ];
  const versions = ['4.21.0', '4.21.14', '4.22.0', '4.22.22', '4.23.0', '5.0.0', '5.0.4', '5.0.99', '5.1.0', '0.2.5', '0.0.3'];
  it('matches node-semver for every range and console version', () => {
    const mismatches: string[] = [];
    for (const r of ranges) {
      for (const v of versions) {
        const want = semver.satisfies(v, r, { includePrerelease: true });
        const got = py('--satisfies', v, r);
        if (got.status !== 0 || got.stdout.trim() !== String(want)) mismatches.push(`${v} '${r}': python ${got.stdout.trim() || got.stderr.trim()}, node ${want}`);
      }
    }
    expect(mismatches).toEqual([]);
  }, 120_000);

  it('refuses what is not a range', () => {
    expect(py('--satisfies', '5.0.4', '>=banana').status).toBe(2);
  });
});

describe('plugin-manifest-check: rows', () => {
  it('passes a manifest that names spec.consolePlugin and accepts the row minors', () => {
    const r = check([row('1.0.0', '4.22'), row('1.0.0', '5.0')], {
      [IMG('1.0.0', '4.22')]: manifest('thing', '>=4.22.0-0 <5.1.0-0'),
      [IMG('1.0.0', '5.0')]: manifest('thing', '>=4.22.0-0 <5.1.0-0'),
    });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual(['OK oct-thing plugin manifest matches (1.0.0/ocp4.22, 1.0.0/ocp5.0)']);
  });

  it('fails a range that excludes OpenShift 5.0 (the console resolves it as 5.0.x, not 4.23)', () => {
    const r = check([row('1.0.0', '4.22'), row('1.0.0', '5.0')], {
      [IMG('1.0.0', '4.22')]: manifest('thing', '>=4.22.0-0 <4.23.0-0'),
      [IMG('1.0.0', '5.0')]: manifest('thing', '>=4.22.0-0 <4.23.0-0'),
    });
    expect(r.lines.filter((l) => l.startsWith('ERROR'))).toHaveLength(1);
    expect(r.lines.join('\n')).toMatch(/ERROR oct-thing 1\.0\.0 ocp5\.0 .*excludes OpenShift 5\.0/);
    expect(r.lines.join('\n')).toMatch(/OK oct-thing plugin manifest matches \(1\.0\.0\/ocp4\.22\)/);
  });

  it('fails a manifest that names another plugin than spec.consolePlugin', () => {
    const r = check([row('1.0.0', '4.22', { consolePlugin: 'oct-thing' })], { [IMG('1.0.0', '4.22')]: manifest('thing', '*') });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^ERROR oct-thing .*names the plugin 'thing', spec\.consolePlugin is 'oct-thing'/);
  });

  it('accepts "*" and a manifest without dependencies', () => {
    const r = check([row('1.0.0', '5.0'), row('1.0.1', '5.0')], {
      [IMG('1.0.0', '5.0')]: manifest('thing', '*'),
      [IMG('1.0.1', '5.0')]: manifest('thing'),
    });
    expect(r.lines).toEqual(['OK oct-thing plugin manifest matches (1.0.0/ocp5.0, 1.0.1/ocp5.0)']);
  });

  it('warns, without failing, when the image has no readable plugin-manifest.json', () => {
    const r = check([row('1.0.0', '4.22')], {});
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^WARN oct-thing 1\.0\.0 ocp4\.22 .*no plugin-manifest\.json/);
  });

  it('warns when a range accepts only some z-streams of a minor', () => {
    const r = check([row('1.0.0', '4.22')], { [IMG('1.0.0', '4.22')]: manifest('thing', '>=4.22.10') });
    expect(r.lines[0]).toMatch(/^WARN .*accepts only some OpenShift 4\.22 z-streams/);
  });

  it('checks every row of a tool on generated manifests, only the newest version of other tools', () => {
    const generated = [row('1.0.0', '4.22'), row('1.1.0', '4.22')];
    const bundled = [
      row('2.0.0', '4.22', { tool: 'oct-old', bundled: true, image: 'quay.io/x/old:2.0.0-ocp4.22', consolePlugin: 'oct-old' }),
      row('2.1.0', '4.22', { tool: 'oct-old', bundled: true, image: 'quay.io/x/old:2.1.0-ocp4.22', consolePlugin: 'oct-old' }),
    ];
    const r = check([...generated, ...bundled], {
      [IMG('1.0.0', '4.22')]: manifest('wrong'),
      [IMG('1.1.0', '4.22')]: manifest('thing'),
      'quay.io/x/old:2.0.0-ocp4.22': manifest('wrong'), // older version of a bundled tool: not read
      'quay.io/x/old:2.1.0-ocp4.22': manifest('oct-old', '*'),
    });
    const out = r.lines.join('\n');
    expect(out).toMatch(/ERROR oct-thing 1\.0\.0 ocp4\.22 .*names the plugin 'wrong'/);
    expect(out).toMatch(/OK oct-thing plugin manifest matches \(1\.1\.0\/ocp4\.22\)/);
    expect(out).toMatch(/OK oct-old plugin manifest matches \(2\.1\.0\/ocp4\.22\)/);
    expect(out).not.toMatch(/oct-old 2\.0\.0/);
  });

  it('warns about a range it cannot read instead of passing it', () => {
    const r = check([row('1.0.0', '4.22')], { [IMG('1.0.0', '4.22')]: manifest('thing', 'latest') });
    expect(r.lines[0]).toMatch(/^WARN .*could not be read/);
  });

  it('exits 2 on bad input', () => {
    expect(py().status).toBe(2);
    expect(py('/nonexistent/rows.json').status).toBe(2);
  });
});
