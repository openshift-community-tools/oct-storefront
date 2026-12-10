/**
 * Security report for every deploy bundle in catalog/deploy/.
 *
 * Derives each bundle's security profile (src/utils/security-profile.ts, the same
 * code the storefront uses) and compares its findings with the committed baseline.
 * "Bundles" are everything the storefront can install: catalog/deploy/<tool>.yaml,
 * inline deployYAML on a catalog row or tool, deployURLs into this repository on
 * GitHub at the row's own gitRef tag (read from git at that tag; see scripts/repo-url.ts),
 * and module-owned bundles: a deployURL into the tool's own openshift-community-tools
 * repository at the commit its v<version> tag (the row's gitRef) names, pinned by the row's
 * deploySHA256 (tag looked up, file fetched and checked; see scripts/module-bundle.ts).
 * Any other deployURL, or one that can't be looked up or fetched, can't be checked here
 * and fails --strict. Findings are compared
 * with the baseline (catalog/security-baseline.json). Existing findings are tolerated; only NEW ones
 * are reported as such ("ratchet"), so CI can tighten without breaking current tools.
 *
 *   yarn security-check                    report; exits 1 only on a hard rule (below)
 *   yarn security-check --strict           CI mode: also exit 1 on a new finding, a stale baseline
 *                                          entry (fixed, or its bundle is gone) or a declaration
 *                                          mismatch, so the baseline only ever shrinks
 *   yarn security-check --update-baseline  rewrite the baseline from current findings
 *   yarn security-check --mark-reviewed <tool...|all>
 *                                          record that these tools' spec.security declarations
 *                                          were checked against their current bundles
 *   yarn security-check --json             machine-readable output
 *   yarn security-check --local-bundles    read module-owned bundles from .cache/oct-bundles/<sha256>.yaml
 *                                          when there (scripts/render-module-bundle.sh puts them there),
 *                                          without looking up their tag, to check new rows before the tag
 *                                          is pushed; CI never uses it, so it always checks what the URL serves
 *
 * Hard rules (fail even without --strict, never tolerated by the baseline):
 *   - a bundle that is not valid YAML or contains no Kubernetes objects (it would
 *     otherwise derive as a harmless, empty profile);
 *   - a Secret with data inside a bundle (credentials must never ship in a manifest);
 *   - a catalog row whose inline deployYAML has a kind newer storefronts added (KIND_SINCE:
 *     NetworkPolicy from 1.6.0) but no versions[].minStorefront of at least that release;
 *   - a row with both deployYAML and deployURL (clusters on the public catalog get only the URL);
 *   - a bundle with an admission object (webhook configuration, ValidatingAdmissionPolicy or
 *     binding) that checks more than the bundle's own CRDs, calls anything but a Service of
 *     the bundle in a namespace it creates, or has side effects (src/utils/admission.ts: the
 *     rule the apply engine enforces; module bundles get it through checkModuleBundle);
 *   - a bundle with a CustomResourceDefinition in a reserved API group (*.k8s.io,
 *     *.openshift.io...: src/utils/crd-rules.ts, which the apply engine enforces too; module
 *     bundles get it through checkModuleBundle);
 *   - rows of one release that differ in deployURL, deploySHA256 or minStorefront;
 *   - a module-owned row whose tag names another commit, or shares its name with a branch;
 *     whose bytes don't match its deploySHA256; whose bundle breaks the module rules
 *     (checkModuleBundle: minStorefront 1.7.0, appliable kinds, images pinned by digest with
 *     their registry and no image triggers, no platform Namespace, AUTH_MODE preserved, the
 *     admission rule, no CRD in a reserved group, not a --preview bundle) or
 *     whose images don't resolve to the pinned digests (checkModuleImages: on each minor,
 *     the plugin storefront 1.7 runs is the row's image and the bundle's plugin build; for a
 *     tool with spec.upstream, the row's image is the bundle's pinned plugin reference);
 *     whose tool has no spec.security; or a published release (in the catalog at the merge
 *     base with origin/main) whose deployURL or deploySHA256 changed.
 * A module-owned bundle with no baseline or review entry of its own uses the newest
 * earlier release's that has one, else its tool's (catalog/deploy/<tool>.yaml, frozen once
 * the tool moved), so a release PR only shows what changed since the last reviewed release. --mark-reviewed and --update-baseline refuse to write when a module-owned
 * bundle can't be read.
 * Declaration checks: spec.security.level lower than the derived level, Routes in the
 * bundle that spec.security.network.routes doesn't list (both fail under --strict),
 * and tools with no declaration at all (always only a note: declarations are optional).
 * Declaration drift (fails under --strict): a declared tool's bundle changed, apart from
 * image tags, digests and version labels, since its declaration was last reviewed
 * (catalog/declaration-review.json). Static checks can't see everything a bundle does
 * (for example a new CRD field that publishes Routes at runtime), so a person looks.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { loadAll } from 'js-yaml';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { admissionProblems } from '../src/utils/admission';
import { reservedCrdProblems } from '../src/utils/crd-rules';
import { canonicalBundle } from '../src/utils/bundle-fingerprint';
import { CommunityTool, compareSemver, STOREFRONT_VERSION, ToolVersion } from '../src/utils/catalog-types';
import { KIND_SINCE } from '../src/utils/k8s-models';
import { parseToolList } from '../src/utils/parse-tools';
import { deriveProfile, findingKeys, parseBundle, SecurityProfile } from '../src/utils/security-profile';
import { declarationMismatches } from '../src/utils/security-spec';
import { checkModuleBundle, checkModuleImages, firstLine, memo, moduleURLParts, readModuleURL, skopeoDigest } from './module-bundle';
import { NOT_THIS_REPO, readRepoURL } from './repo-url';

const ROOT = join(__dirname, '..');
const DEPLOY_DIR = join(ROOT, 'catalog', 'deploy');
const BASELINE = join(ROOT, 'catalog', 'security-baseline.json');
const CATALOG = join(ROOT, 'catalog', 'community.yaml');
const REVIEWED = join(ROOT, 'catalog', 'declaration-review.json');
const BUNDLE_CACHE = join(ROOT, '.cache', 'oct-bundles');
const HARD_FINDINGS = new Set(['secret-with-data']);

type Baseline = { comment: string; tools: Record<string, string[]> };
type Reviewed = { comment: string; tools: Record<string, string> };

const args = new Set(process.argv.slice(2));
const strict = args.has('--strict');
const update = args.has('--update-baseline');
const asJson = args.has('--json');
const localBundles = args.has('--local-bundles');
const argv = process.argv.slice(2);
const markAt = argv.indexOf('--mark-reviewed');
const markTools = markAt >= 0 ? argv.slice(markAt + 1).filter((a) => !a.startsWith('--')) : null;

function loadBaseline(): Baseline {
  if (!existsSync(BASELINE)) return { comment: '', tools: {} };
  return JSON.parse(readFileSync(BASELINE, 'utf8')) as Baseline;
}

const sha = (t: string) => createHash('sha256').update(t).digest('hex');

// Every bundle the storefront could install, keyed by an id: "<tool>" for
// catalog/deploy/<tool>.yaml, "<tool> inline <hash>" for inline deployYAML (same
// content on several rows is one bundle), "<tool> <path>" for a deployURL into
// this repository (one bundle per file, whatever tags the rows point at; see below),
// "<tool> <path>@<gitRef>" for a module-owned bundle (one per release, so every
// published text is fingerprinted and reviewed).
const bundleText: Record<string, string> = {};
const repoFiles: Record<string, { version: string; ref: string; text: string }[]> = {};
const bundleTool: Record<string, string> = {};
const remoteUnchecked: string[] = [];
// Hard errors in catalog rows (module bundles, manifests, rows of one release that differ).
const rowErrors: string[] = [];
// Module-owned bundles: their ids, those read from the local cache, the ids of rows that
// couldn't be read with why (their baseline and review entries aren't "gone": the row
// already fails), and the registry checks (run after --mark-reviewed and --update-baseline,
// which don't need them).
const moduleBundles = new Set<string>();
const localModules = new Set<string>();
const unreadModules = new Map<string, string>();
const moduleImageChecks: { at: string; text: string; plugin: string; row: Partial<ToolVersion>; upstream: boolean }[] = [];
const readModule = memo((url: string, gitRef?: string, version?: string, deploySHA256?: string, git?: string) =>
  readModuleURL(url, { gitRef, version, deploySHA256 }, git, { cacheDir: localBundles ? BUNDLE_CACHE : undefined }),
);
const isModuleRow = (v: Partial<ToolVersion>) => Boolean(v.deployURL && moduleURLParts(v.deployURL));
for (const file of readdirSync(DEPLOY_DIR).filter((f) => f.endsWith('.yaml')).sort()) {
  const id = file.replace(/\.yaml$/, '');
  bundleText[id] = readFileSync(join(DEPLOY_DIR, file), 'utf8');
  bundleTool[id] = id;
}
const tools = existsSync(CATALOG) ? parseToolList(readFileSync(CATALOG, 'utf8'), 'community') : [];
for (const t of tools) {
  const tool = t.metadata.name;
  const sources = [
    { label: 'spec', deployYAML: t.spec.deployYAML, deployURL: t.spec.deployURL } as Partial<ToolVersion> & { label: string },
    ...(t.spec.versions || []).map((v) => ({
      ...v,
      label: `${v.version || '?'} (${([] as string[]).concat((v.openshift as unknown as string[] | string) || []).join(',')})`,
    })),
  ];
  for (const src of sources) {
    const at = `${tool} ${src.label}`;
    // Clusters that sync the public catalog never see deployYAML (the API has no such
    // field), so they would install the deployURL: never let one hide behind the other.
    if (src.deployYAML?.trim() && src.deployURL) rowErrors.push(`${at}: sets both deployYAML and deployURL; set only one`);
    if (src.deployYAML?.trim()) {
      const id = `${tool} inline ${sha(src.deployYAML).slice(0, 12)}`;
      bundleText[id] = src.deployYAML;
      bundleTool[id] = tool;
    }
    if (!src.deployURL) continue;
    const file = readRepoURL(ROOT, src.deployURL, src, STOREFRONT_VERSION);
    if ('text' in file) {
      const id = `${tool} ${file.path}`;
      (repoFiles[id] ||= []).push({ version: src.version || '', ref: file.ref, text: file.text });
      bundleTool[id] = tool;
      continue;
    }
    if (file.reason !== NOT_THIS_REPO) {
      remoteUnchecked.push(`${at}: ${src.deployURL} (${file.reason})`);
      continue;
    }
    // Rows for both minors install the same file: read once.
    const parts = moduleURLParts(src.deployURL);
    const id = parts && src.version ? `${tool} ${parts.path}@${src.gitRef || `v${src.version}`}` : '';
    const m = readModule(src.deployURL, src.gitRef, src.version, src.deploySHA256, t.spec.git);
    if (!('text' in m)) {
      const problem = 'error' in m ? m.error : `${src.deployURL} (${m.reason})`;
      if (id) unreadModules.set(id, `${at}: ${problem}`);
      if ('error' in m) rowErrors.push(`${at}: ${m.error}`);
      else remoteUnchecked.push(`${at}: ${problem}`);
      continue;
    }
    bundleText[id] = m.text;
    bundleTool[id] = tool;
    moduleBundles.add(id);
    if (m.local) localModules.add(id);
    checkModuleBundle(m.text, src.minStorefront).forEach((e) => rowErrors.push(`${at}: ${e}`));
    // spec.upstream changes the plugin image rules only here, for module-owned rows; on plugin-only
    // rows (no deployURL) it is credit only, and validate-catalog.sh checks their combined tags.
    moduleImageChecks.push({ at, text: m.text, plugin: t.spec.consolePlugin, row: src, upstream: Boolean(t.spec.upstream) });
  }
  const versions = t.spec.versions || [];
  if (versions.some(isModuleRow) && !t.spec.security) {
    rowErrors.push(`${tool}: module-owned rows need spec.security (the review shows it, and CI compares it with each bundle)`);
  }
  // Clusters see one row per release (the API keeps one deployURL per version), so the
  // rows of a release must agree on what it installs.
  for (const version of new Set(versions.map((v) => v.version || ''))) {
    const rows = versions.filter((v) => (v.version || '') === version);
    for (const key of ['deployURL', 'deploySHA256', 'minStorefront'] as const) {
      const values = new Set(rows.map((v) => v[key] || ''));
      if (values.size > 1) rowErrors.push(`${tool} ${version}: its rows differ in ${key} (${[...values].map((x) => x || '(none)').join(', ')})`);
    }
  }
}

// A published module release never changes: compare with the catalog at the merge base
// with origin/main (on main itself, with the committed catalog).
function baseCatalog(): CommunityTool[] | string {
  const git = (...a: string[]) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  try {
    const base = git('merge-base', 'HEAD', 'origin/main').trim();
    return parseToolList(git('show', `${base}:catalog/community.yaml`), 'community');
  } catch (e) {
    return firstLine(e);
  }
}
if (tools.some((t) => (t.spec.versions || []).some(isModuleRow))) {
  const base = baseCatalog();
  if (typeof base === 'string') {
    remoteUnchecked.push(`module-owned rows: can't compare them with origin/main (${base}); run git fetch origin main`);
  } else {
    const pin = (v: Partial<ToolVersion>) => `${v.deployURL || '(none)'} ${v.deploySHA256 || '(none)'}`;
    for (const b of base) {
      const now = tools.find((t) => t.metadata.name === b.metadata.name);
      for (const old of (b.spec.versions || []).filter(isModuleRow)) {
        const changed = (now?.spec.versions || []).filter((v) => v.version === old.version && pin(v) !== pin(old));
        if (changed.length) {
          rowErrors.push(`${b.metadata.name} ${old.version}: a published release changed its deployURL or deploySHA256 (origin/main has ${pin(old)}); publish a new version instead`);
        }
      }
    }
  }
}
// A file several rows install at different tags is one bundle, so the baseline and the
// declaration review don't grow with every release: its text (and fingerprint) is the
// newest row's, the one Update installs, and the other tags' distinct contents are
// checked with it (their findings count for the bundle; see findingsOf).
const olderTexts: Record<string, { label: string; text: string }[]> = {};
for (const [id, files] of Object.entries(repoFiles)) {
  files.sort((a, b) => compareSemver(b.version, a.version));
  bundleText[id] = files[0].text;
  const seen = new Set([files[0].text]);
  olderTexts[id] = files.filter((f) => !seen.has(f.text) && seen.add(f.text)).map((f) => ({ label: `${id}@${f.ref}`, text: f.text }));
}
const allTexts = (id: string) => [{ label: id, text: bundleText[id] }, ...(olderTexts[id] || [])];

// A bundle that doesn't parse would derive as an empty, "plugin"-level profile (the
// derivation never throws), so an invalid manifest could look harmless. Fail instead.
const unparsable: string[] = [];
for (const { label, text } of Object.keys(bundleText).sort().flatMap(allTexts)) {
  try {
    const docs = (loadAll(text) as unknown[]).filter((d) => d && typeof d === 'object' && (d as { kind?: string }).kind);
    if (docs.length === 0) unparsable.push(`${label}: contains no Kubernetes objects`);
  } catch (e) {
    unparsable.push(`${label}: invalid YAML (${(e as Error).message.split('\n')[0]})`);
  }
}
const profiles: Record<string, SecurityProfile> = {};
const olderProfiles: Record<string, SecurityProfile[]> = {};
const fingerprints: Record<string, string> = {};
for (const id of Object.keys(bundleText).sort()) {
  const derive = (text: string) => deriveProfile(text, { ownsStorefrontNamespace: bundleTool[id] === 'oct-storefront' });
  profiles[id] = derive(bundleText[id]);
  olderProfiles[id] = (olderTexts[id] || []).map((o) => derive(o.text));
  fingerprints[id] = `sha256:${sha(canonicalBundle(bundleText[id]))}`;
}
/** Finding keys of a bundle, including those of older tags of the same file. */
const findingsOf = (id: string) => [...new Set([profiles[id], ...olderProfiles[id]].flatMap(findingKeys))].sort();

