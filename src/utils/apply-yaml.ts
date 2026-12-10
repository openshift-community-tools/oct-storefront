import { loadAll, dump } from 'js-yaml';
import {
  k8sCreate,
  k8sDelete,
  k8sGet,
  k8sUpdate,
  K8sModel,
  K8sResourceCommon,
} from '@openshift-console/dynamic-plugin-sdk';
import { ADMISSION_KINDS, admissionProblems, INJECT_CABUNDLE_ANNOTATION, WEBHOOK_KINDS } from './admission';
import { crdOwnershipProblems, CrdState, PART_OF_LABEL, preLabelCrdsOf, reservedCrdProblems } from './crd-rules';
import { CustomResourceDefinitionModel, modelForKind, NamespaceModel } from './k8s-models';

/** Optional PVC annotation: suggested StorageClass. Empty = cluster default. Add UI can override. Never a lab class name in YAML. */
export const PVC_STORAGE_CLASS_ANNOTATION = 'communitytools.io/storage-class';

export type PvcSummary = { name: string; size: string };

export type ApplyYamlOpts = {
  /**
   * Applied to every PersistentVolumeClaim in the bundle.
   * `undefined` leaves YAML/annotation as-is.
   * `''` omits spec.storageClassName so the cluster default StorageClass is used.
   */
  storageClassName?: string;
  /** Catalog id stamped on created objects as `communitytools.io/extension`. */
  extensionId?: string;
  /**
   * Existing CustomResourceDefinitions without the ownership label this apply may adopt:
   * those the review screen listed (PreparedInstall.adoptCrds). Only names PRE_LABEL_CRDS
   * lists for `extensionId` count, whatever the caller passes. Every other existing CRD must
   * be labelled for the tool.
   */
  adoptCrds?: string[];
};

/**
 * Label naming the catalog tool that created an object. A Namespace gets it only when
 * the storefront creates it: an existing Namespace is never changed (it is not converged).
 */
export const EXTENSION_LABEL = 'communitytools.io/extension';

const LABEL_VALUE = /^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;

/**
 * A valid label value for a tool id. Catalog ids already are; an external tool's
 * name may not be (spaces, over 63 characters), and an invalid label would make
 * every create fail. Such names are made valid ("My Tool!" → "My-Tool"); '' when
 * nothing usable is left.
 */
export function extensionLabelValue(id: string): string {
  if (LABEL_VALUE.test(id)) return id;
  return id
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .slice(0, 63)
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
}

/** `doc` with the extension label added (a copy); unchanged without an id. */
export function withExtensionLabel(doc: K8sResourceCommon, extensionId: string | undefined): K8sResourceCommon {
  const value = extensionId ? extensionLabelValue(extensionId) : '';
  if (!value) return doc;
  return {
    ...doc,
    metadata: { ...doc.metadata, labels: { ...(doc.metadata?.labels || {}), [EXTENSION_LABEL]: value } },
  };
}

type PvcDoc = K8sResourceCommon & {
  spec?: {
    storageClassName?: string;
    accessModes?: string[];
    resources?: { requests?: { storage?: string } };
  };
};

/**
 * Create PVCs before Deployments so pods that mount them can schedule, and admission
 * objects after the Deployments and Services their webhooks call (they check only the
 * bundle's own CRDs, so nothing the bundle creates goes through them).
 */
const APPLY_KIND_ORDER: Record<string, number> = {
  CustomResourceDefinition: -10,
  Namespace: 0,
  ServiceAccount: 10,
  Secret: 20,
  ConfigMap: 30,
  ClusterRole: 40,
  Role: 50,
  ClusterRoleBinding: 60,
  RoleBinding: 70,
  PersistentVolumeClaim: 80,
  Service: 90,
  Route: 100,
  NetworkPolicy: 105,
  Deployment: 110,
  ValidatingAdmissionPolicy: 112,
  ValidatingAdmissionPolicyBinding: 113,
  ValidatingWebhookConfiguration: 114,
  MutatingWebhookConfiguration: 115,
  ConsolePlugin: 120,
};

export function splitYamlDocs(raw: string): K8sResourceCommon[] {
  const docs = loadAll(raw || '');
  return docs.filter((d) => d && typeof d === 'object' && (d as K8sResourceCommon).kind) as K8sResourceCommon[];
}

export function yamlHasPersistentVolumeClaim(raw: string): boolean {
  return splitYamlDocs(raw).some((d) => d.kind === 'PersistentVolumeClaim');
}

export function pvcSummariesFromYaml(raw: string): PvcSummary[] {
  return splitYamlDocs(raw)
    .filter((d) => d.kind === 'PersistentVolumeClaim')
    .map((d) => {
      const spec = (d as PvcDoc).spec;
      return {
        name: d.metadata?.name || 'pvc',
        size: spec?.resources?.requests?.storage || '',
      };
    });
}

/** Suggested StorageClass from a PVC annotation. Empty string means cluster default. */
export function suggestedStorageClassFromYaml(raw: string): string | undefined {
  for (const d of splitYamlDocs(raw)) {
    if (d.kind !== 'PersistentVolumeClaim') continue;
    const ann = d.metadata?.annotations?.[PVC_STORAGE_CLASS_ANNOTATION];
    if (ann !== undefined) return ann;
  }
  return undefined;
}

