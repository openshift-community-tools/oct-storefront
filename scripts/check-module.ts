/**
 * Module CI: checks a module repository's deploy/ against its catalog declaration before
 * the catalog pull request, with the same code storefront CI uses (docs/extension-standard.md
 * "Module CI"; the reusable workflow .github/workflows/module-bundle.yml runs it).
 *
 * Run from a storefront checkout, against a module checkout:
 *   yarn check-module --tool oct-example --module ../oct-example              sources mode
 *   yarn check-module --tool oct-example --module ../oct-example --tag v0.1.0 tag mode
 *
 * Sources mode (pull requests and pushes) joins the module's manifests (default: the
 * files the bundle's header lists, wherever they are, in that order, then any other
 * deploy/*.yaml but the bundle; or the files given after the options, relative to the
 * module) and fails when
 *   - the derived profile exceeds spec.security: a higher level, a Route not listed, RBAC
 *     that spec.security.rbac.rules doesn't declare, an SCC or host access that
 *     spec.security.privileged doesn't list, a binding to a role the bundle doesn't define
 *     (admin, view, cluster-admin...: no declaration can list its rules), or RBAC on
 *     non-resource URLs;
 *   - for a tool in catalog/security-baseline.json, a high-severity finding its newest
 *     release's entry (else the tool's) doesn't have (a Secret read, host access...);
 *   - it breaks a module rule: a kind the storefront can't apply, an object in a
 *     namespace a cluster may lack (not created by the manifests; --allow-namespace for
 *     one every cluster that can use the tool has), AUTH_MODE not in preserve-env, an
 *     image that isn't registry/repo:tag, an admission object beyond the bundle's own CRDs,
 *     a CRD in a reserved API group (*.k8s.io, *.openshift.io...: src/utils/crd-rules.ts),
 *     no plugin image .../<tool>:<semver>-ocp<minor> (for a tool with spec.upstream, a
 *     packaged upstream project: no container named plugin in the Deployment named after
 *     spec.consolePlugin, whose image may be the upstream's own);
 *   - a Secret ships data.
 * Other new findings against the baseline are warnings (see newFindingsNote).
 * spec.security comes from this checkout's catalog/tools/<tool>.yaml, else from the
 * module's own draft catalog/tools/<tool>.yaml (a tool not in the catalog yet), else the
 * comparison is skipped, with a warning.
 *
 * Tag mode (refs/tags/v<x.y.z>) does all that, and checks the release: the bundle (default
 * deploy/bundle.yaml) is committed and the checkout clean; the tag, if present, names HEAD;
 * the bundle is under 2 MiB, no --preview, pins every image by digest and passes the other module rules;
 * every pinned tag resolves to its digest anonymously (public, never moved), on every minor
 * the tool supports the plugin tag resolves to the bundle's plugin digest, and the plugin
 * is the tag's version (not checked for spec.upstream: the rows name the pinned plugin
 * image itself); and the bundle is byte for byte what scripts/render-module-bundle.sh
 * renders from its sources (no drift). It prints the bundle's sha256 and the catalog rows.
 *
 * Writes a summary to $GITHUB_STEP_SUMMARY when set. Exit 1 on a failure, 2 on bad usage.
 *
 * Options: --tool <id> (required), --module <path> (required), --bundle <path> (default
 * deploy/bundle.yaml), --tag v<x.y.z>, --repo <name> (for the rows' deployURL; default:
 * the tool's spec.git repository, else --tool), --allow-namespace <ns> (repeatable),
 * --accept "<finding-id> <Kind>/<name>" (repeatable: a new high-severity finding the module
 * accepts, reported as a warning; never a declaration mismatch or a Secret with data),
 * --minors "4.22" (the OpenShift minors the release serves, separated by spaces or commas;
 * default: the catalog minors within the tool's spec.minOpenShift and spec.maxOpenShift,
 * which is both for a tool that sets neither).
 */
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'fs';
import { loadAll } from 'js-yaml';
import { tmpdir } from 'os';
import { dirname, join, relative, resolve } from 'path';
import { canonicalBundle } from '../src/utils/bundle-fingerprint';
import { bundlePluginImage, pluginContainerImage, semverFromImage } from '../src/utils/bundle-check';
import { compareSemver, CommunityTool } from '../src/utils/catalog-types';
import { parseToolList } from '../src/utils/parse-tools';
import { deriveProfile, findingKeys, isProtectedNamespace, parseBundle } from '../src/utils/security-profile';
import { bindingsWithoutRules, declarationMismatches, nonResourceRules, undeclaredPrivileged, undeclaredRules } from '../src/utils/security-spec';
import {
  bundleMinStorefront,
  CATALOG_MINORS,
  checkModuleBundle,
  checkModuleImages,
  firstLine,
  MAX_BUNDLE_BYTES,
  memo,
  Resolve,
  skopeoDigest,
  minorRangeProblem,
  splitImage,
  supportedMinors,
} from './module-bundle';