function loadReviewed(): Reviewed {
  if (!existsSync(REVIEWED)) return { comment: '', tools: {} };
  return JSON.parse(readFileSync(REVIEWED, 'utf8')) as Reviewed;
}

const bundlesOf = (tool: string) => Object.keys(bundleTool).filter((id) => bundleTool[id] === tool);

// Writing the baseline or the review file without every module bundle would drop their entries.
if ((markTools || update) && unreadModules.size) {
  console.error(`Can't read every module-owned bundle, so nothing was written:\n${[...unreadModules.values()].map((u) => `  ? ${u}`).join('\n')}`);
  process.exit(1);
}

if (markTools) {
  const declared = tools.filter((t) => t.spec.security && bundlesOf(t.metadata.name).length).map((t) => t.metadata.name);
  const wanted = markTools.length === 0 || markTools.includes('all') ? declared : markTools;
  const unknown = wanted.filter((t) => !declared.includes(t));
  if (wanted.length === 0 || unknown.length) {
    console.error(`--mark-reviewed: ${unknown.length ? `not a declared tool with a bundle: ${unknown.join(', ')}` : 'no declared tools'}`);
    process.exit(1);
  }
  const cur = loadReviewed();
  const marked: Record<string, string> = {};
  for (const t of declared) {
    for (const id of bundlesOf(t)) {
      if (wanted.includes(t)) marked[id] = fingerprints[id];
      else if (cur.tools[id]) marked[id] = cur.tools[id];
    }
  }
  const out: Reviewed = {
    comment:
      'Fingerprint of each bundle (catalog/deploy, ignoring image tags, digests and version labels) when its ' +
      'spec.security declaration was last checked. Update with `yarn security-check --mark-reviewed <tool>` ' +
      'after checking the declaration still describes the bundle (scripts/security-check.ts).',
    tools: marked,
  };
  writeFileSync(REVIEWED, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`Marked reviewed: ${wanted.join(', ')}`);
  process.exit(0);
}

