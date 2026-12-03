/**
 * The public catalog API serves only rows CI checked (nightly; AGENTS.md "Module-owned bundles").
 *
 * Storefronts install from the API's rows (seeded from catalog/community.yaml by
 * octools-stats-worker), not from this repository, so a row seeded from a branch, or left
 * behind after the catalog dropped it, is installed without CI having looked at it. This
 * compares the API with catalog/community.yaml, which security-check validates in the same
 * CI job: every API tool and version must be in the catalog, a deployUrl must be the
 * catalog's deployURL for that version, the plugin image storefronts run on each minor
 * (imageForRow) must be the catalog's, and a catalog minStorefront must be kept.
 *
 *   yarn check-api [url]    default https://api.octools.net/v1/catalog
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CommunityTool, imageForRow, openshiftList, ToolVersion } from '../src/utils/catalog-types';
import { parseToolList } from '../src/utils/parse-tools';

type ApiRow = { version?: unknown; openshift?: unknown; image?: unknown; deployUrl?: unknown; deployURL?: unknown; minStorefront?: unknown };
type Api = { extensions?: { id?: unknown; versions?: ApiRow[] }[] };

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** What the API serves that no catalog row (as CI checked it) does. */
export function apiProblems(tools: CommunityTool[], api: unknown): string[] {
  const exts = (api as Api)?.extensions;
  if (!Array.isArray(exts)) return ['the API response has no extensions list'];
  const problems: string[] = [];
  for (const ext of exts) {
    const id = str(ext?.id);
    const tool = tools.find((t) => t.metadata.name === id);
    if (!tool) {
      problems.push(`${id || '(no id)'}: the API serves a tool the catalog doesn't have`);
      continue;
    }
    for (const r of Array.isArray(ext.versions) ? ext.versions : []) {
      const version = str(r.version);
      const rows = (tool.spec.versions || []).filter((v) => (v.version || '') === version);
      const at = `${id} ${version || '(no version)'}`;
      if (!rows.length) {
        problems.push(`${at}: the API serves a version the catalog doesn't list (delete the API row, or add the version)`);
        continue;
      }
      const url = str(r.deployUrl ?? r.deployURL);
      if (url && !rows.some((v) => v.deployURL === url)) problems.push(`${at}: the API's deployUrl ${url} is not the catalog's (${rows[0].deployURL || 'none'})`);
      const min = rows.find((v) => v.minStorefront)?.minStorefront;
      if (min && str(r.minStorefront) !== min) problems.push(`${at}: the API's minStorefront ${str(r.minStorefront) || '(none)'} is not the catalog's ${min}`);
      const apiRow = { version, openshift: Array.isArray(r.openshift) ? r.openshift.map(str) : str(r.openshift), image: str(r.image) } as ToolVersion;
      // A row without a usable minor installs on any cluster: compare it with every catalog minor.
      const minors = openshiftList(apiRow).length ? openshiftList(apiRow) : [...new Set(rows.flatMap((v) => openshiftList(v)))];
      for (const minor of minors) {
        const row = rows.find((v) => openshiftList(v).includes(minor));
        if (!row) problems.push(`${at}: the API lists OpenShift ${minor}, which the catalog doesn't for this version`);
        else if (imageForRow(apiRow, minor) !== imageForRow(row, minor)) {
          problems.push(`${at}: on OpenShift ${minor} the API's row runs ${imageForRow(apiRow, minor)}, the catalog's ${imageForRow(row, minor)}`);
        }
      }
    }
  }
  return problems;
}

if (require.main === module) {
  const url = process.argv[2] || 'https://api.octools.net/v1/catalog';
  const tools = parseToolList(readFileSync(join(__dirname, '..', 'catalog', 'community.yaml'), 'utf8'), 'community');
  let api: unknown;
  try {
    api = JSON.parse(execFileSync('curl', ['-fsS', '--proto', '=https', '--max-time', '30', url], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 << 20 }));
  } catch (e) {
    console.error(`check-api: can't read ${url}: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().split('\n')[0]}`);
    process.exit(1);
  }
  const problems = apiProblems(tools, api);
  if (problems.length) {
    console.log(`The public API serves rows CI didn't check (${url}):`);
    problems.forEach((p) => console.log(`  x ${p}`));
    console.log('\nIf a module tag moved or a bundle changed: delete the API row first (octools-stats-worker), then fix the catalog (AGENTS.md "Module-owned bundles").');
    process.exit(1);
  }
  console.log(`The public API serves only catalog rows (${url}).`);
}