function withPvcStorageClass(doc: K8sResourceCommon, storageClassName: string | undefined): K8sResourceCommon {
  if (doc.kind !== 'PersistentVolumeClaim') return doc;
  const pvc = doc as PvcDoc;
  const spec = { ...(pvc.spec || {}) };
  const annotated = pvc.metadata?.annotations?.[PVC_STORAGE_CLASS_ANNOTATION];
  const chosen = storageClassName !== undefined ? storageClassName : annotated;
  if (chosen === undefined) return doc;
  if (chosen === '') {
    delete spec.storageClassName;
  } else {
    spec.storageClassName = chosen;
  }
  return { ...pvc, spec } as PvcDoc;
}

function sortDocsForApply(docs: K8sResourceCommon[]): K8sResourceCommon[] {
  return [...docs].sort((a, b) => {
    const ao = APPLY_KIND_ORDER[a.kind || ''] ?? 85;
    const bo = APPLY_KIND_ORDER[b.kind || ''] ?? 85;
    if (ao !== bo) return ao - bo;
    return (a.metadata?.name || '').localeCompare(b.metadata?.name || '');
  });
}

/**
 * Kinds in `docs` that this storefront cannot apply (not in KIND_MODELS).
 * Checked for the whole bundle before anything is created, so an install
 * either applies completely or does not start: a newer catalog row with a kind
 * this storefront doesn't know must not leave half the objects behind.
 */
export function unnamedDocs(docs: K8sResourceCommon[]): string[] {
  return docs
    .filter((d) => !d.metadata?.name || !String(d.metadata.name).trim())
    .map((d) => `${d.kind || 'Unknown'}${d.metadata?.generateName ? ` (generateName ${d.metadata.generateName})` : ''}`);
}

export function unsupportedKinds(docs: K8sResourceCommon[]): string[] {
  const missing = docs
    .filter((d) => !modelForKind(d.kind || ''))
    .map((d) => `${d.kind || 'Unknown'} (${d.metadata?.name || '(unnamed)'})`);
  return Array.from(new Set(missing));
}

/**
 * Namespaces that namespaced objects in `docs` need but that neither the bundle
 * creates nor the cluster has (for example a Role in openshift-storage on a cluster
 * without ODF). Checked before anything is applied, so a bundle that can't work on
 * this cluster fails cleanly instead of leaving half its objects behind.
 */
export async function missingNamespaces(
  docs: K8sResourceCommon[],
  exists: (ns: string) => Promise<boolean> = namespaceExists,
): Promise<string[]> {
  const created = new Set(docs.filter((d) => d.kind === 'Namespace').map((d) => d.metadata?.name || ''));
  const needed = new Set<string>();
  for (const d of docs) {
    const ns = d.metadata?.namespace;
    if (ns && !created.has(ns) && modelForKind(d.kind || '')?.namespaced) needed.add(ns);
  }
  const missing: string[] = [];
  for (const ns of Array.from(needed).sort()) {
    if (!(await exists(ns))) missing.push(ns);
  }
  return missing;
}

async function namespaceExists(ns: string): Promise<boolean> {
  try {
    await k8sGet({ model: NamespaceModel, name: ns });
    return true;
  } catch (e) {
    const err = e as { json?: { code?: number }; code?: number };
    // Only "not found" means missing; forbidden or other errors let the apply try (and report) as before.
    return !(err?.json?.code === 404 || err?.code === 404);
  }
}

function alreadyExists(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const obj = err as { json?: { reason?: string; code?: number }; message?: string };
  return (
    obj.json?.reason === 'AlreadyExists' ||
    obj.json?.code === 409 ||
    /already exists/i.test(msg)
  );
}

export async function applyYaml(raw: string, opts: ApplyYamlOpts = {}): Promise<string[]> {
  let docs = splitYamlDocs(raw);
  if (docs.length === 0) {
    throw new Error('No Kubernetes documents found in YAML.');
  }
  docs = sortDocsForApply(
    docs.map((d) => withAppliedResources(withExtensionLabel(withPvcStorageClass(d, opts.storageClassName), opts.extensionId))),
  );
  const unsupported = unsupportedKinds(docs);
  if (unsupported.length > 0) {
    throw new Error(
      `Unsupported kind ${unsupported.join(', ')}. Nothing was applied. Include it in the storefront kind map or use a supported plugin manifest.`,
    );
  }
  // Admission objects may check only the bundle's own CRDs, through its own Services.
  const admission = admissionProblems(docs);
  if (admission.length > 0) {
    throw new Error(
      `This bundle's admission objects may check only its own CustomResourceDefinitions: ${admission.join('; ')}. Nothing was applied.`,
    );
  }
  // A CRD in a reserved group would redefine an API Kubernetes, OpenShift or an operator owns.
  const reserved = reservedCrdProblems(docs);
  if (reserved.length > 0) {
    throw new Error(`${reserved.join('; ')}. Nothing was applied.`);
  }
  const unnamed = unnamedDocs(docs);
  if (unnamed.length > 0) {
    throw new Error(
      `${unnamed.join(', ')} has no metadata.name (generateName is not supported). Every object needs a fixed name. Nothing was applied.`,
    );
  }
  const missing = await missingNamespaces(docs);
  if (missing.length > 0) {
    throw new Error(
      `Namespace ${missing.join(', ')} does not exist on this cluster, and this bundle puts objects there (it may need an operator, such as ODF, installed first). Nothing was applied.`,
    );
  }
  const mine = opts.extensionId ? extensionLabelValue(opts.extensionId) : '';
  // Structural: the exception covers only what PRE_LABEL_CRDS names for this tool id.
  const allowed = preLabelCrdsOf(opts.extensionId || '');
  const adopt = await refuseForeignCrds(docs, mine, (opts.adoptCrds || []).filter((n) => allowed.includes(n)));
  await refuseSelectorChanges(docs);
  const log: string[] = [];
  const created: { model: K8sModel; obj: K8sResourceCommon }[] = [];
  const converged: string[] = [];
  for (const doc of docs) {
    const kind = doc.kind || 'Unknown';
    const name = doc.metadata?.name || '(unnamed)';
    const model = modelForKind(kind) as K8sModel;
    try {
      const obj = (await k8sCreate({ model, data: doc })) as K8sResourceCommon;
      created.push({ model, obj: obj?.metadata?.name ? obj : doc });
      log.push(`created ${kind}/${name}`);
    } catch (e) {
      if (alreadyExists(e)) {
        let updated = false;
        try {
          if (CONVERGE_KINDS.has(kind)) updated = await convergeExisting(model, doc, log, adopt);
        } catch (e2) {
          throw await rolledBack(e2, `Updating the existing ${kind}/${name}`, created, converged);
        }
        if (updated) converged.push(`${kind}/${name}`);
        log.push(`${updated ? 'updated' : 'exists'} ${kind}/${name}`);
      } else {
        throw await rolledBack(e, `Creating ${kind}/${name}`, created, converged);
      }
    }
  }
  return log;
}

