/**
 * Module-owned bundles, for scripts/security-check.ts (AGENTS.md "Module-owned bundles").
 *
 * A module-owned catalog row installs a bundle its module publishes:
 *   gitRef:       v<version>
 *   deployURL:    https://raw.githubusercontent.com/openshift-community-tools/<repo>/<commit>/deploy/bundle.yaml
 *   deploySHA256: sha256 of that file
 * where <repo> is the tool's spec.git repository and <commit> is the 40-hex commit the
 * v<version> tag names (scripts/render-module-bundle.sh writes the file and prints the rows).
 * A commit URL serves the same bytes forever; the tag ties it to the release.
 *
 * readModuleURL checks the row's shape, that the tag names that commit (and no branch has
 * the tag's name), fetches the file and checks it against the row's sha256. A row CI can't
 * check (another URL, no sha256, the tag not pushed, a failed lookup or fetch) returns a
 * reason: the caller treats it as remote and unchecked, which fails --strict. A wrong tag
 * or wrong bytes are an error.
 *
 * checkModuleBundle and checkModuleImages are the rules a module bundle meets on top of
 * the checks every bundle gets (derived profile, baseline, declaration).
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { admissionProblems } from '../src/utils/admission';
import { reservedCrdProblems } from '../src/utils/crd-rules';
import { bundlePluginImage, pluginContainerImage, semverFromImage } from '../src/utils/bundle-check';
import { CommunityToolSpec, compareSemver, imageForRow, openshiftList, ToolVersion } from '../src/utils/catalog-types';
import { KIND_MODELS, KIND_SINCE } from '../src/utils/k8s-models';
import { deriveProfile, isProtectedNamespace, parseBundle } from '../src/utils/security-profile';

/** 1.7.0 is the first storefront that converges a whole bundle on Update (D6). */
export const MODULE_MIN_STOREFRONT = '1.7.0';
/** catalog-service's fetch-yaml limit: clusters can't download a bigger file. */
export const MAX_BUNDLE_BYTES = 2 << 20;
/** The first line render-module-bundle.sh --preview writes. */
export const PREVIEW_HEADER = '# PREVIEW';
/**
 * The OpenShift minors the catalog supports: OCP_MINORS in validate-catalog.sh and
 * SUPPORTED in render-module-bundle.sh.
 */
export const CATALOG_MINORS = ['4.21', '4.22', '5.0'];

const MINOR = /^(\d+)\.(\d+)/;
const minorKey = (m: string) => (MINOR.exec(String(m).trim()) || []).slice(1, 3).map((n) => parseInt(n, 10));
const minorCmp = (a: string, b: string) => {
  const [am, ai] = minorKey(a);
  const [bm, bi] = minorKey(b);
  return am !== bm ? am - bm : ai - bi;
};

/**
 * What is wrong with a tool's spec.minOpenShift / spec.maxOpenShift, or '': each, when
 * set, must start with <major>.<minor> (as validate-catalog.sh reads it).
 */
export function minorRangeProblem(spec?: Pick<CommunityToolSpec, 'minOpenShift' | 'maxOpenShift'>): string {
  const bad = (['minOpenShift', 'maxOpenShift'] as const).filter((k) => spec?.[k] && !MINOR.test(String(spec[k]).trim()));
  return bad.length ? `spec.${bad.join(' and spec.')} (${bad.map((k) => spec![k]).join(', ')}) is not <major>.<minor>` : '';
}

/**
 * The catalog minors a tool supports: CATALOG_MINORS within its spec.minOpenShift and
 * spec.maxOpenShift (both optional; without them, every catalog minor). A release needs
 * rows and images for exactly these (validate-catalog.sh checks the same). None when the
 * range is malformed (minorRangeProblem).
 */