/** Namespaces every OpenShift cluster has (docs/extension-standard.md 3.4). */
const ALWAYS_THERE = new Set(['default', 'kube-public', 'kube-system', 'openshift', 'openshift-config', 'openshift-config-managed']);
const ORG_REPO = /^https:\/\/github\.com\/openshift-community-tools\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const HEADER_FILES = /^# Generated by oct-storefront scripts\/render-module-bundle\.sh for \S+ \S+ from (.+)\. Do not edit: images are pinned by digest\.$/;
const PREVIEW_PREFIX = '# PREVIEW, not a release bundle: generated by ';

export type Options = {
  tool: string;
  module: string;
  bundle?: string;
  sources?: string[];
  tag?: string;
  repo?: string;
  allowNamespaces?: string[];
  /** High-severity finding keys (`<id> <Kind>/<name>`) to report as warnings instead (--accept). */
  accept?: string[];
  /** The OpenShift minors the release serves (--minors); default: supportedMinors of the tool's catalog entry. */
  minors?: string[];
  /** The storefront checkout: catalog, baseline, review file and render script (default: this one). */
  storefront?: string;
};
export type Deps = { resolve?: Resolve; env?: NodeJS.ProcessEnv };
/** A group of problems with what to change. */
export type Section = { title: string; items: string[]; fix: string };
export type Result = {
  mode: 'sources' | 'tag';
  sources: string[];
  declaration: string;
  /** The OpenShift minors checked (tag mode) and the rows are for. */
  minors: string[];
  level?: string;
  failures: Section[];
  warnings: Section[];
  notes: string[];
  sha256?: string;
  rows?: string;
};

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
const tryGit = (dir: string, ...args: string[]) => {
  try {
    return git(dir, ...args).trim();
  } catch {
    return undefined;
  }
};

/** The manifests the bundle's generated header lists, relative to `module` (paths in it are relative to the git top level). */
function headerSources(bundleText: string, module: string): string[] {
  const m = HEADER_FILES.exec(bundleText.split('\n')[0].replace(PREVIEW_PREFIX, '# Generated by '));
  if (!m) return [];
  const top = tryGit(module, 'rev-parse', '--show-toplevel') || module;
  return m[1].split(', ').map((p) => relative(realpathSync(module), join(top, p)));
}

/** The tool's catalog entry: the storefront's, else the module's draft. */
function findDeclaration(o: Required<Pick<Options, 'tool' | 'module' | 'storefront'>>): { tool?: CommunityTool; from: string; draft: boolean } {
  for (const [dir, draft, label] of [
    [o.storefront, false, `the storefront catalog (catalog/tools/${o.tool}.yaml)`],
    [o.module, true, `the module's draft catalog/tools/${o.tool}.yaml (the tool isn't in the storefront catalog yet)`],
  ] as const) {
    const file = join(dir, 'catalog', 'tools', `${o.tool}.yaml`);
    if (!existsSync(file)) continue;
    const tool = parseToolList(readFileSync(file, 'utf8'), 'community').find((t) => t.metadata.name === o.tool);
    if (tool) return { tool, from: label, draft };
  }
  return { from: 'none', draft: false };
}