/**
 * A create or update failed part-way through a bundle (for example an admission
 * policy denied it). Delete what THIS attempt created, newest first, so the
 * install doesn't stay half-applied. Objects that already existed are never
 * deleted. Once an existing object was updated, nothing is deleted: the updated
 * objects may need the new ones (a Deployment that now mounts a new ConfigMap),
 * and running the update again finishes it. Returns the error to throw, with
 * what was undone (or left in place) appended.
 */
async function rolledBack(
  err: unknown,
  failed: string,
  created: { model: K8sModel; obj: K8sResourceCommon }[],
  converged: string[] = [],
): Promise<Error> {
  const why = err instanceof Error ? err.message : String(err);
  const fail = (note: string) => Object.assign(new Error(`${failed} failed: ${why} ${note}`), { cause: err });
  if (converged.length) {
    const kept = created.map(({ obj }) => `${obj.kind}/${obj.metadata?.name || '(unnamed)'}`);
    return fail(
      `Already updated to this version (not reverted): ${converged.join(', ')}.` +
        (kept.length ? ` Created by this update and left in place, since the updated objects may need them: ${kept.join(', ')}.` : '') +
        ' Fix the cause and run the update again to finish it.',
    );
  }
  const left: string[] = [];
  for (const { model, obj } of [...created].reverse()) {
    const label = `${obj.kind}/${obj.metadata?.name || '(unnamed)'}`;
    // Never delete without a name: the SDK would build the collection URL and
    // Kubernetes would delete every object of that kind (deletecollection).
    if (!obj.metadata?.name) {
      left.push(label);
      continue;
    }
    const uid = obj.metadata.uid;
    try {
      await k8sDelete({
        model,
        resource: obj,
        // Only the exact object this attempt created, never a same-named replacement.
        json: uid ? { kind: 'DeleteOptions', apiVersion: 'v1', preconditions: { uid } } : undefined,
      });
    } catch (e) {
      const gone = (e as { json?: { code?: number } })?.json?.code === 404;
      if (!gone) left.push(label);
    }
  }
  let note: string;
  if (created.length === 0) note = 'Nothing was created.';
  else if (left.length === 0) note = `The ${created.length} object(s) this install had created were removed again.`;
  else note = `Could not remove ${left.join(', ')}; delete them by hand before retrying.`;
  const namespaces = created
    .filter(({ obj }) => obj.kind === 'Namespace' && obj.metadata?.name && !left.includes(`Namespace/${obj.metadata.name}`))
    .map(({ obj }) => obj.metadata!.name!);
  if (namespaces.length) {
    note += ` Namespace ${namespaces.join(', ')} takes a moment to finish deleting: retry once \`oc get namespace ${namespaces[0]}\` no longer finds it.`;
  }
  return fail(note);
}

/**
 * Deployment annotation naming the env vars whose cluster values survive an
 * Add/Update ("NAME1,NAME2"): the settings a tool lets admins tune. Every other
 * env var comes from the bundle.
 */
export const PRESERVE_ENV_ANNOTATION = 'communitytools.io/preserve-env';

/**
 * Deployment annotation the storefront writes: each container's resources as it
 * applied them (JSON, by container name). An update keeps the cluster's resources
 * only when they differ from these (an admin changed them).
 */
export const APPLIED_RESOURCES_ANNOTATION = 'communitytools.io/applied-resources';

/** `doc` with APPLIED_RESOURCES_ANNOTATION set when it is a Deployment (a copy). */
function withAppliedResources(doc: K8sResourceCommon): K8sResourceCommon {
  if (doc.kind !== 'Deployment') return doc;
  const pod = (doc as Obj & { spec?: DeploymentSpec }).spec?.template?.spec;
  const applied: Record<string, unknown> = {};
  for (const c of [...(pod?.containers || []), ...(pod?.initContainers || [])]) {
    if (c.name) applied[c.name] = c.resources || {};
  }
  return {
    ...doc,
    metadata: { ...doc.metadata, annotations: { ...(doc.metadata?.annotations || {}), [APPLIED_RESOURCES_ANNOTATION]: JSON.stringify(applied) } },
  };
}