if (update) {
  const out: Baseline = {
    comment:
      'Known security findings per bundle (scripts/security-check.ts). CI tolerates these and flags new ones. ' +
      'Remove entries as tools are fixed; an empty file is the goal.',
    tools: Object.fromEntries(Object.keys(profiles).map((id) => [id, findingsOf(id)])),
  };
  writeFileSync(BASELINE, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`Wrote ${BASELINE}`);
  process.exit(0);
}

const baseline = loadBaseline();
const hard: string[] = [...unparsable.map((u) => `${u}; the security profile can't be derived`), ...rowErrors];
// The apply engine refuses admission objects beyond the bundle's own CRDs, and CRDs in a
// reserved group; module bundles already got these rules from checkModuleBundle (rowErrors).
for (const id of Object.keys(bundleText).sort()) {
  if (moduleBundles.has(id)) continue;
  for (const { label, text } of allTexts(id)) {
    const docs = parseBundle(text);
    [...admissionProblems(docs), ...reservedCrdProblems(docs)].forEach((p) => hard.push(`${label}: ${p}`));
  }
}
// The registry: each image lookup once per run.
const resolve = memo(skopeoDigest);
for (const c of moduleImageChecks) {
  const r = checkModuleImages(c.text, c.plugin, c.row, resolve, { upstream: c.upstream });
  r.errors.forEach((e) => hard.push(`${c.at}: ${e}`));
  r.unchecked.forEach((u) => remoteUnchecked.push(`${c.at}: ${u}`));
}
const declarationWarnings: string[] = [];
let newCount = 0;
let staleCount = 0;
/** "<tool> <path>@v<version>" -> ["<tool> <path>", "<version>"]; other ids have no release. */
const releaseOf = (id: string): [string, string] => {
  const at = id.lastIndexOf('@v');
  return at < 0 ? [id, ''] : [id.slice(0, at), id.slice(at + 2)];
};
/**
 * The baseline or review entry of a bundle. A module-owned release without one uses the
 * newest earlier release of the same file that has one, else its tool's bundled file's:
 * a release identical to the last reviewed one passes, and a finding a release fixed
 * can't come back unnoticed.
 */
