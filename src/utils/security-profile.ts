/**
 * Security profile of a deploy bundle: what the manifests that will actually be
 * applied can do (RBAC, SCC/host access, images, network exposure, secrets).
 *
 * This is the "Derive" step of the OCT security model (docs/security-model.md):
 * the storefront and CI both compute the profile from real manifests, so a
 * missing or wrong `spec.security` declaration can never hide what a bundle does.
 *
 * Pure module: no console SDK imports, so CI (scripts/security-check.ts) and unit
 * tests can use it outside the browser.
 */
import { loadAll } from 'js-yaml';
import { checkAdmission, checkConversionWebhooks } from './admission';
import { reservedCrdGroup } from './crd-rules';
import { isProtectedNamespace } from './namespaces';

export type SecurityLevel = 'plugin' | 'namespaced' | 'cluster-read' | 'cluster-write' | 'privileged';

/** Lowest to highest. */
export const SECURITY_LEVELS: SecurityLevel[] = ['plugin', 'namespaced', 'cluster-read', 'cluster-write', 'privileged'];

export function levelRank(level: SecurityLevel): number {
  return SECURITY_LEVELS.indexOf(level);
}

export function maxLevel(a: SecurityLevel, b: SecurityLevel): SecurityLevel {
  return levelRank(a) >= levelRank(b) ? a : b;
}

export type FindingSeverity = 'info' | 'warn' | 'high';

export interface ProfileFinding {
  /** Stable identifier used by the CI baseline, e.g. `rbac-cluster-secrets-read`. */
  id: string;
  severity: FindingSeverity;
  /** Object the finding is about, e.g. `ClusterRole/oct-foo`. */
  object: string;
  message: string;
  /** Raises the derived level to at least this. Omitted for hardening-only findings. */
  level?: SecurityLevel;
}

export interface RbacRule {
  apiGroups: string[];
  resources: string[];
  verbs: string[];
  resourceNames?: string[];
  nonResourceURLs?: string[];
}

export interface ScopedRule extends RbacRule {
  /** Role or ClusterRole that defines the rule. */
  role: string;
  /** Kind of `role`, when known. */
  roleKind?: 'ClusterRole' | 'Role';
  /** `cluster` when granted cluster-wide (ClusterRoleBinding), else the namespace. */
  scope: string;
}

export interface ImageRef {
  ref: string;
  registry: string;
  digest: boolean;
  workload: string;
}

export interface RouteInfo {
  name: string;
  namespace?: string;
  service?: string;
  path?: string;
  tls: boolean;
}

export interface ProxyInfo {
  plugin: string;
  alias: string;
  service?: string;
  authorization: string;
}

/** An admission object (webhook configuration, policy or binding) and what it checks (admission.ts). */
export interface AdmissionInfo {
  object: string;
  kind: string;
  /** `<resource>.<group>` of the bundle's own CRDs it checks. */
  checks: string[];
  /** A webhook's Service, or a binding's policy. */
  via?: string;
  /** Whether it keeps to the bundle's own CRDs (the storefront refuses the bundle otherwise). */
  ok: boolean;
  /** Why it doesn't (empty when ok). */
  problems: string[];
}

export interface SecurityProfile {
  level: SecurityLevel;
  kinds: Record<string, number>;
  /** Rules that apply cluster-wide. */
  clusterRules: ScopedRule[];
  /** Rules that apply within one namespace. */
  namespacedRules: ScopedRule[];
  scc: string[];
  hostAccess: string[];
  images: ImageRef[];
  routes: RouteInfo[];
  exposedServices: string[];
  secretsInBundle: Array<{ name: string; hasData: boolean }>;
  networkPolicies: string[];
  proxies: ProxyInfo[];
  admission: AdmissionInfo[];
  findings: ProfileFinding[];
}

// Manifests are untyped YAML; narrow at the point of use.
type Obj = Record<string, any>;

const READ_VERBS = new Set(['get', 'list', 'watch']);
const WORKLOAD_RESOURCES = new Set([
  'pods',
  'deployments',
  'statefulsets',
  'daemonsets',
  'replicasets',
  'replicationcontrollers',
  'jobs',
  'cronjobs',
  'deploymentconfigs',
]);
const ESCALATION_VERBS = new Set(['escalate', 'bind', 'impersonate']);
/** Built-in ClusterRoles a bundle may bind without defining them. */
const BUILTIN_ROLE_LEVEL: Record<string, SecurityLevel> = {
  'cluster-admin': 'privileged',
  admin: 'privileged',
  edit: 'privileged',
  view: 'cluster-read',
  'system:auth-delegator': 'cluster-read',
};
const SCC_ROLE_PREFIX = 'system:openshift:scc:';
/** Groups that contain everyone (or every ServiceAccount): a binding to them grants it to all of them. */
const BROAD_GROUPS = new Set(['system:authenticated', 'system:unauthenticated', 'system:serviceaccounts']);
/** kube-system Role that only reads the extension-apiserver-authentication ConfigMap (delegated auth). */
const AUTH_READER_ROLE = 'extension-apiserver-authentication-reader';

/**
 * ClusterRole names the platform owns: the built-in roles, every system:* role (SCC roles
 * included). A bundle can't redefine one: the cluster keeps or restores the real rules
 * (aggregation, reconciliation), so a binding to it gets the real role.
 */
