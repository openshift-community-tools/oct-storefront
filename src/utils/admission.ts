/**
 * Admission objects a bundle may ship (storefront 1.9.0 and later): webhooks and
 * ValidatingAdmissionPolicies that check only the resources of the bundle's own
 * CustomResourceDefinitions.
 *
 * One rule, enforced with this code everywhere: by the apply engine before anything is
 * applied (applyYaml; prepareInstall lists the same problems on the review screen), by
 * module CI and the catalog checks (checkModuleBundle in scripts/module-bundle.ts, used by
 * scripts/check-module.ts and scripts/security-check.ts, which also checks every other
 * bundle), and by the security profile (admission-own-groups, admission-outside-own-groups,
 * conversion-webhook-outside-bundle in security-profile.ts).
 *
 *  - Every webhook rule and every ValidatingAdmissionPolicy resource rule names its API
 *    groups and resources (no "*"), and every group and resource it matches is a
 *    CustomResourceDefinition of the same bundle (spec.group, spec.names.plural; a
 *    subresource such as <plural>/status counts as its resource) whose group isn't
 *    reserved (RESERVED_API_GROUPS: Kubernetes', OpenShift's and platform operators'). A
 *    tool can guard its own resources, never pods, Secrets, the platform's or another tool's.
 *  - A webhook calls a Service of the bundle (clientConfig.service, never a url) in a
 *    namespace the bundle creates, a ClusterIP Service with a selector (an ExternalName
 *    Service would send the requests elsewhere), and declares sideEffects None or
 *    NoneOnDryRun. A CRD's conversion webhook follows the same Service rules.
 *  - A policy's parameters (paramKind) are one of the bundle's CustomResourceDefinitions
 *    (not in a reserved group) or a ConfigMap: a policy's messages can show parameter values.
 *  - A ValidatingAdmissionPolicyBinding binds a policy of the bundle, and its
 *    paramRef.namespace, if set, is a namespace the bundle creates. For ConfigMap
 *    parameters it must be set: without it they would come from each request's namespace.
 *  - No admission object takes a name of the storefront's admission policy pack
 *    (ADMISSION_PACK_NAMES).
 *
 * The CRDs an admission object or conversion webhook names (admissionTargetCrds) must also
 * be the tool's on the cluster: not there yet, or labelled for the tool, like every CRD of a
 * bundle (crd-rules.ts), and without the exception for CRDs created before the label. That
 * needs the cluster, so prepareInstall and applyYaml check it (crdOwnershipProblems).
 *
 * Pure module: no console SDK imports, so CI and unit tests use it outside the browser.
 */
import { isProtectedNamespace } from './namespaces';

// Manifests are untyped YAML; narrow at the point of use.
type Obj = Record<string, any>;

export const WEBHOOK_KINDS = ['MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration'];
export const ADMISSION_KINDS = [...WEBHOOK_KINDS, 'ValidatingAdmissionPolicy', 'ValidatingAdmissionPolicyBinding'];

/**
 * OpenShift's service-ca operator writes the service CA into every webhook's
 * clientConfig.caBundle of a webhook configuration with this annotation set to "true".
 * An update keeps the injected caBundle (keepClusterState in apply-yaml.ts).
 */
export const INJECT_CABUNDLE_ANNOTATION = 'service.beta.openshift.io/inject-cabundle';

/**
 * API groups that belong to someone else: no bundle may define a CRD in one (crd-rules.ts), and
 * no admission object may check one, even through a CRD the bundle ships. A group is reserved
 * when it equals one of these or ends in "." and one of them. They are owned by Kubernetes
 * (k8s.io, kubernetes.io, x-k8s.io, k8s-sigs.io: projects such as Kueue, JobSet, the Gateway
 * API or Cluster API come through OperatorHub, not as OCT tools), by OpenShift (openshift.io),
 * by the operator framework and CoreOS components OpenShift runs (operatorframework.io,
 * coreos.com: OLM, monitoring), by Red Hat (redhat.com), by the operators OpenShift ships or
 * offers through OperatorHub that other software depends on, and by the storefront itself
 * (communitytools.io). A bundle that defines a CRD in one of them copies an API someone else
 * owns; applying it would redefine theirs, and checking it would intercept theirs.
 * The one list: docs/extension-standard.md 3.4 and docs/security-model.md name it (a unit
 * test keeps them in step).
 */