/** What APPLIED_RESOURCES_ANNOTATION on a live Deployment records; undefined without one. */
function appliedResources(live: Obj & K8sResourceCommon): Record<string, unknown> | undefined {
  const raw = live.metadata?.annotations?.[APPLIED_RESOURCES_ANNOTATION];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Kinds an Add/Update converges to the bundle when they already exist: the
 * bundle wins for the objects a tool owns, so an upgraded tool runs with this
 * version's CRDs, RBAC, pod template, Services, Routes, NetworkPolicies and
 * admission objects.
 * keepClusterState lists the little cluster state that is kept. Namespaces,
 * Secrets and PVCs are never touched: they hold data or are shared.
 */
const CONVERGE_KINDS = new Set([
  'CustomResourceDefinition',
  'ClusterRole',
  'Role',
  'ClusterRoleBinding',
  'RoleBinding',
  'ConsolePlugin',
  'ServiceAccount',
  'ConfigMap',
  'Service',
  'Route',
  'NetworkPolicy',
  'Deployment',
  'MutatingWebhookConfiguration',
  'ValidatingWebhookConfiguration',
  'ValidatingAdmissionPolicy',
  'ValidatingAdmissionPolicyBinding',
]);

/** Whether an Add/Update changes an object of this kind that already exists. */
export function updatesExisting(kind: string): boolean {
  return CONVERGE_KINDS.has(kind);
}

/**
 * Never change an existing object labelled for another tool, nor an existing admission
 * object or CustomResourceDefinition that isn't this tool's (labelled or not): replacing a
 * platform webhook configuration or the admission pack's binding would switch its checks
 * off, and replacing a CRD would redefine an API for every client. The one exception is a
 * CRD in `adopt` (refuseForeignCrds: listed on the review screen and in PRE_LABEL_CRDS), and
 * only the very object the preflight read: same uid, same part-of label. prepareInstall's
 * preflight and refuseForeignCrds already refuse such installs; this re-checks at write time
 * (an object created, or replaced, in between).
 */
function refuseOtherToolsObject(doc: K8sResourceCommon, live: K8sResourceCommon, adopt: ReadonlyMap<string, AdoptedCrd>): void {
  const mine = doc.metadata?.labels?.[EXTENSION_LABEL];
  const owner = live?.metadata?.labels?.[EXTENSION_LABEL];
  const crd = doc.kind === 'CustomResourceDefinition';
  if (crd && !mine) {
    throw new Error(`it already exists, and without a tool id it can't be shown to be this tool's; it was not changed.`);
  }
  if (crd && !owner) {
    const seen = adopt.get(doc.metadata?.name || '');
    if (!seen) {
      throw new Error(`it already exists and isn't this tool's (no ${EXTENSION_LABEL} label), and a tool never redefines a CustomResourceDefinition it didn't install; it was not changed.`);
    }
    if (!seen.uid || live?.metadata?.uid !== seen.uid || live?.metadata?.labels?.[PART_OF_LABEL] !== seen.partOf) {
      throw new Error('it changed since the review read it (another object of that name, or other labels), so it was not adopted or changed; run the update again to review it.');
    }
  }
  if (!mine) return;
  if (owner && owner !== mine) {
    throw new Error(`it belongs to another tool (${EXTENSION_LABEL}: ${owner}) and was not changed.`);
  }
  if (!owner && ADMISSION_KINDS.includes(doc.kind || '')) {
    throw new Error(`it already exists and isn't this tool's (no ${EXTENSION_LABEL} label), and a tool never takes over an existing admission object; it was not changed.`);
  }
}

/** Waits before each retry of a write that conflicted with someone else's (409). */
export const RETRY_BACKOFF_MS = [200, 400, 800];

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Read an existing object, re-check its owner and converge it to the bundle. A 409
 * (it changed in between, for example a status write during a rollout) reads it
 * again and retries, with RETRY_BACKOFF_MS.
 */
async function convergeExisting(model: K8sModel, doc: K8sResourceCommon, log: string[], adopt: ReadonlyMap<string, AdoptedCrd>): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    const live = (await k8sGet({ model, name: doc.metadata?.name, ns: doc.metadata?.namespace })) as Obj & K8sResourceCommon;
    refuseOtherToolsObject(doc, live, adopt);
    try {
      return await convergeToBundle(model, doc, live, log);
    } catch (e) {
      if ((e as { json?: { code?: number } })?.json?.code !== 409) throw e;
      if (attempt >= RETRY_BACKOFF_MS.length) throw new Error('the object changed while updating; run the update again.');
      await sleep(RETRY_BACKOFF_MS[attempt]);
    }
  }
}

/**
 * Before the first write: every CRD of the bundle that already exists must be this tool's,
 * labelled for it (crdOwnershipProblems in crd-rules.ts, the rule prepareInstall shows on the
 * review screen). Otherwise a bundle could copy a CRD another tool or an operator installed
 * and replace its schema, or check (or convert) its resources. A CRD that can't be read is
 * refused too: it can't be shown to be the tool's. `adoptCrds` are the unlabelled CRDs the
 * review showed as adopted (already limited to PRE_LABEL_CRDS); returns those the cluster's
 * copies still allow, with the uid and part-of label read here, for the write-time check
 * (refuseOtherToolsObject).
 */
async function refuseForeignCrds(docs: K8sResourceCommon[], mine: string, adoptCrds: string[]): Promise<ReadonlyMap<string, AdoptedCrd>> {
  const states = new Map<string, CrdState>();
  for (const doc of docs) {
    const name = doc.kind === 'CustomResourceDefinition' ? doc.metadata?.name : undefined;
    if (!name || states.has(name)) continue;
    try {
      states.set(name, { live: (await k8sGet({ model: CustomResourceDefinitionModel, name })) as Obj });
    } catch (e) {
      const err = e as { json?: { code?: number }; code?: number };
      states.set(name, err?.json?.code === 404 || err?.code === 404 ? {} : { error: e instanceof Error ? e.message : String(e) });
    }
  }
  const { problems, adopted } = crdOwnershipProblems(docs as Obj[], states, { mine, adoptable: adoptCrds });
  if (problems.length > 0) throw new Error(`${problems.join(' ')} Nothing was applied.`);
  return new Map(
    adopted.map((name) => {
      const meta = (states.get(name)?.live?.metadata || {}) as { uid?: string; labels?: Record<string, string> };
      return [name, { uid: meta.uid || '', partOf: meta.labels?.[PART_OF_LABEL] || '' }];
    }),
  );
}

