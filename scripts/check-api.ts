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
 * deploySHA256 (storefronts verify it from 1.8.0): an API sha must be the catalog's for
 * that deployUrl. A missing one, where the catalog pins the URL, fails once the API can
 * carry it: /health says worker 1.4.0 or newer (schema v7), or any of its rows carries a
 * sha. Only an API that /health says is older gets a note instead, so the nightly doesn't
 * go red before the worker release; an unreadable /health counts as new (fails closed).
 * Without the API's sha, 1.8 clusters still pin the rows their own catalog has, but not
 * module releases that came out after their storefront.
 *
 * spec.upstream (an upstream project's author and links, shown on tiles): an API
 * value must be the catalog's, and valid as the storefront parses it. A missing one, where
 * the catalog has one, fails from worker 1.5.0 (API_UPSTREAM_SINCE), when /health is
 * unreadable, or when any extension carries one; before that it is a note.
 *
 * spec.git: the API's must be the catalog's (tiles link "Report an issue" to it).
 *
 * spec.consolePlugin (the name storefronts give a tool's ConsolePlugin, and a plugin-only
 * tool's Namespace and Deployment, and enable in the console): the API's consolePlugin must
 * be the catalog's (metadata.name when the catalog sets none). Workers before 1.6.0 serve
 * every tool's id, so a missing or different value fails from worker 1.6.0
 * (API_CONSOLE_PLUGIN_SINCE), when /health is unreadable, or when any extension's
 * consolePlugin is not its id; before that it is a note.
 *
 *   yarn check-api [url]    default https://api.octools.net/v1/catalog
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CommunityTool, compareSemver, imageForRow, openshiftList, ToolVersion } from '../src/utils/catalog-types';
import { parseToolList, parseUpstream } from '../src/utils/parse-tools';

type ApiRow = {
  version?: unknown;
  openshift?: unknown;
  image?: unknown;
  deployUrl?: unknown;
  deployURL?: unknown;
  deploySHA256?: unknown;
  deploySha256?: unknown;
  minStorefront?: unknown;
};

/** The first worker release whose catalog carries deploySHA256 (octools-stats-worker schema v7). */
export const API_SHA_SINCE = '1.4.0';
/** The first worker release whose catalog carries spec.upstream (octools-stats-worker schema v8). */
export const API_UPSTREAM_SINCE = '1.5.0';
/** The first worker release whose catalog serves each tool's spec.consolePlugin, not its id (schema v9). */
export const API_CONSOLE_PLUGIN_SINCE = '1.6.0';

export type ApiCheckOptions = {
  /** The API's version (/health). Unknown (unset) counts as API_SHA_SINCE or newer. */
  apiVersion?: string;
  /** Collects what is worth saying but doesn't fail. */
  notes?: string[];
};
type Api = { extensions?: { id?: unknown; consolePlugin?: unknown; git?: unknown; versions?: ApiRow[]; upstream?: unknown }[] };

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** What the API serves that no catalog row (as CI checked it) does. */
export function apiProblems(tools: CommunityTool[], api: unknown, opts: ApiCheckOptions = {}): string[] {
  const exts = (api as Api)?.extensions;
  if (!Array.isArray(exts)) return ['the API response has no extensions list'];
  const problems: string[] = [];
  // A sha on any API row proves the API carries the field, whatever /health says.
  const apiHasSha = exts.some((e) => (Array.isArray(e?.versions) ? e.versions : []).some((r) => str(r?.deploySHA256 ?? r?.deploySha256)));
  const shaRequired = !opts.apiVersion || apiHasSha || compareSemver(opts.apiVersion, API_SHA_SINCE) >= 0;
  const apiHasUpstream = exts.some((e) => e?.upstream !== undefined && e?.upstream !== null);
  const upstreamRequired = !opts.apiVersion || apiHasUpstream || compareSemver(opts.apiVersion, API_UPSTREAM_SINCE) >= 0;
  // Older workers serve the id as every tool's consolePlugin: another name proves the field.
  const apiHasConsolePlugin = exts.some((e) => str(e?.consolePlugin) && str(e?.consolePlugin) !== str(e?.id));
  const consolePluginRequired = !opts.apiVersion || apiHasConsolePlugin || compareSemver(opts.apiVersion, API_CONSOLE_PLUGIN_SINCE) >= 0;
  const upText = (u: { git: string; author: string; issues: string }) => `${u.author}, ${u.git}, ${u.issues}`;
  for (const ext of exts) {
    const id = str(ext?.id);
    const tool = tools.find((t) => t.metadata.name === id);
    if (!tool) {
      problems.push(`${id || '(no id)'}: the API serves a tool the catalog doesn't have`);
      continue;
    }
    const catalogPlugin = tool.spec.consolePlugin || tool.metadata.name;
    const apiPlugin = str(ext.consolePlugin);
    if (apiPlugin !== catalogPlugin) {
      const wrong = apiPlugin
        ? `${id}: the API's consolePlugin ${apiPlugin} is not the catalog's ${catalogPlugin} (storefronts would create and enable the wrong plugin; re-seed the tool)`
        : `${id}: the API serves no consolePlugin, the catalog's is ${catalogPlugin} (re-seed the tool)`;
      if (consolePluginRequired) problems.push(wrong);
      else opts.notes?.push(`${wrong}; accepted while the API is older than ${API_CONSOLE_PLUGIN_SINCE} (${opts.apiVersion})`);
    }
    // spec.git: storefronts take the API's (mergePublicIntoTool), and the tile's "Report an issue" opens a new issue there.
    const catalogGit = str(tool.spec.git);
    if (catalogGit && str(ext.git) !== catalogGit) {
      problems.push(`${id}: the API's git ${str(ext.git) || '(none)'} is not the catalog's ${catalogGit} (tiles would open issues there; re-seed the tool)`);
    }
    const catalogUp = tool.spec.upstream;
    if (ext.upstream !== undefined && ext.upstream !== null) {
      const apiUp = parseUpstream(ext.upstream);
      if (!apiUp) problems.push(`${id}: the API serves a spec.upstream the storefront would drop (not https URLs and an author)`);
      else if (!catalogUp) problems.push(`${id}: the API serves a spec.upstream the catalog doesn't have (${upText(apiUp)})`);
      else if (upText(apiUp) !== upText(catalogUp)) problems.push(`${id}: the API's spec.upstream (${upText(apiUp)}) is not the catalog's (${upText(catalogUp)})`);
    } else if (catalogUp) {
      const missing = `${id}: the API doesn't serve the catalog's spec.upstream (re-seed the tool)`;
      if (upstreamRequired) problems.push(missing);
      else opts.notes?.push(`${missing}; accepted while the API is older than ${API_UPSTREAM_SINCE} (${opts.apiVersion})`);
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
      const urlRow = rows.find((v) => v.deployURL === url);
      if (url && !urlRow) problems.push(`${at}: the API's deployUrl ${url} is not the catalog's (${rows[0].deployURL || 'none'})`);
      const sha = str(r.deploySHA256 ?? r.deploySha256).toLowerCase();
      const catalogSha = (urlRow?.deploySHA256 || '').toLowerCase();
      if (sha && !url) problems.push(`${at}: the API serves a deploySHA256 without a deployUrl`);
      else if (urlRow && sha !== catalogSha) {
        if (sha) problems.push(`${at}: the API's deploySHA256 ${sha} is not the catalog's (${catalogSha || 'none'})`);
        else {
          const missing = `${at}: the API serves the deployUrl without the catalog's deploySHA256 (re-seed the tool)`;
          if (shaRequired) problems.push(missing);
          else opts.notes?.push(`${missing}; accepted while the API is older than ${API_SHA_SINCE} (${opts.apiVersion})`);
        }
      }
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
  // The API's version decides whether it must carry deploySHA256. Unreadable counts as new:
  // the catalog was read, so a missing sha then fails instead of passing unnoticed.
  let apiVersion: string | undefined;
  const notes: string[] = [];
  try {
    const health = JSON.parse(execFileSync('curl', ['-fsS', '--proto', '=https', '--max-time', '15', new URL('/health', url).toString()], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    apiVersion = typeof health?.version === 'string' && health.version.trim() ? health.version.trim() : undefined;
  } catch {
    /* unknown */
  }
  if (!apiVersion) notes.push(`can't read the API's version from /health, so it is checked as the newest API (deploySHA256, upstream and consolePlugin required)`);
  const problems = apiProblems(tools, api, { apiVersion, notes });
  notes.forEach((n) => console.log(`  note: ${n}`));
  if (problems.length) {
    console.log(`The public API serves rows CI didn't check (${url}):`);
    problems.forEach((p) => console.log(`  x ${p}`));
    console.log('\nIf a module tag moved or a bundle changed: delete the API row first (octools-stats-worker), then fix the catalog (AGENTS.md "Module-owned bundles").');
    process.exit(1);
  }
  console.log(`The public API serves only catalog rows (${url}).`);
}
