/**
 * Until the storefront verifies deploySHA256 itself (card P1-E, storefront 1.8), module-owned
 * rows are safe only because they come from the synced catalog: the storefront doesn't count
 * them as bundled, so their review always shows, and CI holds them to the reviewed bytes.
 * These guards key on what the code does, not only on the version: while resolveDeployYaml
 * doesn't check deploySHA256, no release after 1.7.0 may compile module rows into its
 * catalog and storefront code may only read and write the field; from 1.8.0 it must check it.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { compareSemver, STOREFRONT_VERSION } from '../catalog-types';
import { parseToolList } from '../parse-tools';

const SRC = join(__dirname, '..', '..');
const MODULE_URL = /^https:\/\/raw\.githubusercontent\.com\/openshift-community-tools\/(?!oct-storefront\/)[^/]+\//i;

/** The source of resolveDeployYaml, where fetched manifests enter the install (P1-E checks the sha there). */
function resolveDeployYamlSource(): string {
  const src = readFileSync(join(SRC, 'utils', 'catalog-actions.ts'), 'utf8');
  const start = src.indexOf('export async function resolveDeployYaml(');
  if (start < 0) return '';
  const end = src.indexOf('\n}\n', start);
  return src.slice(start, end < 0 ? undefined : end);
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === '__tests__' ? [] : sourceFiles(p);
    return /\.tsx?$/.test(f) ? [p] : [];
  });
}

describe('module-owned rows and the storefront sha check (P1-E)', () => {
  const resolver = resolveDeployYamlSource();
  const verifiesSha = resolver.includes('deploySHA256');

  it('finds resolveDeployYaml (move this guard with it)', () => {
    expect(resolver).toContain('resolveDeployYaml');
  });

  it('from storefront 1.8.0, resolveDeployYaml checks deploySHA256', () => {
    if (compareSemver(STOREFRONT_VERSION, '1.8.0') >= 0) expect(verifiesSha).toBe(true);
  });

  it('a release after 1.7.0 compiles module rows into its catalog only once the storefront checks their sha', () => {
    const tools = parseToolList(readFileSync(join(SRC, '..', 'catalog', 'community.yaml'), 'utf8'), 'community');
    const moduleRows = tools.flatMap((t) => (t.spec.versions || []).filter((v) => MODULE_URL.test(v.deployURL || '')).map((v) => `${t.metadata.name} ${v.version}`));
    if (compareSemver(STOREFRONT_VERSION, '1.7.0') > 0 && !verifiesSha) {
      expect(moduleRows, 'implement P1-E (release 1.8), or take the module rows out of this release').toEqual([]);
    }
  });

  it('until then, storefront code only reads and writes deploySHA256', () => {
    const users = sourceFiles(SRC)
      .filter((f) => readFileSync(f, 'utf8').includes('deploySHA256'))
      .map((f) => f.slice(SRC.length + 1))
      .sort();
    if (!verifiesSha) expect(users).toEqual(['utils/catalog-types.ts', 'utils/parse-tools.ts']);
  });
});