/** An unlabelled CRD the preflight let this apply adopt, as it read it. */
type AdoptedCrd = { uid: string; partOf: string };

/** Why a Deployment can't be updated to `doc` (its immutable selector changed), or ''. */
function selectorChange(doc: K8sResourceCommon, live: Obj & K8sResourceCommon): string {
  const want = (doc as Obj & { spec?: DeploymentSpec }).spec?.selector;
  const have = (live.spec as DeploymentSpec | undefined)?.selector;
  if (!want || !have || sameJson(want, have)) return '';
  const { name, namespace } = doc.metadata || {};
  return `its spec.selector ${JSON.stringify(have)} differs from this version's ${JSON.stringify(want)}, and Kubernetes doesn't allow changing it. Delete the Deployment (oc delete deployment ${name} -n ${namespace}) and run the update again; it is then created from this version.`;
}

/**
 * Refuse the update before the first write when an existing Deployment's selector
 * changed, so that can't stop it half-way. Deployments that don't exist yet, or
 * can't be read, are left to the apply.
 */
async function refuseSelectorChanges(docs: K8sResourceCommon[]): Promise<void> {
  for (const doc of docs) {
    if (doc.kind !== 'Deployment') continue;
    let live: Obj & K8sResourceCommon;
    try {
      live = (await k8sGet({ model: modelForKind('Deployment') as K8sModel, name: doc.metadata?.name, ns: doc.metadata?.namespace })) as Obj &
        K8sResourceCommon;
    } catch {
      continue;
    }
    const why = live ? selectorChange(doc, live) : '';
    if (why) throw new Error(`Updating the existing Deployment/${doc.metadata?.name} failed: ${why} Nothing was applied.`);
  }
}

const NON_SPEC_KEYS = new Set(['apiVersion', 'kind', 'metadata', 'status']);

type Obj = Record<string, unknown>;

/** JSON with sorted keys, so objects compare equal whatever their key order. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  const out: Obj = {};
  for (const k of Object.keys(value as Obj).sort()) out[k] = canonical((value as Obj)[k]);
  return out;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Converge `existing` (the object on the cluster) to the bundle's `doc`; true when it changed. */
async function convergeToBundle(model: K8sModel, doc: K8sResourceCommon, existing: Obj & K8sResourceCommon, log: string[]): Promise<boolean> {
  const name = doc.metadata?.name;
  const ns = doc.metadata?.namespace;
  // A copy: keepClusterState edits it.
  const want = JSON.parse(JSON.stringify(doc)) as Obj & K8sResourceCommon;
  // roleRef is immutable; a changed one needs delete + create, which is not
  // something to do silently during an upgrade.
  if (want.roleRef && !sameJson(want.roleRef, existing.roleRef)) {
    log.push(`skipped ${doc.kind}/${name}: roleRef differs from the installed one`);
    return false;
  }
  // Also immutable (checked before the first write too), and the update would fail with a raw API error.
  const changed = doc.kind === 'Deployment' ? selectorChange(doc, existing) : '';
  if (changed) throw new Error(changed);
  const next: Obj = { ...existing };
  for (const key of Object.keys(want)) {
    if (!NON_SPEC_KEYS.has(key)) next[key] = want[key];
  }
  const metadata: Obj = { ...existing.metadata };
  for (const key of ['labels', 'annotations'] as const) {
    const add = doc.metadata?.[key];
    if (add && Object.keys(add).length) metadata[key] = { ...(existing.metadata?.[key] || {}), ...add };
  }
  next.metadata = metadata;
  keepClusterState(doc.kind || '', next, existing, preserveEnvNames(doc), doc);
  if (sameJson(next, existing)) return false;
  // Full update with the fetched resourceVersion: a concurrent change fails (409) instead of being lost.
  const out = (await k8sUpdate({ model, data: next as K8sResourceCommon, name, ns })) as K8sResourceCommon | undefined;
  // The API server skips a write that changes nothing (after defaulting) and returns the same resourceVersion.
  const before = existing.metadata?.resourceVersion;
  return !before || out?.metadata?.resourceVersion !== before;
}

type EnvVar = { name?: string; value?: string; valueFrom?: unknown };
type Container = {
  name?: string;
  resources?: Record<string, unknown>;
  env?: EnvVar[];
  envFrom?: unknown[];
  volumeMounts?: { name?: string; mountPath?: string }[];
};
type PodSpec = {
  containers?: Container[];
  initContainers?: Container[];
  volumes?: { name?: string }[];
} & { [K in (typeof POD_SCHEDULING_KEYS)[number]]?: unknown };
type DeploymentSpec = { replicas?: number; selector?: unknown; template?: { spec?: PodSpec } };
type ServicePort = { port?: number; protocol?: string; nodePort?: number };
type ServiceSpec = {
  type?: string;
  clusterIP?: string;
  clusterIPs?: string[];
  ipFamilies?: string[];
  ipFamilyPolicy?: string;
  ports?: ServicePort[];
};
type CrdVersion = { name?: string; served?: boolean; storage?: boolean };
type CrdLike = {
  spec?: { versions?: CrdVersion[]; conversion?: { webhook?: { clientConfig?: { caBundle?: string } } } };
  status?: { storedVersions?: string[] };
};

