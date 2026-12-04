/**
 * `spec.security`: what an extension declares it needs, and why.
 *
 * The declaration is the "Declare" step of the OCT security model
 * (docs/security-model.md). It drives CI checks and the text shown in the install
 * review, but it is never trusted for enforcement: the storefront and CI derive the
 * real profile from the manifests (security-profile.ts).
 *
 * Compatibility rules:
 * - The block is optional; a missing block means "Not declared", never an error.
 * - Older storefronts ignore it (their parsers keep only known fields).
 * - Unknown keys are preserved in `extra` so a newer schema survives this
 *   storefront rewriting its cache ConfigMaps.
 *
 * Pure module: no console SDK imports.
 */
import { levelRank, parseBundle, reservedClusterRole, SECURITY_LEVELS, SecurityLevel, SecurityProfile } from './security-profile';

export const SECURITY_SCHEMA = 1;

export type BackendAuth = 'none' | 'ssar' | 'tokenreview';
export type AuthMode = 'off' | 'audit' | 'enforce';
export type IngressKind = 'console-only' | 'route' | 'node';

export type DeclaredRule = {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
  why?: string;
};

export type SecuritySpec = {
  schema: number;
  level?: SecurityLevel;
  summary?: string;
  /** Where to report vulnerabilities, e.g. a GitHub security advisory URL. */
  contact?: string;
  backend?: {
    /** Service names behind the ConsolePlugin proxy. */
    services: string[];
    auth?: BackendAuth;
    /** AUTH_MODE the backend ships with. */
    authModeDefault?: AuthMode;
    /** Paths served without authentication (e.g. an image cache for Ironic). */
    publicPaths: string[];
  };
  network?: {
    ingress?: IngressKind;
    routes: Array<{ name: string; paths: string[]; why?: string }>;
    networkPolicy?: boolean;
    egress: Array<{ host: string; why?: string }>;
  };
  rbac?: { rules: DeclaredRule[] };
  privileged?: {
    scc: string[];
    hostAccess: string[];
    /** Objects the plugin creates at runtime (not in the bundle), e.g. an SCC. */
    runtimeCreates: Array<{ kind: string; name: string; cleanup?: string; why?: string }>;
  };
  secrets?: { access?: 'none' | 'namespaced' | 'cluster'; why?: string };
  supplyChain?: { digestPinned?: boolean; signed?: 'none' | 'cosign' };
  /** Unknown keys from a newer schema, kept so they round-trip. */
  extra?: Record<string, unknown>;
};

const KNOWN_KEYS = new Set(['schema', 'level', 'summary', 'contact', 'backend', 'network', 'rbac', 'privileged', 'secrets', 'supplyChain']);
const EXTRA_MAX_BYTES = 16 * 1024;

type Raw = Record<string, unknown>;

function isObj(v: unknown): v is Raw {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  const s = v == null ? '' : String(v).trim();
  return s || undefined;
}
function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => (x == null ? '' : String(x).trim())).filter(Boolean) : [];
}
/** Like strList, but keeps "" (the core API group in RBAC rules). */
function groupList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x) => x != null).map((x) => String(x).trim()) : [];
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  const s = str(v);
  return s && (allowed as readonly string[]).includes(s) ? (s as T) : undefined;
}

/**
 * Parse a `security` block. Returns undefined when absent or not an object.
 * Never throws: invalid parts are dropped and reported in `warnings`.
 */