export const RESERVED_API_GROUPS = [
  // Kubernetes and its SIGs.
  'k8s.io',
  'kubernetes.io',
  'x-k8s.io',
  'k8s-sigs.io',
  // OpenShift, Red Hat, the operator framework and CoreOS components.
  'openshift.io',
  'redhat.com',
  'coreos.com',
  'operatorframework.io',
  // Virtualization, bare metal and networking.
  'kubevirt.io',
  'metal3.io',
  'cncf.io',
  'ovn.org',
  'nmstate.io',
  'metallb.io',
  // Storage, backup and migration.
  'rook.io',
  'ceph.io',
  'noobaa.io',
  'objectbucket.io',
  'topolvm.io',
  'velero.io',
  'konveyor.io',
  'volsync.backube',
  // Service mesh, observability and connectivity.
  'istio.io',
  'maistra.io',
  'sailoperator.io',
  'kiali.io',
  'jaegertracing.io',
  'opentelemetry.io',
  'loki.grafana.com',
  'tempo.grafana.com',
  'rhobs',
  'perses.dev',
  'kuadrant.io',
  'submariner.io',
  // Serverless, pipelines, builds, GitOps and developer tools.
  'knative.dev',
  'keda.sh',
  'tekton.dev',
  'shipwright.io',
  'argoproj.io',
  'devfile.io',
  'org.eclipse.che',
  // Security, policy and node health.
  'cert-manager.io',
  'external-secrets.io',
  'stackrox.io',
  'gatekeeper.sh',
  'medik8s.io',
  // Cluster management and automation.
  'open-cluster-management.io',
  'ansible.com',
  // AI and data services.
  'opendatahub.io',
  'kserve.io',
  'kubeflow.org',
  'ray.io',
  'codeflare.dev',
  'strimzi.io',
  'keycloak.org',
  'infinispan.org',
  // The storefront.
  'communitytools.io',
];

/** Whether an API group is reserved (RESERVED_API_GROUPS); the core group "" is handled on its own. */
export function reservedApiGroup(group: string): boolean {
  const g = group.toLowerCase();
  return RESERVED_API_GROUPS.some((r) => g === r || g.endsWith(`.${r}`));
}

/**
 * The storefront's admission policy pack (deploy/policy/vap): its policies and bindings,
 * which share these names. No bundle admission object may take one (a tool's binding named
 * like the pack's would look like the pack on the Cluster policy page, and an update would
 * converge the pack's objects to the tool's).
 */
export const ADMISSION_PACK_NAMES = [
  'oct-no-broad-role-bindings',
  'oct-scc-role-bindings',
  'oct-image-rules',
  'oct-route-approval',
  'oct-scc-changes',
  'oct-protect-security-config',
] as const;

/** The label every object of the admission policy pack carries (and no extension object may). */
export const ADMISSION_PACK_LABEL = { key: 'app.kubernetes.io/part-of', value: 'oct-storefront' } as const;

export type AdmissionObject = {
  /** `Kind/name`. */
  object: string;
  kind: string;
  /** The resources it checks, `<resource>.<group>` (a binding: its policy's). */
  checks: string[];
  /** metadata.name of each bundle CRD it checks or takes parameters from. */
  crds: string[];
  /** A webhook's Service (`Service <ns>/<name>`), or a binding's policy. */
  via?: string;
  /** What breaks the rule, each saying what to change; empty when it passes. */
  problems: string[];
};

/** A CRD of the bundle with a conversion webhook, and what breaks the rule for it. */
export type ConversionWebhook = { object: string; crd: string; via?: string; problems: string[] };

function asArray<T = unknown>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

type Context = {
  /** API group -> plural -> the CustomResourceDefinition. */
  crds: Map<string, Map<string, Obj>>;
  /** Namespaces the bundle creates (never a platform or storefront one). */
  own: Set<string>;
  /** Services of the bundle, by `<namespace>/<name>`. */
  services: Map<string, Obj>;
  /** ValidatingAdmissionPolicies in the bundle, by name. */
  policies: Map<string, Obj>;
};