export function reservedClusterRole(name: string): boolean {
  return name in BUILTIN_ROLE_LEVEL || name.startsWith('system:');
}
const WRITE_VERBS = ['create', 'update', 'patch', 'delete', 'deletecollection'];
const AGGREGATE_LABEL_PREFIX = 'rbac.authorization.k8s.io/aggregate-to-';

export { isProtectedNamespace };

/** `pods/exec` matches `pods/exec`, `pods/*`, `* /exec` (without the space) and `*`. */
function resMatch(resources: string[], target: string): boolean {
  const [base, sub] = target.split('/');
  return resources.some((r) => r === '*' || r === target || (!!sub && (r === `${base}/*` || r === `*/${sub}`)));
}
function verbMatch(verbs: string[], wanted: string[]): boolean {
  return verbs.some((v) => v === '*' || wanted.includes(v));
}
function groupMatch(apiGroups: string[], wanted: string[]): boolean {
  const groups = apiGroups.length ? apiGroups : [''];
  return groups.some((g) => g === '*' || wanted.includes(g));
}

function asArray<T = string>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function objName(doc: Obj): string {
  return `${doc.kind || 'Unknown'}/${doc.metadata?.name || '(unnamed)'}`;
}

/** Parse multi-document YAML into objects that have a `kind`. Invalid YAML yields []. */
export function parseBundle(yaml: string): Obj[] {
  try {
    return (loadAll(yaml || '') as unknown[]).filter((d): d is Obj => !!d && typeof d === 'object' && !!(d as Obj).kind);
  } catch {
    return [];
  }
}

function normalizeRule(r: Obj): RbacRule {
  const rule: RbacRule = {
    apiGroups: asArray(r.apiGroups),
    resources: asArray(r.resources),
    verbs: asArray(r.verbs),
  };
  if (Array.isArray(r.resourceNames) && r.resourceNames.length) rule.resourceNames = r.resourceNames;
  if (Array.isArray(r.nonResourceURLs) && r.nonResourceURLs.length) rule.nonResourceURLs = r.nonResourceURLs;
  return rule;
}

function isReadOnly(rule: RbacRule): boolean {
  return rule.verbs.length > 0 && rule.verbs.every((v) => READ_VERBS.has(v));
}