const entryOf = <T>(entries: Record<string, T>, id: string): { value?: T; own: boolean } => {
  if (Object.prototype.hasOwnProperty.call(entries, id)) return { value: entries[id], own: true };
  if (!moduleBundles.has(id)) return { own: false };
  const [file, version] = releaseOf(id);
  const earlier = Object.keys(entries)
    .map(releaseOf)
    .filter(([f, v]) => f === file && v && compareSemver(v, version) < 0)
    .sort((a, b) => compareSemver(b[1], a[1]))[0];
  return { value: earlier ? entries[`${earlier[0]}@v${earlier[1]}`] : entries[bundleTool[id]], own: false };
};
const report = Object.entries(profiles).map(([tool, p]) => {
  const entry = entryOf(baseline.tools, tool);
  const known = new Set(entry.value || []);
  const keys = findingsOf(tool);
  const fresh = keys.filter((k) => !known.has(k));
  // Only a bundle's own entry can go stale: an inherited one belongs to the tool's bundle.
  const fixed = entry.own ? [...known].filter((k) => !keys.includes(k)) : [];
  newCount += fresh.length;
  staleCount += fixed.length;
  // Hard rules are never tolerated, not even when someone adds them to the baseline.
  keys
    .filter((k) => HARD_FINDINGS.has(k.split(' ')[0]))
    .forEach((k) => hard.push(`${tool}: ${k} (never ship credentials in a manifest; create the Secret at runtime or reference an existing one)`));
  return { tool, level: p.level, findings: p.findings, newFindings: fresh, fixedFindings: fixed };
});