function context(docs: Obj[]): Context {
  const crds = new Map<string, Map<string, Obj>>();
  for (const d of docs) {
    if (d.kind !== 'CustomResourceDefinition') continue;
    const group = String(d.spec?.group || '');
    const plural = String(d.spec?.names?.plural || '');
    if (!group || !plural) continue;
    if (!crds.has(group)) crds.set(group, new Map());
    crds.get(group)!.set(plural, d);
  }
  return {
    crds,
    own: new Set(
      docs
        .filter((d) => d.kind === 'Namespace' && d.metadata?.name && !isProtectedNamespace(String(d.metadata.name)))
        .map((d) => String(d.metadata.name)),
    ),
    services: new Map(docs.filter((d) => d.kind === 'Service').map((d) => [`${d.metadata?.namespace || ''}/${d.metadata?.name || ''}`, d])),
    policies: new Map(docs.filter((d) => d.kind === 'ValidatingAdmissionPolicy' && d.metadata?.name).map((d) => [String(d.metadata.name), d])),
  };
}

const groupText = (g: string) => (g === '' ? '"" (the core group: pods, Secrets, ConfigMaps...)' : `"${g}"`);
const reservedText = (g: string) =>
  `API group "${g}" is reserved for Kubernetes, OpenShift or a platform operator, so an admission object may not check it, even through a CustomResourceDefinition in this bundle (use a group of your own, such as <tool>.<your domain>)`;

/** Webhook rules or policy resource rules: every group/resource pair they match must be the bundle's own CRD. */
function checkRules(rules: unknown, where: string, ctx: Context): { problems: string[]; checks: string[]; crds: string[] } {
  const problems: string[] = [];
  const checks: string[] = [];
  const crds: string[] = [];
  asArray<Obj>(rules).forEach((r, i) => {
    const at = `${where}[${i}]`;
    const groups = asArray(r?.apiGroups).map((g) => String(g ?? ''));
    const resources = asArray(r?.resources).map((x) => String(x ?? ''));
    if (!groups.length) problems.push(`${at} names no apiGroups: list the API groups of this bundle's CustomResourceDefinitions`);
    if (!resources.length) problems.push(`${at} names no resources: list this bundle's CustomResourceDefinitions by their plural names`);
    for (const res of resources) {
      if (res.split('/')[0].includes('*')) {
        problems.push(`${at}: resources "${res}" matches every resource of its groups; name this bundle's CustomResourceDefinitions (a subresource such as <plural>/status is fine)`);
      }
    }
    for (const g of groups) {
      if (g.includes('*')) {
        problems.push(`${at}: apiGroups "${g}" matches every API group; name the groups of this bundle's CustomResourceDefinitions`);
        continue;
      }
      if (g && reservedApiGroup(g)) {
        problems.push(`${at}: ${reservedText(g)}`);
        continue;
      }
      const own = ctx.crds.get(g);
      if (!own) {
        problems.push(`${at}: API group ${groupText(g)} is not the group of a CustomResourceDefinition in this bundle; an admission object may check only the bundle's own resources`);
        continue;
      }
      for (const res of resources) {
        const base = res.split('/')[0];
        if (base.includes('*')) continue;
        const crd = own.get(base);
        if (crd) {
          checks.push(`${res}.${g}`);
          crds.push(String(crd.metadata?.name || `${base}.${g}`));
        } else {
          problems.push(`${at}: resource "${res}" of group "${g}" is not a CustomResourceDefinition in this bundle (it defines ${Array.from(own.keys()).join(', ')})`);
        }
      }
    }
  });
  return { problems, checks, crds };
}

/**
 * A webhook's or conversion webhook's clientConfig: a Service of the bundle in a namespace
 * it creates, ClusterIP with a selector (never a url, never ExternalName or selectorless,
 * whose endpoints could be anywhere).
 */