export function supportedMinors(spec?: Pick<CommunityToolSpec, 'minOpenShift' | 'maxOpenShift'>): string[] {
  if (minorRangeProblem(spec)) return [];
  return CATALOG_MINORS.filter(
    (m) => (!spec?.minOpenShift || minorCmp(m, spec.minOpenShift) >= 0) && (!spec?.maxOpenShift || minorCmp(m, spec.maxOpenShift) <= 0),
  );
}
const ORG = 'openshift-community-tools';
const PRESERVE_ENV = 'communitytools.io/preserve-env';
const TRIGGERS = 'image.openshift.io/triggers';
const RAW = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;
const GIT_REPO = /^https:\/\/github\.com\/openshift-community-tools\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PINNED = /^[^@\s]+:[^@/:\s]+@sha256:[0-9a-f]{64}$/;
const TAGGED = /^[^@\s]+:[^@/:\s]+$/;

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export type ModuleRow = Pick<ToolVersion, 'version' | 'gitRef' | 'deploySHA256'>;
export type ModuleFile = { repo: string; ref: string; path: string; text: string; local: boolean };
export type Fetch = (url: string) => Buffer;
/** Digest (`sha256:<hex>`) an image reference resolves to anonymously; throws when it can't. */
export type Resolve = (ref: string) => string;
/** What a repository's tag and same-named branch point at; throws when it can't list them. */
export type TagLookup = (repo: string, tag: string) => { commit?: string; branch: boolean };

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
export const firstLine = (e: unknown) =>
  (String((e as { stderr?: Buffer }).stderr || '').trim() || (e as Error).message || String(e)).split('\n')[0];

/**
 * https only, the same size cap as catalog-service; a redirect is a failure (a raw commit
 * URL never redirects), and the path is sent as written (readModuleURL refuses dot segments).
 */
export const curlFetch: Fetch = (url) =>
  execFileSync('curl', ['-fsS', '--proto', '=https', '--path-as-is', '-L', '--max-redirs', '0', '--max-time', '30', '--max-filesize', String(MAX_BUNDLE_BYTES), url], {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_BUNDLE_BYTES + 1,
  });