/** The entry of the newest release of the tool's module bundle, else the tool's own (security-check's ids). */
function newestEntry<T>(entries: Record<string, T>, tool: string, bundle: string): { id: string; value: T } | undefined {
  const prefix = `${tool} ${bundle}@v`;
  const newest = Object.keys(entries)
    .filter((k) => k.startsWith(prefix))
    .sort((a, b) => compareSemver(b.slice(prefix.length), a.slice(prefix.length)))[0];
  const id = newest || (Object.prototype.hasOwnProperty.call(entries, tool) ? tool : undefined);
  return id ? { id, value: entries[id] } : undefined;
}

const readJSON = (file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { tools: Record<string, unknown> }).tools : {});

/** What newFindings means, for the output. */
const newFindingsNote =
  'A warning, not a failure: the baseline has an entry per released bundle, so a finding can only be accepted in the catalog pull request of the release that has it (a new high-severity finding of a tool already in the baseline fails instead).';

export function checkModule(opts: Options, deps: Deps = {}): Result {
  const o = {
    bundle: 'deploy/bundle.yaml',
    sources: [] as string[],
    allowNamespaces: [] as string[],
    storefront: join(__dirname, '..'),
    ...opts,
  };
  const mode = o.tag ? 'tag' : 'sources';
  const failures: Section[] = [];
  const warnings: Section[] = [];
  const notes: string[] = [];
  const fail = (title: string, items: string[], fix: string) => items.length && failures.push({ title, items, fix });
  const result: Result = { mode, sources: [], declaration: 'none', minors: [], failures, warnings, notes };

  // ── The sources ──
  const bundleAbs = join(o.module, o.bundle);
  const bundleText = existsSync(bundleAbs) ? readFileSync(bundleAbs, 'utf8') : '';
  const listed = bundleText ? headerSources(bundleText, o.module) : [];
  const deployDir = dirname(o.bundle);
  const inDeploy = existsSync(join(o.module, deployDir))
    ? readdirSync(join(o.module, deployDir))
        .filter((f) => /\.ya?ml$/.test(f))
        .map((f) => join(deployDir, f))
        .filter((f) => resolve(o.module, f) !== resolve(bundleAbs))
        .sort()
    : [];
  let sources = o.sources;
  if (!sources.length) {
    const extra = inDeploy.filter((f) => !listed.includes(f));
    // A release renders what the bundle's header lists, wherever the files are; a pull
    // request may add files to deploy/, or remove listed ones.
    const gone = listed.filter((f) => !existsSync(join(o.module, f)));
    sources = mode === 'tag' && listed.length ? listed : [...listed.filter((f) => !gone.includes(f)), ...extra];
    if (mode === 'sources' && gone.length) notes.push(`${gone.join(', ')}, listed in ${o.bundle}'s header, no longer exist${gone.length > 1 ? '' : 's'}; not checked`);
    if (listed.length && extra.length) {
      notes.push(
        `${extra.join(', ')} ${extra.length > 1 ? 'are' : 'is'} not in ${o.bundle}'s file list; ` +
          (mode === 'tag' ? 'not rendered (name the sources to change that)' : 'checked too (name the sources to leave it out)'),
      );
    }
  }
  result.sources = sources;
  const missing = sources.filter((f) => !existsSync(join(o.module, f)));
  fail('Missing manifests', missing.length ? missing : sources.length ? [] : [`no manifests in ${deployDir}/`], 'Name manifests that exist in the module repository.');
  if (failures.length) return result;

  const joined = sources.map((f) => readFileSync(join(o.module, f), 'utf8')).join('\n---\n');
  try {
    if (!(loadAll(joined) as unknown[]).some((d) => d && typeof d === 'object' && (d as { kind?: string }).kind)) throw new Error('no Kubernetes objects');
  } catch (e) {
    fail('Invalid manifests', [firstLine(e)], 'Fix the YAML in deploy/.');
    return result;
  }
  const docs = parseBundle(joined);
  const profile = deriveProfile(joined);
  result.level = profile.level;

  // ── Module rules, before rendering ──
  const decl = findDeclaration(o);
  const plugin = decl.tool?.spec.consolePlugin || o.tool;
  // A packaged upstream project runs the upstream's plugin image, found by its container. This
  // checks a module bundle, so its rows are module-owned: the only rows where spec.upstream
  // changes the plugin image rules (on plugin-only rows it is credit only).
  const upstream = Boolean(decl.tool?.spec.upstream);
  // The minors the release serves: --minors, else the tool's range within the catalog's.
  // Explicit minors must be catalog minors within the tool's range too: rows for others fail the catalog.
  const supported = supportedMinors(decl.tool?.spec);
  const minors = o.minors?.length ? CATALOG_MINORS.filter((m) => o.minors!.includes(m)) : supported;
  result.minors = minors;
  const unknownMinors = (o.minors || []).filter((m) => !CATALOG_MINORS.includes(m));
  const outside = minors.filter((m) => !supported.includes(m));
  const rangeProblem = minorRangeProblem(decl.tool?.spec);
  const range = `${decl.tool?.spec.minOpenShift || '-'}..${decl.tool?.spec.maxOpenShift || '-'}`;
  fail(
    'OpenShift minors',
    rangeProblem
      ? [`${o.tool}: ${rangeProblem}`]
      : unknownMinors.length
        ? [`${unknownMinors.join(', ')}: not an OpenShift minor the catalog supports (${CATALOG_MINORS.join(', ')})`]
        : !supported.length
          ? [`spec.minOpenShift and spec.maxOpenShift of ${o.tool} (${range}) leave none of the catalog's OpenShift minors (${CATALOG_MINORS.join(', ')})`]
          : outside.length
            ? [`${outside.join(', ')}: outside ${o.tool}'s spec.minOpenShift/maxOpenShift (${range}); its rows may list only ${supported.join(', ')}`]
            : [],
    "Name the minors the release serves with --minors (the workflow's minors input), within the tool's spec.minOpenShift/maxOpenShift and the catalog's minors.",
  );
  if (failures.length) return result;
  // The rows will need the storefront release of the bundle's newest kind (bundleMinStorefront).
  const rules = checkModuleBundle(joined, bundleMinStorefront(joined), { sources: true });
  if (upstream) {
    if (!pluginContainerImage(joined, plugin)) {
      rules.push(`no plugin image: a packaged upstream project (spec.upstream) needs a Deployment ${plugin} (named after spec.consolePlugin) with a container named plugin`);
    }
  } else {
    const pluginImage = bundlePluginImage(joined, plugin);
    if (!pluginImage || !splitImage(pluginImage).repo.endsWith(`/${o.tool}`) || !/-ocp\d+\.\d+$/.test(splitImage(pluginImage).tag || '') || !semverFromImage(pluginImage)) {
      rules.push(`no plugin image .../${o.tool}:<semver>-ocp<minor> in Deployment ${plugin} (container plugin)${pluginImage ? `: it has ${pluginImage}` : ''}`);
    }
  }
  // Only a namespace that isn't the platform's or the storefront's can be the tool's own
  // (checkModuleBundle refuses shipping one of those), as deriveProfile judges it.
  const own = new Set(
    docs.filter((d) => d.kind === 'Namespace' && d.metadata?.name && !isProtectedNamespace(String(d.metadata.name))).map((d) => String(d.metadata.name)),
  );
  const allowed = new Set([...ALWAYS_THERE, ...o.allowNamespaces]);
  for (const d of docs) {
    const ns = d.metadata?.namespace;
    if (ns && !own.has(ns) && !allowed.has(ns)) {
      rules.push(
        `${d.kind}/${d.metadata?.name} is in namespace ${ns}, which the manifests don't create: the storefront refuses the whole install on a cluster without it. ` +
          'Put it in the tool\'s own namespace, or ship the rules as a ClusterRole and grant them there at runtime (guide 3.4)',
      );
    }
  }
  const secrets = findingKeys(profile).filter((k) => k.startsWith('secret-with-data '));
  fail('Module rules', [...rules, ...secrets.map((k) => `${k}: never ship credentials in a manifest`)], "Change the module's deploy/ manifests (docs/extension-standard.md 3.4).");

  // ── The declaration ──
  if (!decl.tool) {
    warnings.push({
      title: 'No declaration',
      items: [`neither the storefront nor the module has catalog/tools/${o.tool}.yaml, so nothing was compared with spec.security`],
      fix: `Keep a draft of the catalog entry as catalog/tools/${o.tool}.yaml in the module (from docs/extension-template/catalog/tools/oct-example.yaml) until the tool is in the catalog.`,
    });
  } else if (!decl.tool.spec.security) {
    result.declaration = decl.from;
    fail('No spec.security', [`catalog/tools/${o.tool}.yaml has no spec.security; module-owned rows require it`], 'Add spec.security (docs/extension-standard.md 3.6).');
  } else {
    result.declaration = decl.from;
    const declared = decl.tool.spec.security;
    const exceeds = [
      ...declarationMismatches(profile, declared),
      ...undeclaredRules(profile, declared).map((r) => `RBAC not in spec.security.rbac.rules: ${r}`),
      ...undeclaredPrivileged(profile, declared),
    ];
    fail(
      "The manifests exceed the tool's spec.security",
      exceeds,
      decl.draft
        ? `Change the module's deploy/ manifests, or update spec.security in the module's catalog/tools/${o.tool}.yaml (the draft the catalog pull request copies), with a why for each rule.`
        : `Change the module's deploy/ manifests, or, if the tool needs this, widen spec.security in oct-storefront catalog/tools/${o.tool}.yaml first, ` +
            'in a catalog pull request (with a why for each rule; it covers every version in the catalog, so keep it a superset). Run this again once it is merged.',
    );
  }
  fail(
    "Bindings to roles the bundle doesn't define",
    bindingsWithoutRules(joined),
    "spec.security.rbac.rules can't describe a built-in role (admin, edit, view, cluster-admin) or a role from elsewhere: ship a Role or ClusterRole of the tool's own with only the rules it needs, bind that, and declare its rules.",
  );
  fail(
    'RBAC on non-resource URLs',
    nonResourceRules(profile),
    "spec.security can't declare non-resource URLs, so no declaration covers these: remove them from the module's deploy/ (a plugin backend checks callers with SelfSubjectAccessReviews and needs none), or ask in oct-storefront first.",
  );

  // ── The baseline and the declaration review (storefront CI's ratchet, early) ──
  // Against the entry the next release inherits, as security-check does: the newest
  // release's, else the tool's. A tool with an entry fails on a new high finding (unchanged
  // manifests reproduce its keys); other new findings, and every finding of a tool without
  // an entry, are warnings: only the release's catalog pull request can add them.
  const baseline = newestEntry(readJSON(join(o.storefront, 'catalog', 'security-baseline.json')) as Record<string, string[]>, o.tool, o.bundle);
  const known = new Set(baseline?.value || []);
  const high = new Set(profile.findings.filter((f) => f.severity === 'high').map((f) => `${f.id} ${f.object}`));
  const fresh = findingKeys(profile).filter((k) => !known.has(k) && !k.startsWith('secret-with-data '));
  const freshHigh = baseline ? fresh.filter((k) => high.has(k)) : [];
  // --accept (the workflow's accept-findings) turns only these into warnings: never a
  // declaration mismatch or a Secret with data, which fail above.
  const accept = new Set((o.accept || []).map((k) => k.trim()).filter(Boolean));
  fail(
    `New high-severity findings (not in catalog/security-baseline.json for ${baseline?.id})`,
    freshHigh.filter((k) => !accept.has(k)),
    "Change the module's deploy/ manifests. If the tool really needs this, list the keys in the module's CI (accept-findings in .github/workflows/ci.yml, in this pull request, so reviewers see it); the release's catalog pull request then adds them to the baseline with yarn security-check --update-baseline and says why.",
  );
  const accepted = freshHigh.filter((k) => accept.has(k));
  if (accepted.length) {
    warnings.push({
      title: "New high-severity findings accepted in this module's CI",
      items: accepted,
      fix: "Accepted in this module's CI; the catalog pull request reviews them against the baseline. Remove them from accept-findings once the release's catalog pull request has added them.",
    });
  }
  const stale = [...accept].filter((k) => !(fresh.includes(k) && high.has(k)));
  if (stale.length) {
    warnings.push({
      title: 'Stale accepts',
      items: stale,
      fix: 'These match no new high-severity finding (fixed, or already in the baseline): remove them from accept-findings.',
    });
  }
  const rest = fresh.filter((k) => !freshHigh.includes(k));
  if (rest.length) {
    warnings.push({
      title: `New findings (not in catalog/security-baseline.json${baseline ? ` for ${baseline.id}` : `: ${o.tool} has no entry yet`})`,
      items: rest,
      fix: `Fix them in deploy/, or accept them in the release's catalog pull request with yarn security-check --update-baseline and say why: storefront CI fails that pull request until then. ${newFindingsNote}`,
    });
  }
  const reviewed = newestEntry(readJSON(join(o.storefront, 'catalog', 'declaration-review.json')) as Record<string, string>, o.tool, o.bundle);
  const fingerprint = `sha256:${sha256(canonicalBundle(joined))}`;
  if (decl.tool?.spec.security) {
    notes.push(
      reviewed?.value === fingerprint
        ? `Declaration review: the manifests match the reviewed ${reviewed.id} (apart from image tags and version labels).`
        : `Declaration review: the manifests differ from ${reviewed ? `the reviewed ${reviewed.id}` : 'any reviewed bundle'}, so the release's catalog pull request needs yarn security-check --local-bundles --mark-reviewed ${o.tool}, after checking spec.security still describes them.`,
    );
  }
  if (mode === 'sources') return result;

  // ── Tag mode: the release ──
  const tag = o.tag || '';
  const version = tag.slice(1);
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    fail('Release tag', [`${tag} is not v<x.y.z>`], 'Tag releases v<x.y.z>.');
    return result;
  }
  const releaseFix = (what: string) =>
    `${what} A published tag never moves: fix it in a new version, rendered with scripts/render-module-bundle.sh, its bundle committed alone, and tagged on that commit (docs/extension-standard.md 3.7).`;
  if (!bundleText) {
    fail('Release bundle', [`no ${o.bundle} at ${tag}`], releaseFix('Render the bundle and commit it before tagging.'));
    return result;
  }
  const release: string[] = [];
  const top = tryGit(o.module, 'rev-parse', '--show-toplevel');
  if (!top) release.push(`${o.module} is not a git checkout`);
  else {
    const files = [o.bundle, ...sources];
    if (tryGit(o.module, 'ls-files', '--error-unmatch', '--', ...files) === undefined) release.push(`not committed: ${files.filter((f) => tryGit(o.module, 'ls-files', '--error-unmatch', '--', f) === undefined).join(', ')}`);
    const dirty = tryGit(o.module, 'status', '--porcelain', '--', ...files);
    if (dirty) release.push(`uncommitted changes (tag mode checks what the tag holds): ${dirty.split('\n').join('; ')}`);
    const at = tryGit(o.module, 'rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`);
    const head = tryGit(o.module, 'rev-parse', 'HEAD');
    if (at && at !== head) release.push(`tag ${tag} names ${at}, but the checkout is at ${head}`);
  }
  if (statSync(bundleAbs).size > MAX_BUNDLE_BYTES) release.push(`${o.bundle} is larger than 2 MiB; catalog-service won't fetch it`);
  release.push(...checkModuleBundle(bundleText, bundleMinStorefront(bundleText)));
  const bundlePlugin = upstream ? pluginContainerImage(bundleText, plugin) : bundlePluginImage(bundleText, plugin);
  // A packaged upstream project's plugin carries the upstream's tag; the tag's version is the packaging release.
  if (!upstream && semverFromImage(bundlePlugin) !== version) release.push(`the bundle's plugin image ${bundlePlugin || '(none)'} is not version ${version} (the tag)`);
  fail('Release bundle', release, releaseFix(`${o.bundle} must be the rendered, committed bundle of ${tag}.`));

  // Public, pinned and never moved; on every minor the release serves, the plugin the row names is the bundle's.
  const lookup = memo(deps.resolve || skopeoDigest);
  const registry: string[] = [];
  const { repo: pluginRepo } = splitImage(bundlePlugin);
  const rowImage = (minor: string) => (upstream ? bundlePlugin : `${pluginRepo}:${version}-ocp${minor}`);
  for (const minor of minors) {
    const r = checkModuleImages(bundleText, plugin, { version, openshift: [minor], image: rowImage(minor) }, lookup, { upstream });
    registry.push(...r.errors, ...r.unchecked);
  }
  fail(
    'Images',
    [...new Set(registry)].filter((e) => !e.startsWith("the bundle's plugin image ")),
    releaseFix('Every image must be public, pinned by digest, and the same build on every minor the release serves.'),
  );

  // No drift: the bundle is what its sources render to. --preview renders without the
  // release checks done above (and writes elsewhere); its header differs only in its start.
  const work = mkdtempSync(join(tmpdir(), 'oct-check-module-'));
  try {
    const out = join(work, 'bundle.yaml');
    const r = spawnSync(
      'bash',
      [
        join(o.storefront, 'scripts', 'render-module-bundle.sh'),
        '--preview',
        '--tool',
        o.tool,
        '--version',
        version,
        '--repo',
        repoName(o, decl.tool),
        '--minors',
        minors.join(' '),
        ...(upstream ? ['--upstream', '--plugin', plugin] : []),
        '--out',
        out,
        ...sources,
      ],
      { cwd: o.module, encoding: 'utf8', env: deps.env || process.env },
    );
    if (r.status !== 0 || !existsSync(out)) {
      fail('Drift', [`render-module-bundle.sh failed: ${(r.stderr || r.stdout || '').trim().split('\n').filter((l) => !l.includes('WARNING')).join(' ') || `exit ${r.status}`}`], releaseFix('Fix what the render script reports.'));
    } else {
      const rendered = readFileSync(out, 'utf8');
      const expected = rendered.startsWith(PREVIEW_PREFIX) ? `# Generated by ${rendered.slice(PREVIEW_PREFIX.length)}` : rendered;
      if (expected !== bundleText) {
        const a = bundleText.split('\n');
        const b = expected.split('\n');
        const i = a.findIndex((l, n) => l !== b[n]);
        const line = i < 0 ? b.length : i;
        fail(
          'Drift',
          [`${o.bundle} is not what ${sources.join(', ')} render to; first difference at line ${line + 1}: committed ${JSON.stringify(a[line] ?? '(end)')}, rendered ${JSON.stringify(b[line] ?? '(end)')}`],
          releaseFix('Never edit the bundle by hand, and render it from the same commit as its sources.'),
        );
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  result.sha256 = sha256(readFileSync(bundleAbs));
  const commit = tryGit(o.module, 'rev-parse', 'HEAD');
  if (!failures.length && commit) {
    const url = `https://raw.githubusercontent.com/openshift-community-tools/${repoName(o, decl.tool)}/${commit}/${o.bundle}`;
    result.rows = minors.map(
      (m) =>
        `    - version: "${version}"\n      channel: stable\n      openshift: ["${m}"]\n      image: ${rowImage(m)}\n` +
        `      gitRef: ${tag}\n      deployURL: ${url}\n      deploySHA256: "${result.sha256}"\n      minStorefront: "${bundleMinStorefront(bundleText)}"\n`,
    ).join('');
  }
  return result;
}

function repoName(o: Options, tool?: CommunityTool): string {
  return o.repo || ORG_REPO.exec(tool?.spec.git || '')?.[1] || o.tool;
}

export function formatText(r: Result, o: Options): string {
  const out: string[] = [`Module check (${r.mode} mode): ${o.tool}${o.tag ? ` ${o.tag}` : ''}`, `  sources:     ${r.sources.join(', ') || '(none)'}`];
  out.push(`  declaration: ${r.declaration}`);
  if (r.minors.length) out.push(`  minors:      OpenShift ${r.minors.join(', ')}`);
  if (r.level) out.push(`  derived:     level ${r.level}`);
  const section = (mark: string) => (s: Section) => {
    out.push('', `${s.title}:`, ...s.items.map((i) => `  ${mark} ${i}`), `  -> ${s.fix}`);
  };
  r.failures.forEach(section('x'));
  r.warnings.forEach(section('!'));
  if (r.notes.length) out.push('', ...r.notes.map((n) => `Note: ${n}`));
  if (r.sha256) out.push('', `Bundle ${o.bundle || 'deploy/bundle.yaml'} sha256: ${r.sha256}`);
  if (r.rows) out.push('', `Catalog rows for oct-storefront catalog/tools/${o.tool}.yaml (top of spec.versions; then scripts/gen-catalog.py):`, '', r.rows.trimEnd());
  out.push('', r.failures.length ? `FAILED: ${r.failures.map((s) => s.title).join('; ')}` : `PASSED${r.warnings.length ? ' with warnings' : ''}`);
  return out.join('\n');
}

export function formatSummary(r: Result, o: Options): string {
  const out = [`### Module bundle: ${o.tool} (${r.mode} mode${o.tag ? `, ${o.tag}` : ''}): ${r.failures.length ? 'failed' : 'passed'}`, ''];
  out.push(`Sources: ${r.sources.map((s) => `\`${s}\``).join(', ') || '(none)'}  `, `Declaration: ${r.declaration}  `);
  if (r.minors.length) out.push(`OpenShift minors: ${r.minors.join(', ')}  `);
  if (r.level) out.push(`Derived level: \`${r.level}\``);
  for (const [mark, list] of [['Failed', r.failures], ['Warning', r.warnings]] as const) {
    for (const s of list) out.push('', `**${mark}: ${s.title}**`, '', ...s.items.map((i) => `- ${i}`), '', s.fix);
  }
  if (r.notes.length) out.push('', ...r.notes.map((n) => `- ${n}`));
  if (r.sha256) out.push('', `Bundle sha256: \`${r.sha256}\``);
  if (r.rows) out.push('', 'Catalog rows:', '', '```yaml', r.rows.trimEnd(), '```');
  return `${out.join('\n')}\n`;
}

function main(argv: string[]): number {
  const o: Options = { tool: '', module: '', sources: [], allowNamespaces: [], accept: [], minors: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--tool') o.tool = value();
    else if (a === '--module') o.module = resolve(value());
    else if (a === '--bundle') o.bundle = value();
    else if (a === '--tag') o.tag = value();
    else if (a === '--repo') o.repo = value();
    else if (a === '--allow-namespace') o.allowNamespaces!.push(value());
    else if (a === '--accept') o.accept!.push(value());
    else if (a === '--minors') o.minors!.push(...value().split(/[\s,]+/).filter(Boolean));
    else if (a === '--storefront') o.storefront = resolve(value()); // tests: another catalog and baseline
    else if (a === '-h' || a === '--help') {
      console.log(readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*\n?/, '').replace(/^ \* ?/gm, ''));
      return 0;
    } else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else o.sources!.push(a);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(o.tool)) throw new Error('--tool <id> is required');
  if (!o.module || !existsSync(o.module)) throw new Error('--module <path to the module checkout> is required');
  const r = checkModule(o);
  console.log(formatText(r, o));
  if (process.env.GITHUB_ACTIONS === 'true') {
    // Annotations on the run's summary page; one line each, so no newlines in them.
    for (const s of r.failures) for (const i of s.items) console.log(`::error title=${s.title.replace(/[:,\n]/g, ' ')}::${i.replace(/\n/g, ' ')}`);
    for (const s of r.warnings) for (const i of s.items) console.log(`::warning title=${s.title.replace(/[:,\n]/g, ' ')}::${i.replace(/\n/g, ' ')}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatSummary(r, o));
  return r.failures.length ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(__filename)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`check-module: ${(e as Error).message}`);
    process.exitCode = 2;
  }
}