function preserveEnvNames(doc: K8sResourceCommon): string[] {
  return (doc.metadata?.annotations?.[PRESERVE_ENV_ANNOTATION] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The preserve list: cluster state kept when an existing object converges to
 * the bundle. `next` already holds the bundle's fields (copies); `live` is the
 * object on the cluster.
 *  - Deployment: `spec.replicas`; each container's `resources` (matched by
 *    name) when an admin changed them, i.e. they differ from what
 *    APPLIED_RESOURCES_ANNOTATION recorded (without a record, any non-empty
 *    ones, recorded as written so the next release's land); env vars and
 *    envFrom entries only the cluster has (an admin's, such as HTTP_PROXY);
 *    the env vars named in PRESERVE_ENV_ANNOTATION, as the cluster has them;
 *    volumes and volumeMounts the bundle doesn't define (by name; a mount also
 *    not at a path the bundle uses), such as a trusted CA bundle; and the pod's
 *    nodeSelector, tolerations, affinity, priorityClassName and
 *    topologySpreadConstraints when the bundle sets none. Every other env var
 *    the bundle defines takes the bundle's value.
 *  - Service: what the cluster allocated and can't change (clusterIP(s), IP
 *    families and their policy unless the bundle sets one) and node ports. The
 *    API server keeps most of these on update by itself; setting them here is
 *    harmless and keeps the update independent of that.
 *  - Route: `spec.host` when the bundle sets none (the router generated it), and
 *    `spec.tls` when the bundle sets none (an admin or cert-manager added it).
 *  - ServiceAccount: `secrets` and `imagePullSecrets` the cluster added.
 *  - ConfigMap: keys the bundle doesn't define. Tools may keep runtime data in
 *    their ConfigMaps; only the keys the bundle ships are its to change.
 *  - CustomResourceDefinition: versions still in `status.storedVersions`
 *    (served, not storage) that the bundle dropped; the API server rejects
 *    removing them, and objects stored in them must stay readable.
 *    With INJECT_CABUNDLE_ANNOTATION "true" on the bundle's CRD, the conversion
 *    webhook's `clientConfig.caBundle` when the bundle sets none (as below).
 *  - Mutating/ValidatingWebhookConfiguration: when the bundle's object has
 *    INJECT_CABUNDLE_ANNOTATION "true", each webhook's `clientConfig.caBundle`
 *    the bundle doesn't set (matched by webhook name): OpenShift's service-ca
 *    injected it, and writing it empty would break the webhook until it injects
 *    it again.
 */
function keepClusterState(kind: string, next: Obj, live: Obj, preserveEnv: string[], bundle?: K8sResourceCommon): void {
  if (kind === 'Deployment') {
    const record = keepDeploymentState(next.spec as DeploymentSpec, live.spec as DeploymentSpec, preserveEnv, appliedResources(live as Obj & K8sResourceCommon));
    const meta = next.metadata as { annotations?: Record<string, string> };
    meta.annotations = { ...(meta.annotations || {}), [APPLIED_RESOURCES_ANNOTATION]: JSON.stringify(record) };
  } else if (kind === 'Service') keepServiceState(next.spec as ServiceSpec, live.spec as ServiceSpec);
  else if (kind === 'Route') {
    const spec = next.spec as { host?: string; tls?: unknown } | undefined;
    const have = live.spec as { host?: string; tls?: unknown } | undefined;
    if (spec && !spec.host && have?.host) spec.host = have.host;
    if (spec && !spec.tls && have?.tls) spec.tls = have.tls;
  } else if (kind === 'ServiceAccount') {
    for (const key of ['secrets', 'imagePullSecrets']) {
      const have = live[key] as { name?: string }[] | undefined;
      if (!Array.isArray(have) || have.length === 0) continue;
      const out = Array.isArray(next[key]) ? [...(next[key] as { name?: string }[])] : [];
      for (const ref of have) if (!out.some((r) => r?.name === ref?.name)) out.push(ref);
      next[key] = out;
    }
  } else if (kind === 'ConfigMap') {
    for (const key of ['data', 'binaryData']) {
      if (next[key] && typeof next[key] === 'object') next[key] = { ...((live[key] as Obj) || {}), ...(next[key] as Obj) };
    }
  } else if (kind === 'CustomResourceDefinition') {
    const versions = (next as CrdLike).spec?.versions;
    if (!Array.isArray(versions)) return;
    for (const stored of (live as CrdLike).status?.storedVersions || []) {
      if (versions.some((v) => v.name === stored)) continue;
      const old = (live as CrdLike).spec?.versions?.find((v) => v.name === stored);
      if (old) versions.push({ ...old, served: true, storage: false });
    }
    const cc = (next as CrdLike).spec?.conversion?.webhook?.clientConfig;
    const injected = (live as CrdLike).spec?.conversion?.webhook?.clientConfig?.caBundle;
    if (bundle?.metadata?.annotations?.[INJECT_CABUNDLE_ANNOTATION] === 'true' && cc && !cc.caBundle && injected) cc.caBundle = injected;
  } else if (WEBHOOK_KINDS.includes(kind) && bundle?.metadata?.annotations?.[INJECT_CABUNDLE_ANNOTATION] === 'true') {
    keepInjectedCaBundles(next as WebhookConfig, live as WebhookConfig);
  }
}

type WebhookConfig = { webhooks?: Array<{ name?: string; clientConfig?: { caBundle?: string } }> };

/** Each webhook's caBundle from the cluster, where the bundle's webhook of the same name sets none. */
function keepInjectedCaBundles(next: WebhookConfig, live: WebhookConfig): void {
  if (!Array.isArray(next.webhooks) || !Array.isArray(live.webhooks)) return;
  for (const w of next.webhooks) {
    const cc = w?.clientConfig;
    if (!cc || typeof cc !== 'object' || cc.caBundle) continue;
    const injected = live.webhooks.find((x) => x?.name === w.name)?.clientConfig?.caBundle;
    if (injected) cc.caBundle = injected;
  }
}

function hasResources(r?: Record<string, unknown>): boolean {
  return Boolean(r && Object.values(r).some((v) => v && typeof v === 'object' && Object.keys(v).length > 0));
}

/** Pod settings an admin may add (scheduling): kept when the bundle sets none. */
const POD_SCHEDULING_KEYS = ['nodeSelector', 'tolerations', 'affinity', 'priorityClassName', 'topologySpreadConstraints'] as const;

/** `want` plus the entries of `have` that `isNew` accepts (cluster-only ones); undefined when both are empty. */
function withClusterOnly<T>(want: T[] | undefined, have: T[] | undefined, isNew: (x: T, want: T[]) => boolean): T[] | undefined {
  const out = [...(want || [])];
  for (const x of have || []) if (isNew(x, out)) out.push(x);
  return out.length ? out : want;
}

/**
 * Keeps the cluster state listed at keepClusterState in `spec` (the bundle's copy).
 * Returns what APPLIED_RESOURCES_ANNOTATION records: the bundle's resources for
 * containers the old record knew (so an admin's change stays one), and the
 * resources written for the others.
 */
function keepDeploymentState(
  spec: DeploymentSpec | undefined,
  live: DeploymentSpec | undefined,
  preserveEnv: string[],
  applied: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  const pod = spec?.template?.spec;
  const livePod = live?.template?.spec;
  if (spec && live && live.replicas !== undefined) spec.replicas = live.replicas;
  if (pod && livePod) {
    for (const key of POD_SCHEDULING_KEYS) if (pod[key] === undefined && livePod[key] !== undefined) pod[key] = livePod[key] as never;
    pod.volumes = withClusterOnly(pod.volumes, livePod.volumes, (v, want) => !want.some((x) => x.name === v.name));
  }
  for (const list of ['containers', 'initContainers'] as const) {
    for (const c of pod?.[list] || []) {
      const name = c.name || '';
      const bundled = c.resources || {};
      const have = livePod?.[list]?.find((x) => x.name === c.name);
      if (have) {
        const known = Boolean(applied && name in applied);
        if (hasResources(have.resources) && !(known && sameResources(have.resources, applied![name]))) c.resources = have.resources;
        record[name] = known ? bundled : c.resources || {};
        const env = [...(c.env || [])];
        for (const e of have.env || []) {
          const i = env.findIndex((x) => x.name === e.name);
          if (i < 0) env.push(e);
          else if (preserveEnv.includes(e.name || '')) env[i] = e;
        }
        if (env.length) c.env = env;
        c.envFrom = withClusterOnly(c.envFrom, have.envFrom, (e, want) => !want.some((x) => sameJson(x, e)));
        c.volumeMounts = withClusterOnly(c.volumeMounts, have.volumeMounts, (m, want) =>
          !want.some((x) => x.name === m.name || x.mountPath === m.mountPath),
        );
      } else {
        record[name] = bundled;
      }
    }
  }
  return record;
}

/** Binary and decimal suffixes of Kubernetes quantities, as [multiplier, divisor]. */
const QUANTITY_SUFFIX: Record<string, [number, number]> = {
  '': [1, 1], m: [1, 1000], k: [1e3, 1], M: [1e6, 1], G: [1e9, 1], T: [1e12, 1], P: [1e15, 1], E: [1e18, 1],
  Ki: [2 ** 10, 1], Mi: [2 ** 20, 1], Gi: [2 ** 30, 1], Ti: [2 ** 40, 1], Pi: [2 ** 50, 1], Ei: [2 ** 60, 1],
};

/** A Kubernetes quantity as a number ("1" = 1 = "1000m", "1Gi" = "1024Mi"); anything else unchanged. */
function quantity(v: unknown): unknown {
  if (typeof v !== 'string' && typeof v !== 'number') return v;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:[eE]([+-]?\d+)|(Ki|Mi|Gi|Ti|Pi|Ei|m|k|M|G|T|P|E))?$/.exec(String(v).trim());
  if (!m) return v;
  const exp = Number(m[2] || 0);
  const [mul, div] = m[2] !== undefined ? (exp >= 0 ? [10 ** exp, 1] : [1, 10 ** -exp]) : QUANTITY_SUFFIX[m[3] || ''];
  return (Number(m[1]) * mul) / div;
}