/** `git ls-remote` on the public repository, anonymously: the commit the tag names (peeled), and whether a branch has its name. */
export const gitTagLookup: TagLookup = (repo, tag) => {
  const out = execFileSync('git', ['ls-remote', `https://github.com/${ORG}/${repo}`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`, `refs/heads/${tag}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const refs = new Map(out.split('\n').filter(Boolean).map((l) => [l.split('\t')[1], l.split('\t')[0]] as [string, string]));
  return { commit: refs.get(`refs/tags/${tag}^{}`) || refs.get(`refs/tags/${tag}`), branch: refs.has(`refs/heads/${tag}`) };
};

/**
 * The digest of the manifest a reference names, looked up with no credentials: the sha256
 * of the raw manifest, which is what the registry calls its digest (for a multi-arch
 * image, the list's), and works for images of any architecture.
 */
export const skopeoDigest: Resolve = (ref) =>
  `sha256:${sha256(
    execFileSync('skopeo', ['inspect', '--raw', '--no-creds', `docker://${ref}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 << 20,
      timeout: 120_000,
    }),
  )}`;

/** Remembers each answer, failures included, so a run asks once per input. */
export function memo<A extends unknown[], R>(f: (...a: A) => R): (...a: A) => R {
  const seen = new Map<string, { value?: R; error?: unknown }>();
  return (...a) => {
    const key = JSON.stringify(a);
    if (!seen.has(key)) {
      try {
        seen.set(key, { value: f(...a) });
      } catch (error) {
        seen.set(key, { error: error ?? new Error('failed') });
      }
    }
    const r = seen.get(key)!;
    if (r.error !== undefined) throw r.error;
    return r.value as R;
  };
}

/** `quay.io/org/x:1.0.0-ocp4.22@sha256:...` -> repository, tag, digest. */
export function splitImage(ref: string): { repo: string; tag?: string; digest?: string } {
  const [name, digest] = ref.split('@');
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  return colon > slash ? { repo: name.slice(0, colon), tag: name.slice(colon + 1), digest } : { repo: name, digest };
}

/** The module repository and file a URL names, if it is a raw file of an org repository other than the storefront. */
export function moduleURLParts(url: string): { repo: string; ref: string; path: string } | undefined {
  const m = RAW.exec(url);
  if (!m || m[1] !== ORG || m[2].toLowerCase() === 'oct-storefront') return undefined;
  return { repo: m[2], ref: m[3], path: m[4] };
}

/**
 * The file a module-owned row installs, checked against its tag and its deploySHA256; a
 * reason when the row isn't one CI can check; an error when its tag or bytes are wrong.
 * `gitURL` is the tool's spec.git. With `cacheDir`, a file `<cacheDir>/<sha256>.yaml` with
 * the exact bytes is used instead, and the tag isn't looked up (security-check
 * --local-bundles: checks before the tag is pushed; `local` is then true).
 */
export function readModuleURL(
  url: string,
  row: ModuleRow,
  gitURL: string | undefined,
  opts: { fetch?: Fetch; tags?: TagLookup; cacheDir?: string } = {},
): ModuleFile | { reason: string } | { error: string } {
  const parts = moduleURLParts(url);
  if (!parts) return { reason: 'not a file in an openshift-community-tools module repository' };
  const { repo, ref, path } = parts;
  if (![repo, ...path.split('/')].every((s) => SAFE_SEGMENT.test(s) && s !== '.' && s !== '..')) return { reason: 'path leaves the repository' };
  const gitRepo = GIT_REPO.exec(gitURL || '')?.[1];
  if (!gitRepo) return { reason: `spec.git ${gitURL || '(none)'} is not https://github.com/${ORG}/<repo>` };
  if (repo.toLowerCase() !== gitRepo.toLowerCase()) return { reason: `URL repository ${repo} is not the tool's spec.git repository ${gitRepo}` };
  if (!COMMIT.test(ref)) return { reason: `URL ref ${ref} is not a commit (module rows point at the 40-hex commit their v<version> tag names)` };
  const tag = row.gitRef || '';
  if (!RELEASE_TAG.test(tag) || tag !== `v${row.version}`) return { reason: `gitRef ${tag || '(none)'} is not the row's release tag v${row.version || '?'}` };
  const want = row.deploySHA256 || '';
  if (!SHA256.test(want)) return { reason: 'no deploySHA256 (64 lowercase hex characters) pins the file' };

  let bytes: Buffer | undefined;
  const cached = opts.cacheDir ? join(opts.cacheDir, `${want}.yaml`) : '';
  if (cached && existsSync(cached)) {
    const b = readFileSync(cached);
    if (sha256(b) === want) bytes = b;
  }
  const local = Boolean(bytes);
  if (!local) {
    let at: ReturnType<TagLookup>;
    try {
      at = (opts.tags || gitTagLookup)(repo, tag);
    } catch (e) {
      return { reason: `can't list the tags of ${ORG}/${repo}: ${firstLine(e)}` };
    }
    if (at.branch) return { error: `${ORG}/${repo} has a branch named ${tag}; delete it (a release tag's name must not also be a branch)` };
    if (!at.commit) return { reason: `${ORG}/${repo} has no tag ${tag} (push it before the catalog pull request)` };
    if (at.commit !== ref) return { error: `tag ${tag} of ${ORG}/${repo} names commit ${at.commit}, but the row's deployURL is at ${ref}` };
    try {
      bytes = (opts.fetch || curlFetch)(url);
    } catch (e) {
      return { reason: `fetch failed: ${firstLine(e)}` };
    }
  }
  const got = sha256(bytes!);
  if (got !== want) return { error: `${url} has sha256 ${got}, but the row's deploySHA256 is ${want}` };
  if (bytes!.length > MAX_BUNDLE_BYTES) return { error: `${url} is larger than 2 MiB; catalog-service won't fetch it` };
  try {
    return { repo, ref, path, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), local };
  } catch {
    return { error: `${url} is not valid UTF-8` };
  }
}

type Obj = Record<string, any>;

/**
 * The minStorefront a module bundle's rows need: MODULE_MIN_STOREFRONT, or the release that
 * first applies a newer kind the bundle has (KIND_SINCE: admission objects need 1.9.0). The
 * render script and check-module print it in the rows.
 */
export function bundleMinStorefront(text: string): string {
  let min = MODULE_MIN_STOREFRONT;
  for (const d of parseBundle(text)) {
    const since = has(KIND_SINCE, String(d.kind)) ? KIND_SINCE[String(d.kind)] : '';
    if (since && compareSemver(since, min) > 0) min = since;
  }
  return min;
}

/** Every container and init container of a pod template in the bundle. */
function podContainers(doc: Obj): Obj[] {
  const spec = doc.spec?.template?.spec || doc.spec?.jobTemplate?.spec?.template?.spec || (doc.kind === 'Pod' ? doc.spec : undefined);
  return spec ? [...(spec.initContainers || []), ...(spec.containers || [])].filter((c) => c && typeof c === 'object') : [];
}

/** `quay.io/x/y:1` names its registry; `x/y:1` and `y:1` leave it to the node's configuration. */
function namesRegistry(ref: string): boolean {
  const first = ref.split('/')[0];
  return ref.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
}