export function parseSecurity(v: unknown, warnings: string[] = []): SecuritySpec | undefined {
  if (v == null) return undefined;
  if (!isObj(v)) {
    warnings.push('spec.security must be a mapping; ignored.');
    return undefined;
  }
  const schemaNum = Number(v.schema ?? SECURITY_SCHEMA);
  const spec: SecuritySpec = { schema: Number.isFinite(schemaNum) && schemaNum > 0 ? schemaNum : SECURITY_SCHEMA };
  if (spec.schema > SECURITY_SCHEMA) warnings.push(`spec.security schema ${spec.schema} is newer than this storefront understands (${SECURITY_SCHEMA}).`);

  const level = oneOf(v.level, SECURITY_LEVELS);
  if (v.level != null && !level) warnings.push(`spec.security.level "${String(v.level)}" is not one of ${SECURITY_LEVELS.join(', ')}.`);
  if (level) spec.level = level;
  if (str(v.summary)) spec.summary = str(v.summary);
  if (str(v.contact)) spec.contact = str(v.contact);

  if (isObj(v.backend)) {
    const b = v.backend;
    spec.backend = {
      services: strList(b.services),
      publicPaths: strList(b.publicPaths),
    };
    const auth = oneOf(b.auth, ['none', 'ssar', 'tokenreview'] as const);
    if (auth) spec.backend.auth = auth;
    const mode = oneOf(b.authModeDefault, ['off', 'audit', 'enforce'] as const);
    if (mode) spec.backend.authModeDefault = mode;
  }
  if (isObj(v.network)) {
    const n = v.network;
    spec.network = {
      routes: (Array.isArray(n.routes) ? n.routes : []).filter(isObj).map((r) => ({ name: str(r.name) || '', paths: strList(r.paths), ...(str(r.why) ? { why: str(r.why) } : {}) })).filter((r) => r.name),
      egress: (Array.isArray(n.egress) ? n.egress : []).filter(isObj).map((e) => ({ host: str(e.host) || '', ...(str(e.why) ? { why: str(e.why) } : {}) })).filter((e) => e.host),
    };
    const ingress = oneOf(n.ingress, ['console-only', 'route', 'node'] as const);
    if (ingress) spec.network.ingress = ingress;
    if (typeof n.networkPolicy === 'boolean') spec.network.networkPolicy = n.networkPolicy;
  }
  if (isObj(v.rbac)) {
    spec.rbac = {
      rules: (Array.isArray(v.rbac.rules) ? v.rbac.rules : []).filter(isObj).map((r) => {
        const rule: DeclaredRule = { apiGroups: groupList(r.apiGroups), resources: strList(r.resources), verbs: strList(r.verbs) };
        if (strList(r.resourceNames).length) rule.resourceNames = strList(r.resourceNames);
        if (str(r.why)) rule.why = str(r.why);
        return rule;
      }),
    };
  }
  if (isObj(v.privileged)) {
    const p = v.privileged;
    spec.privileged = {
      scc: strList(p.scc),
      hostAccess: strList(p.hostAccess),
      runtimeCreates: (Array.isArray(p.runtimeCreates) ? p.runtimeCreates : [])
        .filter(isObj)
        .map((o) => ({ kind: str(o.kind) || '', name: str(o.name) || '', ...(str(o.cleanup) ? { cleanup: str(o.cleanup) } : {}), ...(str(o.why) ? { why: str(o.why) } : {}) }))
        .filter((o) => o.kind && o.name),
    };
  }
  if (isObj(v.secrets)) {
    spec.secrets = {};
    const access = oneOf(v.secrets.access, ['none', 'namespaced', 'cluster'] as const);
    if (access) spec.secrets.access = access;
    if (str(v.secrets.why)) spec.secrets.why = str(v.secrets.why);
  }
  if (isObj(v.supplyChain)) {
    spec.supplyChain = {};
    if (typeof v.supplyChain.digestPinned === 'boolean') spec.supplyChain.digestPinned = v.supplyChain.digestPinned;
    const signed = oneOf(v.supplyChain.signed, ['none', 'cosign'] as const);
    if (signed) spec.supplyChain.signed = signed;
  }

  const extra: Raw = {};
  for (const [k, val] of Object.entries(v)) if (!KNOWN_KEYS.has(k)) extra[k] = val;
  if (Object.keys(extra).length) {
    try {
      const json = JSON.stringify(extra);
      if (json.length <= EXTRA_MAX_BYTES) spec.extra = JSON.parse(json) as Raw;
      else warnings.push('spec.security has unknown keys larger than 16 KB; they were dropped.');
    } catch {
      warnings.push('spec.security has unknown keys that are not plain data; they were dropped.');
    }
  }
  return spec;
}

/** Plain JSON form for serialization; unknown keys are merged back in. */
export function securityToJson(spec: SecuritySpec): Raw {
  const { extra, ...known } = spec;
  return { ...(extra || {}), ...JSON.parse(JSON.stringify(known)) };
}

/**
 * Where a derived profile exceeds a declaration's level or Routes: what security-check
 * reports as a declaration mismatch, and module CI (scripts/check-module.ts) fails on.
 */
export function declarationMismatches(profile: SecurityProfile, declared: SecuritySpec): string[] {
  const out: string[] = [];
  if (declared.level && levelRank(profile.level) > levelRank(declared.level)) {
    out.push(`declares level ${declared.level}, but the bundle needs ${profile.level}`);
  }
  const listed = new Set((declared.network?.routes || []).map((r) => r.name));
  profile.routes
    .filter((r) => !listed.has(r.name))
    .forEach((r) => out.push(`Route ${r.name} is not listed in spec.security.network.routes (say why it is needed)`));
  return out;
}

// `res` or `res/sub`, as RBAC matches it: the resource itself, `*`, and for a subresource `res/*` or `*/sub`.
function declaresResource(declared: string[], res: string): boolean {
  const [base, sub] = res.split('/');
  return declared.some((d) => d === '*' || d === res || (sub !== undefined && (d === `${base}/*` || d === `*/${sub}`)));
}

const ruleWhere = (r: SecurityProfile['clusterRules'][number]) =>
  `${r.roleKind || (r.scope === 'cluster' ? 'ClusterRole' : 'Role')}/${r.role} (${r.scope === 'cluster' ? 'cluster-wide' : `in namespace ${r.scope}`})`;

