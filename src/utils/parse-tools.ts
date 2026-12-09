/** CommunityTool YAML parser. Keep spec.icon (bundled tile key / data URL) in sync with catalog-types. */
import { dump, load, loadAll } from 'js-yaml';
import {
  CATEGORIES,
  COMMUNITY_TOOL_API,
  CommunityTool,
  CommunityToolSpec,
  DEFAULT_CHANNEL,
  PLUGIN_ID,
  PublicCatalog,
  PublicCatalogExtension,
  ToolCategory,
  ToolSource,
  ToolVersion,
  UpstreamProject,
  openshiftList,
  versionMatchesCluster,
} from './catalog-types';
import { parseSecurity, securityToJson } from './security-spec';

function asString(v: unknown): string {
  return v == null ? '' : String(v).trim();
}

function asStringList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => asString(x)).filter(Boolean);
  if (typeof v === 'string' && v.trim()) {
    return v
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function asCategory(v: unknown): ToolCategory {
  const c = asString(v).toLowerCase();
  return (CATEGORIES as string[]).includes(c) ? (c as ToolCategory) : 'management';
}

function asSource(v: unknown, fallback: ToolSource): ToolSource {
  const s = asString(v).toLowerCase();
  if (s === 'external' || s === 'community') return s;
  return fallback;
}

/** Read validated OpenShift versions from validatedOn, versions[].openshift, or compatibility.openshift. */
function readValidatedOn(raw: Record<string, unknown>): string[] {
  const compatibility =
    raw.compatibility && typeof raw.compatibility === 'object'
      ? (raw.compatibility as Record<string, unknown>)
      : {};
  const fromValidated = asStringList(raw.validatedOn);
  if (fromValidated.length) return fromValidated;
  const fromVersions = asVersions(raw.versions).flatMap((v) => openshiftList(v));
  if (fromVersions.length) return fromVersions;
  return asStringList(compatibility.openshift);
}

/** An https URL with a host and no credentials (what a catalog link may be). */
export function isHttpsUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && Boolean(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Longest spec.upstream.author the storefront shows, in code points (as validate-catalog.sh counts). */
export const UPSTREAM_AUTHOR_MAX = 100;

/**
 * Characters a displayed name may not contain: controls (C0, DEL, C1) and invisible format
 * characters (soft hyphen, Arabic and Syriac format marks, the Mongolian vowel separator,
 * zero-width characters, bidi embeddings, overrides and isolates, word joiners, the BOM,
 * interlinear annotation, and tag characters), which can disguise or reorder what a tile
 * shows. validate-catalog.sh refuses the same set.
 */
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]|\udb40[\udc01\udc20-\udc7f]/;

/** Length in code points (a character outside the BMP counts once). */
const codePoints = (s: string) => s.replace(/[\ud800-\udbff][\udc00-\udfff]/g, '_').length;

/**
 * spec.upstream: `{ git, author, issues }`, all required, the URLs https. Anything else
 * is dropped (with a warning): the tile links to `issues`, so a bad value must never
 * reach it. scripts/validate-catalog.sh fails the catalog on the same rules.
 */
export function parseUpstream(v: unknown, warnings?: string[]): UpstreamProject | undefined {
  if (v == null) return undefined;
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const git = asString(o?.git);
  const author = asString(o?.author);
  const issues = asString(o?.issues);
  const authorOk = author.length > 0 && codePoints(author) <= UPSTREAM_AUTHOR_MAX && !HIDDEN_CHARS.test(author);
  if (!o || !isHttpsUrl(git) || !isHttpsUrl(issues) || !authorOk) {
    warnings?.push(
      `spec.upstream needs git and issues as https URLs and a non-empty author (at most ${UPSTREAM_AUTHOR_MAX} characters, no control or invisible formatting characters); ignored.`,
    );
    return undefined;
  }
  return { git, author, issues };
}

function asChannels(v: unknown): Record<string, Record<string, unknown>> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  return v as Record<string, Record<string, unknown>>;
}