/**
 * What a module bundle breaks of the rules for module-owned rows (each a hard error):
 * not a --preview bundle; minStorefront at least 1.7.0; only kinds the storefront applies,
 * none newer than minStorefront; every image pinned as registry/repo:tag@sha256 (the tag
 * keeps the version readable) and never replaced by an image trigger; no Namespace with a
 * platform or storefront name (isProtectedNamespace); AUTH_MODE kept on
 * update (an env var listed in communitytools.io/preserve-env, not a ConfigMap key the
 * bundle resets); admission objects that check only the bundle's own CRDs, through its own
 * Services (admissionProblems, the rule the apply engine enforces); no CRD in a reserved API
 * group (reservedCrdProblems, enforced by the apply engine too). With `sources`, `text` is the module's deploy/ manifests joined, before
 * rendering (scripts/check-module.ts): images must then be registry/repo:tag, as the
 * render script wants them, instead of pinned.
 */
export function checkModuleBundle(text: string, minStorefront?: string, opts: { sources?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (!opts.sources && text.startsWith(PREVIEW_HEADER)) errors.push('a --preview bundle is not a release bundle (render it again without --preview)');
  if (!minStorefront || compareSemver(minStorefront, MODULE_MIN_STOREFRONT) < 0) {
    errors.push(`module-owned rows need versions[].minStorefront: "${MODULE_MIN_STOREFRONT}" or newer (the first storefront that converges a whole bundle on Update)`);
  }
  const docs = parseBundle(text);
  for (const kind of [...new Set(docs.map((d) => String(d.kind)))].sort()) {
    if (!has(KIND_MODELS, kind)) errors.push(`kind ${kind} is not one the storefront can apply (KIND_MODELS in src/utils/k8s-models.ts)`);
    else if (has(KIND_SINCE, kind) && (!minStorefront || compareSemver(minStorefront, KIND_SINCE[kind]) < 0)) {
      errors.push(`kind ${kind} needs versions[].minStorefront: "${KIND_SINCE[kind]}" or newer`);
    }
  }
  for (const img of deriveProfile(text).images) {
    if (opts.sources) {
      if (!TAGGED.test(img.ref) || img.ref.endsWith(':latest')) {
        errors.push(`${img.workload}: image ${img.ref} is not repo:tag (a release tag, not :latest; the render script pins it by digest)`);
      } else if (!namesRegistry(img.ref)) errors.push(`${img.workload}: image ${img.ref} doesn't name its registry (write quay.io/..., docker.io/...)`);
    } else if (!PINNED.test(img.ref)) errors.push(`${img.workload}: image ${img.ref} is not pinned as repo:tag@sha256:<digest> (render the bundle with scripts/render-module-bundle.sh)`);
    else if (!namesRegistry(img.ref)) errors.push(`${img.workload}: image ${img.ref} doesn't name its registry (write quay.io/..., docker.io/...)`);
  }
  errors.push(...admissionProblems(docs));
  errors.push(...reservedCrdProblems(docs));
  for (const d of docs.filter((x) => x.kind === 'Namespace' && isProtectedNamespace(String(x.metadata?.name || '')))) {
    errors.push(`Namespace ${d.metadata?.name} is the platform's or the storefront's: a module never creates or owns one (use its own namespace)`);
  }
  const authConfigMaps = new Set(docs.filter((d) => d.kind === 'ConfigMap' && d.data && has(d.data, 'AUTH_MODE')).map((d) => d.metadata?.name));
  for (const d of docs) {
    if (d.metadata?.annotations && has(d.metadata.annotations, TRIGGERS)) {
      errors.push(`${d.kind}/${d.metadata?.name}: has ${TRIGGERS}, which would replace the pinned images`);
    }
    if (d.kind !== 'Deployment') continue;
    const containers = podContainers(d);
    const preserved = String(d.metadata?.annotations?.[PRESERVE_ENV] || '').split(',').map((s) => s.trim());
    if (containers.some((c) => (c.env || []).some((e: Obj) => e?.name === 'AUTH_MODE')) && !preserved.includes('AUTH_MODE')) {
      errors.push(`Deployment/${d.metadata?.name}: sets AUTH_MODE but doesn't list it in ${PRESERVE_ENV} (an update would undo an admin's auth mode)`);
    }
    for (const c of containers) {
      for (const from of c.envFrom || []) {
        if (authConfigMaps.has(from?.configMapRef?.name)) {
          errors.push(
            `Deployment/${d.metadata?.name}: takes AUTH_MODE from ConfigMap/${from.configMapRef.name}, whose keys an update resets; set it as an env var listed in ${PRESERVE_ENV}`,
          );
        }
      }
    }
  }
  return [...new Set(errors)];
}

/**
 * The registry side of a module-owned row. Every pinned image's tag must still resolve to
 * its pinned digest (tags are never moved). The plugin: storefront 1.7 runs it from
 * imageForRow(row, minor), not from the bundle, so for each of the row's minors that must
 * be the row's image as written and resolve to the bundle's plugin digest, and the bundle's
 * plugin must be the row's version. `errors` are mismatches; `unchecked` are lookups that
 * failed (an image that isn't public, a missing tag, no network, no skopeo), which fail --strict.
 *
 * With `upstream` (a tool with spec.upstream, a packaged upstream project), the plugin is
 * the image of the container named plugin in the Deployment named `pluginName` (its
 * repository isn't named after the tool, and its tag is the upstream's), and the row's
 * image must be exactly that pinned reference (tag@sha256): imageForRow keeps a digest
 * reference as it is, so storefront 1.7 runs the bundle's build, and the tag's digest is
 * checked with the other pinned images. Its tag needn't be <semver>-ocp<minor> or the
 * row's version (the row's version is the OCT packaging release).
 */
export function checkModuleImages(
  text: string,
  pluginName: string,
  row: Partial<Pick<ToolVersion, 'version' | 'openshift' | 'image'>>,
  resolve: Resolve,
  opts: { upstream?: boolean } = {},
): { errors: string[]; unchecked: string[] } {
  const errors: string[] = [];
  const unchecked: string[] = [];
  const lookup = (ref: string) => {
    try {
      return resolve(ref);
    } catch (e) {
      unchecked.push(`can't resolve ${ref} without credentials (${firstLine(e)}); every image must be a public tag`);
      return undefined;
    }
  };
  const pinned = [...new Set(deriveProfile(text).images.map((i) => i.ref))].filter((r) => PINNED.test(r));
  for (const ref of pinned) {
    const { repo, tag, digest } = splitImage(ref);
    const now = lookup(`${repo}:${tag}`);
    if (now && now !== digest) errors.push(`${repo}:${tag} now resolves to ${now}, not the pinned ${digest} (a published tag was overwritten)`);
  }
  const plugin = opts.upstream ? pluginContainerImage(text, pluginName) : bundlePluginImage(text, pluginName);
  const { repo, digest } = splitImage(plugin);
  if (!PINNED.test(plugin)) {
    errors.push(`no pinned plugin image: the bundle needs a Deployment ${pluginName} whose plugin container is pinned by digest`);
    return { errors, unchecked };
  }
  if (opts.upstream) {
    if (row.image !== plugin) {
      errors.push(
        `the row's image ${row.image || '(none)'} is not the bundle's plugin image ${plugin}: a packaged upstream project's rows name the plugin's tag at its pinned digest, as the bundle has it`,
      );
    } else if (!openshiftList(row as ToolVersion).length) errors.push('the row lists no OpenShift minor');
    return { errors: [...new Set(errors)], unchecked: [...new Set(unchecked)] };
  }
  if (semverFromImage(plugin) !== row.version) errors.push(`the bundle's plugin image ${plugin} is not version ${row.version}`);
  if (!row.image) {
    errors.push(`the row has no image; set it to the plugin's ${repo}:<version>-ocp<minor> tag`);
  } else if (splitImage(row.image).repo !== repo) {
    errors.push(`the row's image ${row.image} is not the bundle's plugin image ${repo}`);
  } else if (!openshiftList(row as ToolVersion).length) {
    errors.push('the row lists no OpenShift minor');
  } else {
    for (const minor of openshiftList(row as ToolVersion)) {
      const runs = imageForRow(row as ToolVersion, minor);
      if (runs !== row.image) {
        errors.push(`on OpenShift ${minor} storefront 1.7 runs ${runs}, not the row's image ${row.image}: write the image as that tag`);
        continue;
      }
      const now = lookup(runs);
      if (now && now !== digest) errors.push(`the row's image ${runs} resolves to ${now}, but the bundle pins the plugin at ${digest} (storefront 1.7 runs the row's tag)`);
    }
  }
  return { errors: [...new Set(errors)], unchecked: [...new Set(unchecked)] };
}