/**
 * RBAC the bundle grants that `spec.security.rbac.rules` doesn't declare (the guide asks
 * for every rule): one line per derived rule, naming what is missing. A declared rule
 * covers a group, resource, verb and name when it lists each (or `*`; no
 * resourceNames covers every name; no apiGroups means the core group). Subresources
 * match as in RBAC: `pods` doesn't cover `pods/exec`; `pods/exec`, `pods/*`, `*` or
 * a wildcard resource with the same subresource do. The declaration has no scope, so a
 * rule moving from a namespace to cluster-wide shows up as a level or a finding instead. Non-resource URLs can't be
 * declared: see nonResourceRules.
 */
export function undeclaredRules(profile: SecurityProfile, declared: SecuritySpec): string[] {
  const rules = declared.rbac?.rules || [];
  const listed = (list: string[], v: string) => list.includes(v) || list.includes('*');
  const covered = (g: string, res: string, verb: string, name?: string) =>
    rules.some(
      (d) =>
        listed(d.apiGroups.length ? d.apiGroups : [''], g) &&
        declaresResource(d.resources, res) &&
        listed(d.verbs, verb) &&
        (!d.resourceNames?.length || (name !== undefined && d.resourceNames.includes(name))),
    );
  const out: string[] = [];
  for (const r of [...profile.clusterRules, ...profile.namespacedRules]) {
    const missing: string[] = [];
    const names: Array<string | undefined> = r.resourceNames?.length ? r.resourceNames : [undefined];
    for (const g of r.apiGroups.length ? r.apiGroups : ['']) {
      for (const res of r.resources) {
        for (const verb of r.verbs) {
          for (const name of names) if (!covered(g, res, verb, name)) missing.push(`${g || 'core'}/${res} ${verb}${name ? ` ${name}` : ''}`);
        }
      }
    }
    if (missing.length) out.push(`${ruleWhere(r)}: ${Array.from(new Set(missing)).join(', ')}`);
  }
  return Array.from(new Set(out));
}

/** Rules on non-resource URLs (`/metrics`, `/healthz`), which `spec.security` has no way to declare. */
export function nonResourceRules(profile: SecurityProfile): string[] {
  const out = [...profile.clusterRules, ...profile.namespacedRules]
    .filter((r) => r.nonResourceURLs?.length)
    .map((r) => `${ruleWhere(r)}: ${r.verbs.join(', ')} on ${(r.nonResourceURLs || []).join(', ')}`);
  return Array.from(new Set(out));
}

/**
 * SCCs and host access the bundle uses that `spec.security.privileged` doesn't list. An
 * SCC matches by name. Host access matches an entry as the review shows it, with or
 * without its workload: `hostNetwork`, `hostPath /var/lib/x`, `capability NET_ADMIN`,
 * `privileged container <name>`, or `hostNetwork (Deployment/x)`.
 */
export function undeclaredPrivileged(profile: SecurityProfile, declared: SecuritySpec): string[] {
  const scc = new Set(declared.privileged?.scc || []);
  const host = new Set(declared.privileged?.hostAccess || []);
  return [
    ...profile.scc.filter((s) => !scc.has(s)).map((s) => `uses SCC ${s}, which spec.security.privileged.scc doesn't list`),
    ...Array.from(new Set(profile.hostAccess))
      .filter((h) => !host.has(h) && !host.has(h.replace(/ \([^()]*\)$/, '')))
      .map((h) => `host access ${h}, which spec.security.privileged.hostAccess doesn't list`),
  ];
}

/**
 * Bindings to a role the bundle doesn't define (a built-in such as admin, edit, view or
 * cluster-admin, or any role from elsewhere): they grant rules spec.security.rbac.rules
 * can't list, so a declaration never covers them. SCC roles (system:openshift:scc:*) are
 * left to undeclaredPrivileged.
 */
export function bindingsWithoutRules(yaml: string): string[] {
  const docs = parseBundle(yaml);
  const defined = new Set(
    docs
      .filter((d) => (d.kind === 'ClusterRole' && !reservedClusterRole(String(d.metadata?.name || ''))) || d.kind === 'Role')
      .map((d) => `${d.kind}/${d.kind === 'Role' ? `${d.metadata?.namespace || ''}/` : ''}${d.metadata?.name}`),
  );
  const out: string[] = [];
  for (const d of docs) {
    if (d.kind !== 'ClusterRoleBinding' && d.kind !== 'RoleBinding') continue;
    const kind = String(d.roleRef?.kind || '');
    const name = String(d.roleRef?.name || '');
    const ns = d.kind === 'RoleBinding' ? String(d.metadata?.namespace || '') : '';
    if (name.startsWith('system:openshift:scc:') || defined.has(`${kind}/${kind === 'Role' ? `${ns}/` : ''}${name}`)) continue;
    out.push(`${d.kind}/${d.metadata?.name} binds ${kind} ${name}${ns ? ` in namespace ${ns}` : ' cluster-wide'}, whose rules aren't in the bundle`);
  }
  return out;
}