function asVersions(v: unknown, warnings?: string[]): ToolVersion[] {
  if (!Array.isArray(v)) return [];
  const out: ToolVersion[] = [];
  for (const item of v) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const openshift = asStringList(o.openshift);
    const version = asString(o.version) || undefined;
    const minOpenShift = asString(o.minOpenShift) || undefined;
    const maxOpenShift = asString(o.maxOpenShift) || undefined;
    if (!openshift.length && !version && !minOpenShift && !maxOpenShift) continue;
    out.push({
      version,
      channel: asString(o.channel) || undefined,
      openshift: openshift.length === 1 ? openshift[0] : openshift,
      minOpenShift,
      maxOpenShift,
      image: asString(o.image) || undefined,
      gitRef: asString(o.gitRef) || undefined,
      // the public API spells it deployUrl
      deployURL: asString(o.deployURL) || asString(o.deployUrl) || undefined,
      deploySHA256: asString(o.deploySHA256) || asString(o.deploySha256) || undefined,
      deployYAML: asString(o.deployYAML) || undefined,
      minStorefront: asString(o.minStorefront) || undefined,
      security: parseSecurity(o.security, warnings),
    });
  }
  return out;
}

export function specFromUnknown(
  raw: Record<string, unknown>,
  fallbackSource: ToolSource,
  warnings?: string[],
): CommunityToolSpec {
  const versions = asVersions(raw.versions, warnings);
  return {
    displayName: asString(raw.displayName) || asString(raw.name) || 'Untitled',
    description: asString(raw.description),
    category: asCategory(raw.category),
    source: asSource(raw.source, fallbackSource),
    git: asString(raw.git) || undefined,
    image: asString(raw.image) || undefined,
    consolePlugin: asString(raw.consolePlugin) || asString(raw.plugin) || '',
    href: asString(raw.href) || undefined,
    /** Bundled key (tiles/oct-<name>.svg) or data URL — not a lab/GitHub-raw URL. */
    icon: asString(raw.icon) || undefined,
    validatedOn: readValidatedOn(raw),
    minOpenShift: asString(raw.minOpenShift) || undefined,
    maxOpenShift: asString(raw.maxOpenShift) || undefined,
    deployURL: asString(raw.deployURL) || undefined,
    deployYAML: asString(raw.deployYAML) || undefined,
    storageClassName: asString(raw.storageClassName) || undefined,
    defaultChannel: asString(raw.defaultChannel) || undefined,
    pinVersion: asString(raw.pinVersion) || asString(raw.version) || undefined,
    channels: asChannels(raw.channels),
    versions: versions.length ? versions : undefined,
    security: parseSecurity(raw.security, warnings),
    upstream: parseUpstream(raw.upstream, warnings),
  };
}

export function toolFromDoc(
  doc: unknown,
  fallbackSource: ToolSource,
  warnings?: string[],
): CommunityTool | null {
  if (!doc || typeof doc !== 'object') return null;
  const obj = doc as Record<string, unknown>;
  const metadata =
    obj.metadata && typeof obj.metadata === 'object'
      ? (obj.metadata as Record<string, unknown>)
      : {};
  const specRaw =
    obj.spec && typeof obj.spec === 'object' ? (obj.spec as Record<string, unknown>) : obj;
  const name = asString(metadata.name) || asString(specRaw.consolePlugin) || asString(specRaw.id);
  if (!name) return null;
  const spec = specFromUnknown(specRaw, fallbackSource, warnings);
  if (!spec.consolePlugin) spec.consolePlugin = name;
  if (fallbackSource === 'external') spec.source = 'external';
  return {
    apiVersion: asString(obj.apiVersion) || COMMUNITY_TOOL_API,
    kind: asString(obj.kind) || 'CommunityTool',
    metadata: { name },
    spec,
  };
}