/** Resources compared by value: the API server rewrites quantities ("1000m" → "1", 1 → "1"). */
function sameResources(a: unknown, b: unknown): boolean {
  const norm = (r: unknown) => {
    if (!r || typeof r !== 'object') return r;
    const out: Obj = { ...(r as Obj) };
    for (const key of ['limits', 'requests']) {
      const q = out[key];
      if (q && typeof q === 'object') out[key] = Object.fromEntries(Object.entries(q as Obj).map(([k, v]) => [k, quantity(v)]));
    }
    return out;
  };
  return sameJson(norm(a), norm(b));
}

function keepServiceState(spec: ServiceSpec | undefined, live: ServiceSpec | undefined): void {
  if (!spec || !live) return;
  if (live.clusterIP !== undefined) spec.clusterIP = live.clusterIP;
  if (live.clusterIPs !== undefined) spec.clusterIPs = live.clusterIPs;
  if (live.ipFamilies !== undefined) spec.ipFamilies = live.ipFamilies;
  if (spec.ipFamilyPolicy === undefined && live.ipFamilyPolicy !== undefined) spec.ipFamilyPolicy = live.ipFamilyPolicy;
  // Node ports only exist on these types; a bundle that makes the Service ClusterIP drops them.
  if (spec.type !== 'NodePort' && spec.type !== 'LoadBalancer') return;
  for (const p of spec.ports || []) {
    const old = live.ports?.find((x) => x.port === p.port && (x.protocol || 'TCP') === (p.protocol || 'TCP'));
    if (old?.nodePort && p.nodePort === undefined) p.nodePort = old.nodePort;
  }
}