/** Findings for a single rule at a scope. `cluster` scope is what makes most of these dangerous. */
function ruleFindings(rule: ScopedRule, asCluster = false): ProfileFinding[] {
  const out: ProfileFinding[] = [];
  const obj = `${rule.scope === 'cluster' ? 'ClusterRole' : 'Role'}/${rule.role}`;
  const cluster = rule.scope === 'cluster' || asCluster;
  const has = (list: string[], v: string) => list.includes(v) || list.includes('*');
  const wildcard = rule.verbs.includes('*') || rule.resources.includes('*') || rule.apiGroups.includes('*');

  if (wildcard) {
    out.push({ id: 'rbac-wildcard', severity: 'high', object: obj, level: 'privileged', message: 'RBAC rule uses a wildcard (*).' });
  }
  for (const v of rule.verbs) {
    if (ESCALATION_VERBS.has(v)) {
      out.push({ id: `rbac-${v}`, severity: 'high', object: obj, level: 'privileged', message: `RBAC rule grants "${v}".` });
    }
  }
  if (rule.apiGroups.some((g) => g === 'security.openshift.io' || g === '*') && has(rule.resources, 'securitycontextconstraints') && has(rule.verbs, 'use')) {
    const names = rule.resourceNames?.length ? rule.resourceNames.join(', ') : 'any SCC';
    out.push({ id: 'scc-use', severity: 'high', object: obj, level: 'privileged', message: `Can use SecurityContextConstraints: ${names}.` });
  }
  if (groupMatch(rule.apiGroups, ['security.openshift.io']) && resMatch(rule.resources, 'securitycontextconstraints') && verbMatch(rule.verbs, WRITE_VERBS)) {
    out.push({ id: 'rbac-scc-write', severity: 'high', object: obj, level: 'privileged', message: 'Can create, change or delete SecurityContextConstraints.' });
  }
  if (!cluster) return out;

  // Cluster-wide, naming the Secrets limits the read; in a platform namespace even one named
  // Secret (a keyring, a CA key) is privileged.
  if (has(rule.resources, 'secrets') && rule.verbs.some((v) => READ_VERBS.has(v) || v === '*') && (!rule.resourceNames?.length || rule.scope !== 'cluster')) {
    const names = rule.resourceNames?.length ? ` ${rule.resourceNames.join(', ')}` : '';
    out.push({ id: 'rbac-cluster-secrets-read', severity: 'high', object: obj, level: 'privileged', message: `Can read Secrets${names} in every namespace.` });
  }
  if (['pods/exec', 'pods/attach', 'pods/portforward'].some((t) => resMatch(rule.resources, t)) && verbMatch(rule.verbs, ['create', 'get'])) {
    out.push({ id: 'rbac-cluster-pods-exec', severity: 'high', object: obj, level: 'privileged', message: 'Can exec into, attach to or port-forward pods in every namespace.' });
  }
  if (
    (rule.resources.some((r) => r === '*' || WORKLOAD_RESOURCES.has(r)) && verbMatch(rule.verbs, ['create', 'update', 'patch'])) ||
    (resMatch(rule.resources, 'pods/ephemeralcontainers') && verbMatch(rule.verbs, ['update', 'patch']))
  ) {
    out.push({
      id: 'rbac-cluster-workload-create',
      severity: 'high',
      object: obj,
      level: 'privileged',
      message: 'Can create or change pods or workloads in every namespace (can run as any ServiceAccount).',
    });
  }
  const clusterPrivileged: Array<[string, boolean, string]> = [
    ['rbac-cluster-sa-token', resMatch(rule.resources, 'serviceaccounts/token') && verbMatch(rule.verbs, ['create']), 'Can create tokens for any ServiceAccount.'],
    [
      'rbac-cluster-admission-write',
      groupMatch(rule.apiGroups, ['admissionregistration.k8s.io']) &&
        ['mutatingwebhookconfigurations', 'validatingwebhookconfigurations', 'validatingadmissionpolicies', 'validatingadmissionpolicybindings', 'mutatingadmissionpolicies', 'mutatingadmissionpolicybindings'].some((r) => resMatch(rule.resources, r)) &&
        verbMatch(rule.verbs, WRITE_VERBS),
      'Can create, change or delete admission webhooks or policies (can intercept or switch off checks).',
    ],
    [
      'rbac-cluster-crd-write',
      groupMatch(rule.apiGroups, ['apiextensions.k8s.io']) && resMatch(rule.resources, 'customresourcedefinitions') && verbMatch(rule.verbs, WRITE_VERBS),
      "Can create, change or delete CustomResourceDefinitions (can redefine any API at runtime, the platform's and other tools' included).",
    ],
    ['rbac-cluster-pv-create', groupMatch(rule.apiGroups, ['']) && resMatch(rule.resources, 'persistentvolumes') && verbMatch(rule.verbs, ['create', 'update', 'patch']), 'Can create PersistentVolumes (hostPath reaches node disks).'],
    ['rbac-cluster-nodes-proxy', resMatch(rule.resources, 'nodes/proxy') && verbMatch(rule.verbs, ['get', 'create']), 'Can use the node proxy (kubelet API on every node).'],
    [
      'rbac-cluster-identity-write',
      groupMatch(rule.apiGroups, ['user.openshift.io']) && ['users', 'groups', 'identities', 'useridentitymappings'].some((r) => resMatch(rule.resources, r)) && verbMatch(rule.verbs, WRITE_VERBS),
      'Can create or change users, groups or identities.',
    ],
    [
      'rbac-cluster-csr-approve',
      groupMatch(rule.apiGroups, ['certificates.k8s.io']) && (resMatch(rule.resources, 'certificatesigningrequests/approval') || resMatch(rule.resources, 'signers')) && verbMatch(rule.verbs, ['update', 'patch', 'approve']),
      'Can approve certificate signing requests.',
    ],
  ];
  for (const [id, hit, message] of clusterPrivileged) {
    if (hit) out.push({ id, severity: 'high', object: obj, level: 'privileged', message });
  }
  if (rule.resources.some((r) => r === 'clusterroles' || r === 'clusterrolebindings' || r === 'roles' || r === 'rolebindings') && rule.verbs.some((v) => !READ_VERBS.has(v))) {
    out.push({ id: 'rbac-cluster-rbac-write', severity: 'high', object: obj, level: 'privileged', message: 'Can create or change RBAC.' });
  }
  if (has(rule.resources, 'nodes') && rule.verbs.some((v) => !READ_VERBS.has(v))) {
    out.push({ id: 'rbac-cluster-nodes-write', severity: 'high', object: obj, level: 'privileged', message: 'Can modify Nodes.' });
  }
  if (has(rule.resources, 'namespaces') && (has(rule.verbs, 'delete') || has(rule.verbs, 'deletecollection'))) {
    out.push({ id: 'rbac-cluster-namespaces-delete', severity: 'warn', object: obj, level: 'cluster-write', message: 'Can delete Namespaces.' });
  }
  return out;
}

interface PodSpecHolder {
  workload: string;
  spec: Obj;
}

function podSpecs(doc: Obj): PodSpecHolder[] {
  const workload = objName(doc);
  switch (doc.kind) {
    case 'Pod':
      return doc.spec ? [{ workload, spec: doc.spec }] : [];
    case 'CronJob':
      return doc.spec?.jobTemplate?.spec?.template?.spec ? [{ workload, spec: doc.spec.jobTemplate.spec.template.spec }] : [];
    case 'Deployment':
    case 'StatefulSet':
    case 'DaemonSet':
    case 'ReplicaSet':
    case 'Job':
      return doc.spec?.template?.spec ? [{ workload, spec: doc.spec.template.spec }] : [];
    default:
      return [];
  }
}