export function parseToolList(yamlText: string, fallbackSource: ToolSource): CommunityTool[] {
  if (!yamlText?.trim()) return [];
  const docs = loadAll(yamlText);
  const tools: CommunityTool[] = [];
  for (const doc of docs) {
    if (!doc) continue;
    if (typeof doc === 'object' && doc && Array.isArray((doc as { items?: unknown[] }).items)) {
      for (const item of (doc as { items: unknown[] }).items) {
        const tool = toolFromDoc(item, fallbackSource);
        if (tool) tools.push(tool);
      }
      continue;
    }
    const tool = toolFromDoc(doc, fallbackSource);
    if (tool) tools.push(tool);
  }
  return tools;
}

/**
 * Parse a pasted external CommunityTool. `warnings` never block the install; they are
 * shown next to the tool (for example a missing or malformed spec.security).
 */
export function parseSingleTool(yamlText: string): {
  tool?: CommunityTool;
  error?: string;
  warnings?: string[];
} {
  try {
    const doc = load(yamlText);
    const warnings: string[] = [];
    const tool = toolFromDoc(doc, 'external', warnings);
    if (!tool) return { error: 'YAML must be a CommunityTool document with metadata.name.' };
    tool.spec.source = 'external';
    if (!tool.spec.consolePlugin) {
      return { error: 'spec.consolePlugin is required.' };
    }
    if (!tool.spec.validatedOn?.length && !tool.spec.versions?.length) {
      return {
        error:
          'spec.versions or spec.validatedOn is required (for example versions: [{ version: "1.0.0", channel: "stable", openshift: ["4.22"], image: "quay.io/example/oct-tool:1.0.0-ocp4.22" }]).',
      };
    }
    const hasInstall =
      tool.spec.deployYAML ||
      tool.spec.deployURL ||
      tool.spec.image ||
      tool.spec.versions?.some((v) => v.image || v.deployYAML || v.deployURL);
    if (!hasInstall) {
      return {
        error:
          'Provide spec.versions[].image (or spec.deployYAML, spec.deployURL, or spec.image) so the storefront can Add the plugin.',
      };
    }
    if (!tool.spec.security) {
      warnings.push(
        'No spec.security declaration. The install review still shows what the manifests do; see docs/security-model.md to declare intent.',
      );
    }
    return { tool, warnings };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

export function parsePublicCatalog(input: unknown): PublicCatalog | null {
  if (!input || typeof input !== 'object') return null;
  const obj = input as PublicCatalog;
  if (Array.isArray(obj.extensions)) return obj;
  if (Array.isArray(input)) return { extensions: input as PublicCatalog['extensions'] };
  return obj.kind || obj.apiVersion ? obj : null;
}

export function mergePublicIntoTool(
  tool: CommunityTool,
  ext: PublicCatalogExtension,
): CommunityTool {
  const spec = { ...tool.spec };
  if (ext.displayName) spec.displayName = ext.displayName;
  if (ext.description) spec.description = ext.description;
  if (ext.category) spec.category = ext.category;
  if (ext.git) spec.git = ext.git;
  if (ext.image) spec.image = ext.image;
  if (ext.consolePlugin) spec.consolePlugin = ext.consolePlugin;
  if (ext.href) spec.href = ext.href;
  if (ext.icon) spec.icon = ext.icon;
  if (ext.validatedOn?.length) spec.validatedOn = ext.validatedOn;
  if (ext.minOpenShift) spec.minOpenShift = ext.minOpenShift;
  if (ext.maxOpenShift) spec.maxOpenShift = ext.maxOpenShift;
  if (ext.defaultChannel) spec.defaultChannel = ext.defaultChannel;
  if (ext.pinVersion) spec.pinVersion = ext.pinVersion;
  if (ext.storageClassName) spec.storageClassName = ext.storageClassName;
  // A public declaration replaces the bundled one; without one, the bundled stays.
  const publicSecurity = parseSecurity(ext.security);
  if (publicSecurity) spec.security = publicSecurity;
  // Likewise spec.upstream (an API that doesn't carry it keeps the bundled one).
  const publicUpstream = parseUpstream(ext.upstream);
  if (publicUpstream) spec.upstream = publicUpstream;
  if (ext.versions?.length) {
    // Public rows replace the bundled rows of the same version and OpenShift minor; keep
    // a bundled manifest, minStorefront and security when the public row for the same
    // version has none.
    const bundled = tool.spec.versions || [];
    const publicRows = asVersions(ext.versions).map((v) => {
      const same = bundled.filter((b) => b.version === v.version);
      const pick = <K extends 'minStorefront' | 'security'>(k: K): ToolVersion[K] => v[k] || same.find((b) => b[k])?.[k];
      const merged: ToolVersion = { ...v };
      const bundledManifest = same.find((b) => b.deployURL && b.deploySHA256) || same.find((b) => b.deployURL);
      const { deployURL, deploySHA256 } = manifestPair(v, bundledManifest, tool.metadata.name === PLUGIN_ID);
      delete merged.deployURL;
      delete merged.deploySHA256;
      const minStorefront = pick('minStorefront');
      const security = pick('security');
      if (deployURL) merged.deployURL = deployURL;
      if (deploySHA256) merged.deploySHA256 = deploySHA256;
      if (minStorefront) merged.minStorefront = minStorefront;
      if (security) merged.security = security;
      return merged;
    })
      // The storefront updates itself only from a manifest at the row's own tag (as
      // validate-catalog requires): rows installing from a branch (older seeds use main) go.
      .filter((v) => tool.metadata.name !== PLUGIN_ID || pinnedToGitRef(v));
    // Bundled rows the public list lacks stay: the public catalog can lag the bundle, and
    // a tool with companions installs only at its bundle's version. A public row covers
    // the minors it lists, or those in its minOpenShift/maxOpenShift range.
    const minors = (v: ToolVersion) => (openshiftList(v).length ? openshiftList(v) : ['']);
    const covers = (v: ToolVersion, version: string | undefined, minor: string) =>
      (v.version || '') === (version || '') && (minor ? versionMatchesCluster(v, minor) : openshiftList(v).length === 0);
    const kept = bundled.flatMap((b) => {
      const missing = minors(b).filter((m) => !publicRows.some((v) => covers(v, b.version, m)));
      if (!missing.length) return [];
      return [missing.length === minors(b).length ? b : { ...b, openshift: missing }];
    });
    spec.versions = [...publicRows, ...kept];
  }
  spec.source = 'community';
  return { ...tool, spec };
}

/**
 * A public row's manifest: deployURL and deploySHA256 as one pair, since the sha pins the
 * file at that URL; never a URL from one source with the sha from the other. A bundled row
 * pinned by a sha is authoritative: published module rows never change, so a public pair
 * that differs (another URL, or the same URL with another sha or none) is never legitimate,
 * and taking it could only unpin or break the version. Otherwise the public row's pair when
 * it has a URL, else the bundled row's (for the same version). The storefront's own bundled
 * rows install upgrade.yaml at their release tag; a public row (older seeds point at main)
 * doesn't replace that.
 */
function manifestPair(v: ToolVersion, bundled: ToolVersion | undefined, self: boolean): Pick<ToolVersion, 'deployURL' | 'deploySHA256'> {
  const pair = (r: ToolVersion) => ({ deployURL: r.deployURL, deploySHA256: r.deploySHA256 });
  if (bundled && (bundled.deploySHA256 || self || !v.deployURL)) return pair(bundled);
  // A public row without a URL and no bundled one: as published (a stray sha then makes the
  // install refuse the row, as for a public-only tool).
  return pair(v);
}

/** Whether a row's deployURL is a raw GitHub file at the row's own gitRef. */
function pinnedToGitRef(v: ToolVersion): boolean {
  const m = /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/([^/]+)\//.exec(v.deployURL || '');
  return Boolean(m && v.gitRef && m[1] === v.gitRef);
}

export function toolFromPublic(ext: PublicCatalogExtension): CommunityTool | null {
  const id = asString(ext.id) || asString(ext.consolePlugin);
  if (!id) return null;
  return {
    apiVersion: COMMUNITY_TOOL_API,
    kind: 'CommunityTool',
    metadata: { name: id },
    spec: {
      displayName: ext.displayName || id,
      description: ext.description || '',
      category: ext.category || 'management',
      source: 'community',
      git: ext.git,
      image: ext.image,
      consolePlugin: ext.consolePlugin || id,
      href: ext.href,
      icon: ext.icon,
      validatedOn: ext.validatedOn || [],
      minOpenShift: ext.minOpenShift,
      maxOpenShift: ext.maxOpenShift,
      defaultChannel: ext.defaultChannel,
      pinVersion: ext.pinVersion,
      storageClassName: ext.storageClassName,
      versions: asVersions(ext.versions),
      security: parseSecurity(ext.security),
      upstream: parseUpstream(ext.upstream),
    },
  };
}

/** A cache value as a plain string (public values are untrusted and may be any JSON). */
function str(v: unknown): string {
  return v == null ? '' : String(v);
}

/**
 * Serialize tools for the cache ConfigMaps. Built as objects and written with
 * js-yaml dump, so every value is escaped: a public catalog value containing a
 * newline, `: `, `#`, quotes or `[` can neither add keys nor break parsing.
 */
export function toCommunityYaml(tools: CommunityTool[]): string {
  return tools
    .map((t) => {
      const s = t.spec;
      const spec: Record<string, unknown> = {
        displayName: str(s.displayName),
        description: str(s.description),
        category: str(s.category),
        source: str(s.source),
        consolePlugin: str(s.consolePlugin),
      };
      if (s.git) spec.git = str(s.git);
      if (s.image) spec.image = str(s.image);
      if (s.href) spec.href = str(s.href);
      if (s.icon) spec.icon = str(s.icon);
      spec.validatedOn = (s.validatedOn || []).map(str);
      if (s.minOpenShift) spec.minOpenShift = str(s.minOpenShift);
      if (s.maxOpenShift) spec.maxOpenShift = str(s.maxOpenShift);
      if (s.deployURL) spec.deployURL = str(s.deployURL);
      if (s.deployYAML) spec.deployYAML = str(s.deployYAML);
      if (s.storageClassName) spec.storageClassName = str(s.storageClassName);
      if (s.defaultChannel) spec.defaultChannel = str(s.defaultChannel);
      if (s.pinVersion) spec.pinVersion = str(s.pinVersion);
      if (s.channels && Object.keys(s.channels).length) {
        spec.channels = Object.fromEntries(Object.keys(s.channels).map((name) => [name, {}]));
      }
      if (s.security) spec.security = securityToJson(s.security);
      if (s.upstream) spec.upstream = { git: str(s.upstream.git), author: str(s.upstream.author), issues: str(s.upstream.issues) };
      if (s.versions?.length) {
        spec.versions = s.versions.map((ver) => {
          const row: Record<string, unknown> = {};
          if (ver.version) row.version = str(ver.version);
          row.channel = str(ver.channel || s.defaultChannel || DEFAULT_CHANNEL);
          const ocp = openshiftList(ver).map(str);
          if (ocp.length === 1) row.openshift = ocp[0];
          else if (ocp.length > 1) row.openshift = ocp;
          if (ver.minOpenShift) row.minOpenShift = str(ver.minOpenShift);
          if (ver.maxOpenShift) row.maxOpenShift = str(ver.maxOpenShift);
          if (ver.image) row.image = str(ver.image);
          if (ver.gitRef) row.gitRef = str(ver.gitRef);
          if (ver.deployURL) row.deployURL = str(ver.deployURL);
          if (ver.deploySHA256) row.deploySHA256 = str(ver.deploySHA256);
          if (ver.deployYAML) row.deployYAML = str(ver.deployYAML);
          if (ver.minStorefront) row.minStorefront = str(ver.minStorefront);
          if (ver.security) row.security = securityToJson(ver.security);
          return row;
        });
      }
      const doc = { apiVersion: COMMUNITY_TOOL_API, kind: 'CommunityTool', metadata: { name: str(t.metadata.name) }, spec };
      return dump(doc, { lineWidth: -1, noRefs: true });
    })
    .join('---\n');
}