// Baseline entries for bundles that no longer exist.
const goneTools = Object.keys(baseline.tools).filter((tool) => !profiles[tool] && !unreadModules.has(tool) && (baseline.tools[tool] || []).length);
goneTools.forEach((tool) => (staleCount += baseline.tools[tool].length));

// Declarations, compared with every bundle of the tool.
const undeclared: string[] = [];
const reviewed = loadReviewed();
const declarationDrift: string[] = [];
const declaredWithBundle = new Set<string>();
for (const t of tools) {
  const id = t.metadata.name;
  const declared = t.spec.security;
  const ids = bundlesOf(id);
  if (ids.length && !declared) undeclared.push(id);
  if (declared) {
    for (const b of ids) {
      declaredWithBundle.add(b);
      const reviewedAs = entryOf(reviewed.tools, b).value;
      if (!reviewedAs) {
        declarationDrift.push(`${b}: declaration never marked as reviewed against this bundle`);
      } else if (reviewedAs !== fingerprints[b]) {
        declarationDrift.push(`${b}: bundle changed since its declaration was last reviewed`);
      }
      [profiles[b], ...olderProfiles[b]].forEach((profile, i) => {
        const at = i ? (olderTexts[b] || [])[i - 1].label : b;
        declarationMismatches(profile, declared).forEach((m) => declarationWarnings.push(`${at}: ${m}`));
      });
    }
  }
  for (const v of t.spec.versions || []) {
    if (!v.deployYAML?.trim()) continue;
    for (const kind of new Set(parseBundle(v.deployYAML).map((d) => String(d.kind)))) {
      const since = KIND_SINCE[kind];
      if (since && (!v.minStorefront || compareSemver(v.minStorefront, since) < 0)) {
        hard.push(`${id} ${v.version || ''}: inline deployYAML has a ${kind}; set versions[].minStorefront: "${since}" or newer`);
      }
    }
  }
}