/** `quay.io/org/x:tag` -> `quay.io`; `nginx:1` -> `docker.io`. */
export function imageRegistry(ref: string): string {
  const first = ref.split('/')[0];
  if (ref.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost')) return first;
  return 'docker.io';
}

function imageFindings(img: ImageRef): ProfileFinding[] {
  const out: ProfileFinding[] = [];
  const base = img.ref.split('@')[0];
  const hasTag = base.lastIndexOf(':') > base.lastIndexOf('/');
  if (!img.digest && (!hasTag || base.endsWith(':latest'))) {
    out.push({ id: 'image-mutable-tag', severity: 'warn', object: img.workload, message: `Image ${img.ref} uses no tag or :latest.` });
  }
  return out;
}

function workloadFindings(holder: PodSpecHolder, images: ImageRef[], hostAccess: string[]): ProfileFinding[] {
  const out: ProfileFinding[] = [];
  const { spec, workload } = holder;
  for (const key of ['hostNetwork', 'hostPID', 'hostIPC'] as const) {
    if (spec[key] === true) {
      hostAccess.push(`${key} (${workload})`);
      out.push({ id: `host-${key}`, severity: 'high', object: workload, level: 'privileged', message: `Pod uses ${key}.` });
    }
  }
  for (const v of asArray<Obj>(spec.volumes)) {
    if (v.hostPath) {
      hostAccess.push(`hostPath ${v.hostPath.path || ''} (${workload})`);
      out.push({ id: 'host-path', severity: 'high', object: workload, level: 'privileged', message: `Pod mounts hostPath ${v.hostPath.path || ''}.` });
    }
  }
  const containers = [...asArray<Obj>(spec.initContainers), ...asArray<Obj>(spec.containers)];
  let hardeningGaps = 0;
  for (const c of containers) {
    if (typeof c.image === 'string' && c.image) {
      const img: ImageRef = { ref: c.image, registry: imageRegistry(c.image), digest: c.image.includes('@sha256:'), workload };
      images.push(img);
      out.push(...imageFindings(img));
    }
    const sc: Obj = c.securityContext || {};
    if (sc.privileged === true) {
      hostAccess.push(`privileged container ${c.name || ''} (${workload})`);
      out.push({ id: 'container-privileged', severity: 'high', object: workload, level: 'privileged', message: `Container ${c.name || ''} is privileged.` });
    }
    for (const cap of asArray(sc.capabilities?.add)) {
      hostAccess.push(`capability ${cap} (${workload})`);
      out.push({ id: `capability-${String(cap).toLowerCase()}`, severity: 'high', object: workload, level: 'privileged', message: `Container ${c.name || ''} adds capability ${cap}.` });
    }
    if (sc.allowPrivilegeEscalation !== false || sc.readOnlyRootFilesystem !== true || sc.runAsNonRoot === false) hardeningGaps++;
  }
  if (hardeningGaps > 0) {
    out.push({
      id: 'workload-hardening',
      severity: 'info',
      object: workload,
      message: 'Containers should set allowPrivilegeEscalation: false and readOnlyRootFilesystem: true, and run as non-root.',
    });
  }
  return out;
}

/**
 * Derive the security profile of a bundle.
 * @param yaml multi-document YAML as it would be applied
 */
export type DeriveOptions = {
  /**
   * The storefront's own bundle (tool id oct-storefront from the community catalog,
   * never an external tool) owns the oct-storefront namespace, so its objects there
   * are not "another tool writing into the storefront's namespace".
   */
  ownsStorefrontNamespace?: boolean;
  /**
   * Namespaces the bundle has a Namespace document for that already exist on the
   * cluster and aren't this tool's (the install preflight decides). The bundle doesn't
   * create them, so they don't count as its own. CI leaves this out.
   */
  foreignNamespaces?: string[];
};

export function deriveProfile(yaml: string, opts: DeriveOptions = {}): SecurityProfile {
  const docs = parseBundle(yaml);
  const profile: SecurityProfile = {
    level: 'plugin',
    kinds: {},
    clusterRules: [],
    namespacedRules: [],
    scc: [],
    hostAccess: [],
    images: [],
    routes: [],
    exposedServices: [],
    secretsInBundle: [],
    networkPolicies: [],
    proxies: [],
    admission: [],
    findings: [],
  };
  const findings = profile.findings;
  let level: SecurityLevel = 'plugin';
  const raise = (l: SecurityLevel) => {
    level = maxLevel(level, l);
  };

  const roles = new Map<string, RbacRule[]>(); // "ClusterRole/x" or "Role/ns/x"
  // A Namespace document makes a namespace the bundle's own, except the storefront's
  // and the platform's, and existing ones that aren't this tool's: "creating" those
  // must not exempt the bundle from the placement and RBAC checks below.
  const foreign = new Set(opts.foreignNamespaces || []);
  const ownNamespaces = new Set(
    docs
      .filter((d) => d.kind === 'Namespace' && d.metadata?.name && !isProtectedNamespace(String(d.metadata.name)))
      .map((d) => String(d.metadata.name))
      .filter((ns) => !foreign.has(ns)),
  );
  if (opts.ownsStorefrontNamespace) ownNamespaces.add('oct-storefront');
  const isProtected = (ns: string) => isProtectedNamespace(ns) && !ownNamespaces.has(ns);
  const bindsOnlyOwnServiceAccounts = (binding: Obj) =>
    asArray<Obj>(binding.subjects).every(
      (s) => s?.kind === 'ServiceAccount' && ownNamespaces.has(String(s.namespace || binding.metadata?.namespace || '')),
    );
  for (const doc of docs) {
    profile.kinds[doc.kind] = (profile.kinds[doc.kind] || 0) + 1;
    if ((doc.kind === 'ClusterRole' && reservedClusterRole(String(doc.metadata?.name || ''))) || (doc.kind === 'Role' && String(doc.metadata?.name || '').startsWith('system:'))) {
      findings.push({
        id: 'rbac-redefines-builtin-role',
        severity: 'high',
        object: objName(doc),
        level: 'privileged',
        message: `Defines ${doc.kind} ${doc.metadata?.name}, a name the platform owns: its real rules apply on the cluster, not the bundle's.`,
      });
    }
    if (doc.kind === 'ClusterRole') {
      roles.set(`ClusterRole/${doc.metadata?.name}`, asArray<Obj>(doc.rules).map(normalizeRule));
      if (doc.aggregationRule) {
        findings.push({
          id: 'rbac-aggregation-rule',
          severity: 'high',
          object: objName(doc),
          level: 'privileged',
          message: 'ClusterRole uses aggregationRule: it collects the rules of every ClusterRole matching its selector, which can be anything.',
        });
      }
      const into = Object.keys(doc.metadata?.labels || {})
        .filter((k) => k.startsWith(AGGREGATE_LABEL_PREFIX) && String(doc.metadata.labels[k]) === 'true')
        .map((k) => k.slice(AGGREGATE_LABEL_PREFIX.length));
      if (into.length) {
        const rules = asArray<Obj>(doc.rules).map(normalizeRule);
        // Judged by content too: everyone with view, edit, admin or cluster-reader gets
        // these rules, so Secret reads or exec there are as dangerous as cluster-wide.
        const content = rules.flatMap((r) => ruleFindings({ ...r, role: String(doc.metadata?.name), scope: 'cluster' }));
        const level = content.reduce<SecurityLevel>((l, f) => (f.level ? maxLevel(l, f.level) : l), rules.every(isReadOnly) ? 'cluster-read' : 'privileged');
        findings.push({
          id: 'rbac-aggregates-into-builtin',
          severity: 'high',
          object: objName(doc),
          level,
          message:
            `ClusterRole adds its rules to the built-in ${into.join(', ')} role(s), so everyone who has them gets these permissions.` +
            (content.length ? ` They include: ${Array.from(new Set(content.map((f) => f.message.replace(/ in every namespace/, '')))).join(' ')}` : ''),
        });
      }
    }
    if (doc.kind === 'Role') roles.set(`Role/${doc.metadata?.namespace || ''}/${doc.metadata?.name}`, asArray<Obj>(doc.rules).map(normalizeRule));
  }

  // Bindings decide the scope of each role's rules.
  const boundClusterRoles = new Set<string>();
  const bindRole = (roleRef: Obj, scope: string, bindingObj: string) => {
    const refName: string = roleRef?.name || '';
    if (roleRef?.kind === 'ClusterRole') {
      // Platform-owned names first: a bundle's own definition of one doesn't count.
      const rules = reservedClusterRole(refName) ? undefined : roles.get(`ClusterRole/${refName}`);
      if (rules) {
        boundClusterRoles.add(refName);
        const target = scope === 'cluster' ? profile.clusterRules : profile.namespacedRules;
        rules.forEach((r) => target.push({ ...r, role: refName, roleKind: 'ClusterRole', scope }));
        return;
      }
      if (reservedClusterRole(refName)) boundClusterRoles.add(refName);
      if (refName.startsWith(SCC_ROLE_PREFIX)) {
        const scc = refName.slice(SCC_ROLE_PREFIX.length);
        profile.scc.push(scc);
        findings.push({ id: 'scc-use', severity: 'high', object: bindingObj, level: 'privileged', message: `Binds SCC role ${refName}.` });
        return;
      }
      const builtin = BUILTIN_ROLE_LEVEL[refName];
      if (builtin) {
        // In its own namespace even admin/edit stay there. In a platform namespace they
        // reach cluster-critical ServiceAccounts and config; in a namespace the bundle
        // doesn't create they reach someone else's workloads.
        const where = scope === 'cluster' ? 'cluster' : isProtected(scope) ? 'protected' : ownNamespaces.has(scope) ? 'own' : 'foreign';
        const lvl: SecurityLevel =
          where === 'cluster' || where === 'protected'
            ? builtin
            : where === 'foreign'
              ? builtin === 'privileged'
                ? 'cluster-write'
                : 'cluster-read'
              : 'namespaced';
        findings.push({
          id: refName === 'cluster-admin' ? 'rbac-binds-cluster-admin' : `rbac-binds-builtin-${refName.replace(/[^a-z0-9]+/g, '-')}`,
          severity: (where === 'cluster' || where === 'protected') && builtin === 'privileged' ? 'high' : 'warn',
          object: bindingObj,
          level: lvl,
          message: `Binds built-in ClusterRole ${refName}${scope === 'cluster' ? ' cluster-wide' : ` in ${scope}${where === 'protected' ? ' (a platform namespace)' : where === 'foreign' ? ' (a namespace this bundle does not create)' : ''}`}.`,
        });
        return;
      }
      externalRole(`ClusterRole ${refName}`, scope, bindingObj);
    } else if (roleRef?.kind === 'Role') {
      const rules = roles.get(`Role/${scope}/${refName}`);
      boundRoles.add(`Role/${scope}/${refName}`);
      if (rules) rules.forEach((r) => profile.namespacedRules.push({ ...r, role: refName, roleKind: 'Role', scope }));
      else if (isProtected(scope)) externalRole(`Role ${refName}`, scope, bindingObj, scope === 'kube-system' && refName === AUTH_READER_ROLE);
    }
  };
  // A role the bundle doesn't define has rules nobody can judge here; in a platform
  // namespace that is as risky as anything placed there.
  // The kube-system authentication reader (one ConfigMap, for delegated auth) is known: cluster-read.
  const externalRole = (role: string, scope: string, bindingObj: string, authReader = false) => {
    const level: SecurityLevel = authReader ? 'cluster-read' : scope === 'cluster' ? 'cluster-write' : isProtected(scope) ? 'privileged' : 'namespaced';
    findings.push({
      id: 'rbac-binds-external-role',
      severity: level === 'privileged' ? 'high' : 'warn',
      object: bindingObj,
      level,
      message: `Binds ${role}, which is not in the bundle${isProtected(scope) ? ` (in platform namespace ${scope})` : ''}.`,
    });
  };
  const boundRoles = new Set<string>();

  for (const doc of docs) {
    if (doc.kind === 'ClusterRoleBinding') bindRole(doc.roleRef, 'cluster', objName(doc));
    if (doc.kind === 'RoleBinding') bindRole(doc.roleRef, doc.metadata?.namespace || '', objName(doc));
  }
  // Whether a binding grants more than reads: by the bundle's rules, the built-in role's
  // level, or (a role nobody can judge here) yes.
  const grantsWrite = (roleRef: Obj, ns: string): boolean => {
    const name = String(roleRef?.name || '');
    if (roleRef?.kind === 'Role') {
      if (ns === 'kube-system' && name === AUTH_READER_ROLE) return false;
      const rules = roles.get(`Role/${ns}/${name}`);
      return !rules || !rules.every(isReadOnly);
    }
    if (name in BUILTIN_ROLE_LEVEL) return BUILTIN_ROLE_LEVEL[name] === 'privileged';
    const rules = reservedClusterRole(name) ? undefined : roles.get(`ClusterRole/${name}`);
    return !rules || !rules.every(isReadOnly);
  };
  for (const doc of docs) {
    if (doc.kind !== 'ClusterRoleBinding' && doc.kind !== 'RoleBinding') continue;
    const groups = asArray<Obj>(doc.subjects)
      .filter((s) => s?.kind === 'Group' && BROAD_GROUPS.has(String(s.name)))
      .map((s) => String(s.name));
    if (!groups.length) continue;
    const ns = doc.kind === 'RoleBinding' ? String(doc.metadata?.namespace || '') : '';
    const write = grantsWrite(doc.roleRef, ns);
    findings.push({
      id: 'rbac-binds-broad-group',
      severity: 'high',
      object: objName(doc),
      level: write ? 'privileged' : 'cluster-read',
      message: `Grants ${doc.roleRef?.kind} ${doc.roleRef?.name}${ns ? ` in ${ns}` : ' cluster-wide'} to ${groups.join(', ')} (everyone in ${groups.length > 1 ? 'those groups' : 'that group'})${write ? ', including writes' : ''}.`,
    });
  }
  // Roles in a platform namespace that the bundle doesn't bind may be bound at runtime:
  // judge their rules there (conservative, like unbound ClusterRoles below).
  roles.forEach((rules, key) => {
    if (!key.startsWith('Role/') || boundRoles.has(key)) return;
    const [, ns, name] = key.split('/');
    if (isProtected(ns)) rules.forEach((r) => profile.namespacedRules.push({ ...r, role: name, roleKind: 'Role', scope: ns }));
  });
  // ClusterRoles defined but not bound in the bundle may be bound at runtime: treat as cluster-wide (conservative).
  roles.forEach((rules, key) => {
    if (!key.startsWith('ClusterRole/')) return;
    const name = key.slice('ClusterRole/'.length);
    if (boundClusterRoles.has(name)) return;
    rules.forEach((r) => profile.clusterRules.push({ ...r, role: name, scope: 'cluster' }));
    findings.push({ id: 'rbac-unbound-clusterrole', severity: 'info', object: key, message: `ClusterRole ${name} is not bound in the bundle; treated as cluster-wide.` });
  });

  for (const rule of [...profile.clusterRules, ...profile.namespacedRules]) {
    const protectedNs = rule.scope !== 'cluster' && isProtected(rule.scope);
    const foreignNs = rule.scope !== 'cluster' && !protectedNs && !ownNamespaces.has(rule.scope);
    // RBAC inside a platform namespace is judged like cluster-wide RBAC.
    const found = ruleFindings(rule, protectedNs);
    // Any write in a platform namespace reaches cluster-critical objects (a ConfigMap
    // holding a client CA, a token Secret for a privileged ServiceAccount): privileged.
    // Only read-only Roles there rate by their rules alone.
    if (protectedNs && !isReadOnly(rule)) {
      found.push({
        id: 'rbac-platform-namespace-write',
        severity: 'high',
        object: `${rule.roleKind || 'Role'}/${rule.scope}/${rule.role}`,
        level: 'privileged',
        message: `Can ${rule.verbs.join(', ')} ${rule.resources.join(', ') || rule.nonResourceURLs?.join(', ') || 'resources'} in every namespace.`,
      });
    }
    if (protectedNs) found.forEach((f) => (f.message = `${f.message.replace(/ in every namespace/, '')} (in platform namespace ${rule.scope})`));
    findings.push(...found);
    if (rule.scope === 'cluster' || protectedNs) raise(isReadOnly(rule) ? 'cluster-read' : 'cluster-write');
    else if (foreignNs) raise(isReadOnly(rule) ? 'cluster-read' : 'cluster-write');
    else raise('namespaced');
  }

  for (const doc of docs) {
    const name = doc.metadata?.name || '(unnamed)';
    switch (doc.kind) {
      case 'ServiceAccount':
      case 'Role':
      case 'RoleBinding':
      case 'PersistentVolumeClaim':
        raise('namespaced');
        break;
      case 'CustomResourceDefinition': {
        raise('cluster-read');
        // A CRD in a reserved group redefines an API someone else owns (crd-rules.ts): refused.
        const group = reservedCrdGroup(doc);
        if (group) {
          findings.push({
            id: 'crd-reserved-group',
            severity: 'high',
            object: objName(doc),
            level: 'privileged',
            message: `Defines CustomResourceDefinition ${name} in API group "${group}", which is reserved for Kubernetes, OpenShift, a platform operator or the storefront (the storefront refuses it).`,
          });
        }
        break;
      }
      case 'SecurityContextConstraints':
        profile.scc.push(name);
        findings.push({ id: 'scc-defined', severity: 'high', object: objName(doc), level: 'privileged', message: `Bundle defines SCC ${name}.` });
        break;
      case 'Secret': {
        const hasData = Object.keys(doc.data || {}).length > 0 || Object.keys(doc.stringData || {}).length > 0;
        profile.secretsInBundle.push({ name, hasData });
        raise('namespaced');
        if (hasData) {
          findings.push({ id: 'secret-with-data', severity: 'high', object: objName(doc), message: `Secret ${name} ships data in the bundle.` });
        }
        break;
      }
      case 'Route': {
        const route: RouteInfo = {
          name,
          namespace: doc.metadata?.namespace,
          service: doc.spec?.to?.name,
          path: doc.spec?.path,
          tls: !!doc.spec?.tls,
        };
        profile.routes.push(route);
        findings.push({
          id: route.tls ? 'route-exposed' : 'route-exposed-plain-http',
          severity: route.tls ? 'warn' : 'high',
          object: objName(doc),
          message: `Route ${name} exposes ${route.service || 'a service'}${route.path ? ` path ${route.path}` : ' (all paths)'} outside the cluster${route.tls ? '' : ' over plain HTTP'}.`,
        });
        break;
      }
      case 'Service':
        if (doc.spec?.type === 'NodePort' || doc.spec?.type === 'LoadBalancer') {
          profile.exposedServices.push(`${name} (${doc.spec.type})`);
          findings.push({ id: 'service-exposed', severity: 'warn', object: objName(doc), message: `Service ${name} is type ${doc.spec.type}.` });
        }
        break;
      case 'NetworkPolicy':
        profile.networkPolicies.push(name);
        break;
      case 'ConsolePlugin':
        for (const p of asArray<Obj>(doc.spec?.proxy)) {
          const proxy: ProxyInfo = {
            plugin: name,
            alias: p.alias || '',
            service: p.endpoint?.service?.name,
            authorization: p.authorization || 'None',
          };
          profile.proxies.push(proxy);
          if (proxy.authorization !== 'UserToken') {
            findings.push({
              id: 'proxy-no-user-token',
              severity: 'warn',
              object: objName(doc),
              message: `Console proxy "${proxy.alias}" does not forward the user's identity (authorization: UserToken).`,
            });
          }
        }
        break;
      default:
        break;
    }
    for (const holder of podSpecs(doc)) {
      findings.push(...workloadFindings(holder, profile.images, profile.hostAccess));
    }
  }

  for (const doc of docs) {
    const ns: string | undefined = doc.metadata?.namespace;
    if (doc.kind === 'Namespace') {
      const labels = doc.metadata?.labels || {};
      if ('openshift.io/run-level' in labels || labels['pod-security.kubernetes.io/enforce'] === 'privileged') {
        findings.push({
          id: 'namespace-privileged',
          severity: 'high',
          object: objName(doc),
          level: 'privileged',
          message: 'Namespace is labelled to skip or relax pod security (openshift.io/run-level or pod-security enforce: privileged).',
        });
      }
    }
    if (!ns || ownNamespaces.has(ns)) continue;
    if (ns === 'oct-storefront') {
      findings.push({
        id: 'object-in-storefront-namespace',
        severity: 'high',
        object: objName(doc),
        level: 'privileged',
        message: 'Puts an object in oct-storefront, where the storefront keeps its policy, admission settings and caches.',
      });
    } else if (isProtectedNamespace(ns)) {
      // Roles there are judged by their rules (writes there are privileged), and
      // RoleBindings by their role, when they bind only ServiceAccounts of the bundle's
      // own namespaces. A binding there for anyone else (system:authenticated, users,
      // groups, other namespaces' ServiceAccounts) stays privileged.
      if (doc.kind === 'Role' || (doc.kind === 'RoleBinding' && bindsOnlyOwnServiceAccounts(doc))) continue;
      findings.push({
        id: 'object-in-platform-namespace',
        severity: 'high',
        object: `${objName(doc)}@${ns}`,
        level: 'privileged',
        message: `Puts an object in platform namespace ${ns}.`,
      });
    } else {
      findings.push({
        id: 'object-outside-own-namespace',
        severity: 'warn',
        object: `${objName(doc)}@${ns}`,
        level: 'cluster-write',
        message: `Puts an object in namespace ${ns}, which this bundle does not create.`,
      });
    }
  }

  // Admission objects may check only the bundle's own CRDs (admission.ts); the storefront
  // refuses a bundle with one that doesn't, before applying anything.
  for (const a of checkAdmission(docs)) {
    const ok = a.problems.length === 0;
    profile.admission.push({ object: a.object, kind: a.kind, checks: a.checks, via: a.via, ok, problems: a.problems });
    if (ok) {
      const verb = a.kind === 'MutatingWebhookConfiguration' ? 'Can change and check' : 'Checks';
      findings.push({
        id: 'admission-own-groups',
        severity: 'info',
        object: a.object,
        level: 'cluster-write',
        message: `${verb} requests for ${a.checks.join(', ') || 'no resources'} (the bundle's own CustomResourceDefinitions)${a.via ? ` through ${a.via}` : ''}.`,
      });
    } else {
      findings.push({
        id: 'admission-outside-own-groups',
        severity: 'high',
        object: a.object,
        level: 'privileged',
        message: `Admission object that doesn't keep to the bundle's own CustomResourceDefinitions (the storefront refuses it): ${a.problems.join('; ')}.`,
      });
    }
  }

  // A CRD's conversion webhook follows the same Service rules (no url, ClusterIP with a selector).
  for (const c of checkConversionWebhooks(docs)) {
    if (!c.problems.length) continue;
    findings.push({
      id: 'conversion-webhook-outside-bundle',
      severity: 'high',
      object: c.object,
      level: 'privileged',
      message: `Conversion webhook that doesn't call a ClusterIP Service of the bundle (the storefront refuses it): ${c.problems.join('; ')}.`,
    });
  }

  if (profile.proxies.length > 0 && profile.networkPolicies.length === 0) {
    findings.push({ id: 'backend-no-networkpolicy', severity: 'warn', object: 'bundle', message: 'Bundle has a backend behind the console proxy but no NetworkPolicy.' });
  }

  for (const f of findings) if (f.level) raise(f.level);
  profile.level = level;
  profile.scc = Array.from(new Set(profile.scc));
  return profile;
}

/** Stable keys for comparing findings against a baseline. */
export function findingKeys(profile: SecurityProfile): string[] {
  return Array.from(new Set(profile.findings.map((f) => `${f.id} ${f.object}`))).sort();
}

function ruleAtoms(rules: RbacRule[]): Set<string> {
  const atoms = new Set<string>();
  for (const r of rules) {
    const groups = r.apiGroups.length ? r.apiGroups : [''];
    const names = r.resourceNames?.length ? r.resourceNames : ['*'];
    for (const g of groups) for (const res of r.resources) for (const v of r.verbs) for (const n of names) atoms.add(`${g || 'core'}/${res} ${v}${n === '*' ? '' : ` ${n}`}`);
    for (const u of r.nonResourceURLs || []) for (const v of r.verbs) atoms.add(`nonResource ${u} ${v}`);
  }
  return atoms;
}

/**
 * RBAC changes between two versions of a bundle, per Role/ClusterRole name.
 * Used to show what an Update would add (the storefront converges RBAC on update).
 */
export function rbacDiff(prevYaml: string, nextYaml: string): { role: string; added: string[]; removed: string[] }[] {
  const collect = (yaml: string) => {
    const m = new Map<string, RbacRule[]>();
    for (const d of parseBundle(yaml)) {
      if (d.kind === 'ClusterRole' || d.kind === 'Role') {
        const key = `${d.kind}/${d.kind === 'Role' ? `${d.metadata?.namespace || ''}/` : ''}${d.metadata?.name}`;
        m.set(key, asArray<Obj>(d.rules).map(normalizeRule));
      }
    }
    return m;
  };
  const bindings = (yaml: string) => {
    const m = new Map<string, Set<string>>();
    for (const d of parseBundle(yaml)) {
      if (d.kind !== 'ClusterRoleBinding' && d.kind !== 'RoleBinding') continue;
      const key = `${d.kind}/${d.kind === 'RoleBinding' ? `${d.metadata?.namespace || ''}/` : ''}${d.metadata?.name}`;
      const atoms = new Set<string>([`grants ${d.roleRef?.kind || '?'} ${d.roleRef?.name || '?'}`]);
      for (const sub of asArray<Obj>(d.subjects)) atoms.add(`to ${sub.kind || '?'} ${sub.namespace ? `${sub.namespace}/` : ''}${sub.name || '?'}`);
      m.set(key, atoms);
    }
    return m;
  };
  const prev = collect(prevYaml);
  const next = collect(nextYaml);
  const prevB = bindings(prevYaml);
  const nextB = bindings(nextYaml);
  const out: { role: string; added: string[]; removed: string[] }[] = [];
  const roleNames = Array.from(
    new Set([...Array.from(prev.keys()), ...Array.from(next.keys()), ...Array.from(prevB.keys()), ...Array.from(nextB.keys())]),
  ).sort();
  for (const role of roleNames) {
    const isBinding = role.startsWith('ClusterRoleBinding/') || role.startsWith('RoleBinding/');
    const a = isBinding ? prevB.get(role) || new Set<string>() : ruleAtoms(prev.get(role) || []);
    const b = isBinding ? nextB.get(role) || new Set<string>() : ruleAtoms(next.get(role) || []);
    const added = Array.from(b).filter((x) => !a.has(x)).sort();
    const removed = Array.from(a).filter((x) => !b.has(x)).sort();
    if (added.length || removed.length) out.push({ role, added, removed });
  }
  return out;
}