function checkClientConfig(clientConfig: unknown, at: string, ctx: Context, what = 'admission requests'): { problems: string[]; via?: string } {
  const cc: Obj = clientConfig && typeof clientConfig === 'object' ? (clientConfig as Obj) : {};
  if (cc.url) {
    return { problems: [`${at}: clientConfig.url sends ${what} to an address outside the bundle; use clientConfig.service with a Service of this bundle in the tool's own namespace`] };
  }
  if (!cc.service || typeof cc.service !== 'object') {
    return { problems: [`${at}: no clientConfig.service; point it at a Service of this bundle in the tool's own namespace`] };
  }
  const ns = String(cc.service.namespace || '');
  const name = String(cc.service.name || '');
  if (!ctx.own.has(ns)) {
    return { problems: [`${at}: clientConfig.service is in namespace ${ns || '(none)'}, which this bundle doesn't create; put the webhook's Service in the tool's own namespace`] };
  }
  const svc = ctx.services.get(`${ns}/${name}`);
  if (!svc) return { problems: [`${at}: clientConfig.service ${ns}/${name} is not a Service in this bundle; ship the Service with the webhook`] };
  const type = String(svc.spec?.type || 'ClusterIP');
  const selector = svc.spec?.selector;
  if (type !== 'ClusterIP' || svc.spec?.externalName) {
    return {
      problems: [`${at}: Service ${ns}/${name} is type ${type}${svc.spec?.externalName ? ` (externalName ${svc.spec.externalName})` : ''}, which can send ${what} out of the cluster; use a ClusterIP Service with a selector for the tool's own pods`],
    };
  }
  if (!selector || typeof selector !== 'object' || !Object.keys(selector).length) {
    return { problems: [`${at}: Service ${ns}/${name} has no selector, so its endpoints could be anywhere; give it a selector for the tool's own pods`] };
  }
  return { problems: [], via: `Service ${ns}/${name}` };
}

function checkWebhooks(doc: Obj, ctx: Context): Pick<AdmissionObject, 'problems' | 'checks' | 'via' | 'crds'> {
  const problems: string[] = [];
  const checks: string[] = [];
  const crds: string[] = [];
  const vias = new Set<string>();
  asArray<Obj>(doc.webhooks).forEach((w, i) => {
    const at = `webhook ${w?.name || `#${i + 1}`}`;
    const rules = checkRules(w?.rules, `${at} rules`, ctx);
    problems.push(...rules.problems);
    checks.push(...rules.checks);
    crds.push(...rules.crds);
    const client = checkClientConfig(w?.clientConfig, at, ctx);
    problems.push(...client.problems);
    if (client.via) vias.add(client.via);
    const sideEffects = String(w?.sideEffects ?? '');
    if (sideEffects !== 'None' && sideEffects !== 'NoneOnDryRun') {
      problems.push(`${at}: sideEffects ${sideEffects || '(unset)'}; set sideEffects: None (or NoneOnDryRun): the webhook may change nothing but its answer`);
    }
  });
  return { problems, checks, crds, via: vias.size ? Array.from(vias).join(', ') : undefined };
}

/** A policy's paramKind: problems, and the bundle CRD it names (if any). */
function checkParamKind(pk: unknown, ctx: Context): { problems: string[]; crd?: string } {
  if (!pk || typeof pk !== 'object') return { problems: [] };
  const apiVersion = String((pk as Obj).apiVersion || '');
  const kind = String((pk as Obj).kind || '');
  if (apiVersion === 'v1' && kind === 'ConfigMap') return { problems: [] };
  const group = apiVersion.includes('/') ? apiVersion.split('/')[0] : '';
  const own = Array.from(ctx.crds.get(group)?.values() || []).find((c) => c.spec?.names?.kind === kind);
  if (own && reservedApiGroup(group)) return { problems: [`paramKind ${apiVersion}/${kind}: ${reservedText(group)}`] };
  if (own) return { problems: [], crd: String(own.metadata?.name || '') };
  return {
    problems: [
      `paramKind ${apiVersion}/${kind}: parameters must be one of this bundle's CustomResourceDefinitions or a ConfigMap in the tool's own namespace (a policy's messages can show parameter values)`,
    ],
  };
}

function checkPolicy(doc: Obj, ctx: Context): Pick<AdmissionObject, 'problems' | 'checks' | 'crds'> {
  const { problems, checks, crds } = checkRules(doc.spec?.matchConstraints?.resourceRules, 'matchConstraints.resourceRules', ctx);
  const param = checkParamKind(doc.spec?.paramKind, ctx);
  problems.push(...param.problems);
  if (param.crd) crds.push(param.crd);
  return { problems, checks, crds };
}