/**
 * The manifests Add applies for a plugin-only tool with no manifest of its own and no
 * bundled file, catalog or external (resolveDeployYaml): the plugin's Namespace,
 * Deployment (container `plugin` running the row's image), Service, NetworkPolicy and
 * ConsolePlugin. Installed tools get a change here on their next Update or Change version,
 * which generates them again and converges the objects (convergeToBundle: the Deployment's
 * spec is these manifests', minus the preserve list).
 */
export function generatePluginManifests(opts: {
  consolePlugin: string;
  image: string;
  displayName: string;
  version?: string;
}): string {
  const name = opts.consolePlugin;
  const ns = name;
  const versionLabel = opts.version
    ? `\n    communitytools.io/extension-version: ${JSON.stringify(opts.version)}`
    : '';
  return `apiVersion: v1
kind: Namespace
metadata:
  name: ${ns}
  labels:
    app.kubernetes.io/part-of: ${name}
    app.kubernetes.io/managed-by: oct-storefront
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
  namespace: ${ns}
  labels:
    app: ${name}
    app.kubernetes.io/part-of: ${name}${versionLabel}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      # A plugin image serves static files only; it never calls the API. The root
      # filesystem stays writable: images of tools without their own manifests can
      # write anywhere, so a read-only root could break them (bundles that know their
      # image set readOnlyRootFilesystem themselves).
      automountServiceAccountToken: false
      containers:
        - name: plugin
          image: ${opts.image}
          ports:
            - containerPort: 9443
              protocol: TCP
          # Ready only once it serves what the console loads: <basePath>plugin-manifest.json
          # over HTTPS on 9443 (the ConsolePlugin below, basePath /), so every working plugin
          # passes. An image that doesn't serve it shows not Ready instead of Running/Ready,
          # and an update keeps the old pod until the new one serves. No liveness probe: the
          # image is unknown here, and restarting it can't fix one that doesn't serve, while
          # a slow response (the CPU limit is small) would turn into restarts.
          readinessProbe:
            httpGet:
              path: /plugin-manifest.json
              port: 9443
              scheme: HTTPS
            initialDelaySeconds: 3
            periodSeconds: 10
            timeoutSeconds: 3
          volumeMounts:
            - name: plugin-serving-cert
              readOnly: true
              mountPath: /var/serving-cert
          resources:
            requests:
              cpu: 10m
              memory: 50Mi
            limits:
              cpu: 100m
              memory: 128Mi
          securityContext:
            allowPrivilegeEscalation: false
            runAsNonRoot: true
            seccompProfile:
              type: RuntimeDefault
            capabilities:
              drop:
                - ALL
      volumes:
        - name: plugin-serving-cert
          secret:
            secretName: plugin-serving-cert
            defaultMode: 420
---
apiVersion: v1
kind: Service
metadata:
  name: ${name}
  namespace: ${ns}
  labels:
    app: ${name}
    app.kubernetes.io/part-of: ${name}
  annotations:
    service.beta.openshift.io/serving-cert-secret-name: plugin-serving-cert
spec:
  ports:
    - name: 9443-tcp
      protocol: TCP
      port: 9443
      targetPort: 9443
  selector:
    app: ${name}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: ${name}
  namespace: ${ns}
  labels:
    app.kubernetes.io/part-of: ${name}
spec:
  # Only the console loads the plugin's files.
  podSelector:
    matchLabels:
      app: ${name}
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: openshift-console
      ports:
        - protocol: TCP
          port: 9443
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata:
  name: ${name}
spec:
  displayName: ${JSON.stringify(opts.displayName)}
  backend:
    type: Service
    service:
      name: ${name}
      namespace: ${ns}
      port: 9443
      basePath: /
`;
}

/** Set the plugin Deployment's container image to the selected catalog version (combined tag). */
export function applyVersionImage(yaml: string, pluginName: string, image?: string): string {
  if (!image) return yaml;
  const docs = loadAll(yaml || '');
  for (const doc of docs) {
    if (!doc || typeof doc !== 'object') continue;
    const d = doc as Record<string, unknown>;
    if (d.kind !== 'Deployment') continue;
    const meta = d.metadata as Record<string, unknown> | undefined;
    if (meta?.name !== pluginName) continue;
    const spec = d.spec as Record<string, unknown> | undefined;
    const template = spec?.template as Record<string, unknown> | undefined;
    const podSpec = template?.spec as Record<string, unknown> | undefined;
    const containers = podSpec?.containers as Array<Record<string, unknown>> | undefined;
    if (!containers) continue;
    for (const c of containers) {
      if (c.name === 'plugin' || containers.length === 1) {
        c.image = image;
      }
    }
  }
  return docs
    .filter(Boolean)
    .map((d) => dump(d, { lineWidth: 120, noRefs: true }))
    .join('---\n');
}