Object.keys(reviewed.tools)
  .filter((id) => !declaredWithBundle.has(id) && !unreadModules.has(id))
  .forEach((id) => declarationDrift.push(`${id}: review entry for a tool without a declared bundle (remove it with --mark-reviewed all)`));

if (asJson) {
  console.log(
    JSON.stringify(
      { tools: report, goneTools, hard, declarationWarnings, declarationDrift, remoteUnchecked, localModules: [...localModules], undeclared, newCount, staleCount },
      null,
      2,
    ),
  );
} else {
  console.log('Security report (catalog/deploy)\n');
  for (const r of report) {
    const bySev = (s: string) => r.findings.filter((f) => f.severity === s).length;
    console.log(
      `${r.tool.padEnd(26)} level=${r.level.padEnd(13)} high=${bySev('high')} warn=${bySev('warn')} info=${bySev('info')}` +
        (r.newFindings.length ? `  NEW=${r.newFindings.length}` : '') +
        (r.fixedFindings.length ? `  fixed=${r.fixedFindings.length}` : ''),
    );
    for (const k of r.newFindings) console.log(`    + new: ${k}`);
    for (const k of r.fixedFindings) console.log(`    - no longer present (remove from baseline): ${k}`);
  }
  for (const tool of goneTools) console.log(`${tool.padEnd(26)} bundle removed: delete its ${baseline.tools[tool].length} baseline entr(ies)`);
  console.log(`\n${newCount} new finding(s) not in catalog/security-baseline.json.`);
  if (staleCount) console.log(`${staleCount} baseline entr(ies) no longer present.`);
  if (declarationWarnings.length) {
    console.log('\nDeclaration warnings:');
    declarationWarnings.forEach((w) => console.log(`  ! ${w}`));
  }
  if (remoteUnchecked.length) {
    console.log(
      "\nRemote deployURLs and images CI cannot check (inline the manifest, point it into this repository at the row's gitRef tag, or\n" +
        'publish a module-owned bundle at the release tag with its deploySHA256 and public images: AGENTS.md "Module-owned bundles"):',
    );
    remoteUnchecked.forEach((w) => console.log(`  ? ${w}`));
  }
  if (localModules.size) {
    console.log(`\nRead from .cache/oct-bundles (--local-bundles; tag and URL not checked): ${[...localModules].join(', ')}`);
  }
  if (declarationDrift.length) {
    console.log('\nDeclaration drift (catalog/declaration-review.json):');
    declarationDrift.forEach((w) => console.log(`  ~ ${w}`));
  }
  if (undeclared.length) console.log(`\nNo spec.security declaration (shown as "Not declared"): ${undeclared.join(', ')}`);
  if (hard.length) {
    console.log('\nHARD RULES FAILED:');
    hard.forEach((h) => console.log(`  x ${h}`));
  }
}