function checkBinding(doc: Obj, ctx: Context): Pick<AdmissionObject, 'problems' | 'checks' | 'via' | 'crds'> {
  const problems: string[] = [];
  const policyName = String(doc.spec?.policyName || '');
  const policy = ctx.policies.get(policyName);
  if (!policy) {
    problems.push(`policyName ${policyName || '(unset)'} is not a ValidatingAdmissionPolicy in this bundle; a binding may bind only the bundle's own policies`);
  }
  const ref = doc.spec?.paramRef;
  if (ref && typeof ref === 'object') {
    const ns = String(ref.namespace || '');
    const paramKind = policy?.spec?.paramKind;
    if (ns && !ctx.own.has(ns)) {
      problems.push(`paramRef.namespace ${ns} is not a namespace this bundle creates; keep the parameters in the tool's own namespace`);
    } else if (!ns && paramKind?.apiVersion === 'v1' && paramKind?.kind === 'ConfigMap') {
      problems.push("paramRef has no namespace, so the ConfigMap parameters would be read from each request's namespace; set paramRef.namespace to the tool's own namespace");
    }
  }
  const of = policy ? checkPolicy(policy, ctx) : undefined;
  return {
    problems,
    checks: of?.checks || [],
    crds: of?.crds || [],
    via: policy ? `ValidatingAdmissionPolicy ${policyName}` : undefined,
  };
}

/** Every admission object in `docs` (parsed manifests), with what it checks and what breaks the rule. */
export function checkAdmission(docs: Obj[]): AdmissionObject[] {
  const admission = docs.filter((d) => ADMISSION_KINDS.includes(String(d?.kind)));
  if (!admission.length) return [];
  const ctx = context(docs);
  return admission.map((doc) => {
    const kind = String(doc.kind);
    const name = String(doc.metadata?.name || '');
    const result: Pick<AdmissionObject, 'problems' | 'checks' | 'via' | 'crds'> =
      kind === 'ValidatingAdmissionPolicy'
        ? checkPolicy(doc, ctx)
        : kind === 'ValidatingAdmissionPolicyBinding'
          ? checkBinding(doc, ctx)
          : checkWebhooks(doc, ctx);
    const problems = [...result.problems];
    if ((ADMISSION_PACK_NAMES as readonly string[]).includes(name)) {
      problems.unshift(`the name ${name} belongs to the storefront's admission policy pack; give the object a name of its own`);
    }
    return {
      object: `${kind}/${name || '(unnamed)'}`,
      kind,
      checks: Array.from(new Set(result.checks)),
      crds: Array.from(new Set(result.crds)),
      via: result.via,
      problems: Array.from(new Set(problems)),
    };
  });
}

/** The bundle's CRDs with a conversion webhook, checked like a webhook's Service (no url, ClusterIP with a selector...). */
export function checkConversionWebhooks(docs: Obj[]): ConversionWebhook[] {
  const crds = docs.filter((d) => d?.kind === 'CustomResourceDefinition' && (d.spec?.conversion?.strategy === 'Webhook' || d.spec?.conversion?.webhook));
  if (!crds.length) return [];
  const ctx = context(docs);
  return crds.map((d) => {
    const name = String(d.metadata?.name || '');
    const client = checkClientConfig(d.spec?.conversion?.webhook?.clientConfig, 'conversion webhook', ctx, 'its resources');
    return { object: `CustomResourceDefinition/${name || '(unnamed)'}`, crd: name, via: client.via, problems: client.problems };
  });
}

/** The rule's violations in `docs`, one line each (`Kind/name: what to change`); empty when every admission object and conversion webhook passes. */
export function admissionProblems(docs: Obj[]): string[] {
  return [...checkAdmission(docs), ...checkConversionWebhooks(docs)].flatMap((o) => o.problems.map((p) => `${o.object}: ${p}`));
}

/**
 * The bundle CRDs (metadata.name) its admission objects check or take parameters from, and
 * those with a conversion webhook: each must be the tool's on the cluster (absent, or
 * labelled for the tool), or the tool would check, or convert, resources it doesn't own.
 */
export function admissionTargetCrds(docs: Obj[]): string[] {
  const names = [...checkAdmission(docs).flatMap((o) => o.crds), ...checkConversionWebhooks(docs).map((c) => c.crd)];
  return Array.from(new Set(names.filter(Boolean))).sort();
}