const strictFailed =
  strict && (newCount > 0 || staleCount > 0 || declarationWarnings.length > 0 || declarationDrift.length > 0 || remoteUnchecked.length > 0);
if (strictFailed && !asJson) {
  console.log('\nSTRICT MODE FAILED (the CI ratchet):');
  if (newCount) console.log('  x New findings. Fix them, or accept them deliberately: yarn security-check --update-baseline, and say why in the PR.');
  if (staleCount) console.log('  x Fixed findings are still in the baseline. Remove them: yarn security-check --update-baseline (check the diff only removes lines).');
  if (declarationWarnings.length) console.log('  x A declaration does not match its bundle (see "Declaration warnings"). Fix spec.security in catalog/tools/<id>.yaml and run scripts/gen-catalog.py.');
  if (remoteUnchecked.length) {
    console.log(
      "  x A catalog row installs from a deployURL CI cannot check (not this repository or a module-owned bundle, not at the row's tag, or\n" +
        "    not fetched), or a module-owned bundle's image can't be resolved without credentials.",
    );
  }
  if (declarationDrift.length) {
    console.log(
      '  x A bundle changed since its declaration was reviewed (see "Declaration drift"). Read the bundle diff, make sure spec.security\n' +
        '    still describes what it does (Routes, RBAC, runtime-created objects, new CRD fields that expose things), then run\n' +
        '    yarn security-check --mark-reviewed <tool> (with --local-bundles, as in the check, before a module release\'s tag is pushed),\n' +
        '    and run this check again.',
    );
  }
}
if (hard.length || strictFailed) process.exit(1);
