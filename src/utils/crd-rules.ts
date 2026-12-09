/**
 * CustomResourceDefinitions a bundle may ship, and the existing ones an install or update
 * may change. A CRD's schema is shared by every client of its API: replacing it can loosen
 * its validation, or prune fields from every stored object. So, one rule, enforced with this
 * code everywhere:
 *
 *  - No CRD in a reserved API group (RESERVED_API_GROUPS in admission.ts, the one list:
 *    Kubernetes', OpenShift's, the platform operators' and the storefront's), whether or not
 *    anything checks it. A community tool never legitimately redefines one of their APIs.
 *    Static, so it is checked everywhere a bundle is: by the apply engine before anything is
 *    applied (applyYaml) and the review (prepareInstall), by module CI and the catalog checks
 *    (checkModuleBundle in scripts/module-bundle.ts, used by scripts/check-module.ts and
 *    scripts/security-check.ts, which also checks every other bundle), and by the security
 *    profile (crd-reserved-group in security-profile.ts).
 *  - A bundle CRD that already exists on the cluster must be labelled for the tool
 *    (communitytools.io/extension, which the storefront sets on every CRD it creates): one
 *    labelled for another tool, or not labelled at all, is refused, for an installed tool too.
 *    The one exception is a CRD the storefront created before it labelled its objects
 *    (PRE_LABEL_CRDS, frozen): an installed catalog tool adopts it, shown on the review screen,
 *    never quietly, and applyYaml adopts only names on that list for its tool id, the very
 *    objects (uid) its preflight read. A CRD that can't be read is refused: it can't be shown
 *    to be the tool's. This needs the cluster, so prepareInstall and applyYaml check it
 *    (crdOwnershipProblems).
 *
 * The rule covers the CRDs the storefront applies. RBAC that lets a backend change CRDs at
 * runtime is rated, not refused: rbac-cluster-crd-write (privileged) in security-profile.ts.
 *
 * Pure module: no console SDK imports, so CI and unit tests use it outside the browser.
 */
import { admissionTargetCrds, reservedApiGroup } from './admission';

// Manifests are untyped YAML; narrow at the point of use.
type Obj = Record<string, any>;

/** EXTENSION_LABEL in apply-yaml.ts (not imported here: that module loads the console SDK). */
const EXTENSION_LABEL_KEY = 'communitytools.io/extension';

/** The label every catalog bundle sets on its objects; on a CRD, evidence of which tool's manifests created it. */
export const PART_OF_LABEL = 'app.kubernetes.io/part-of';

/**
 * The CustomResourceDefinitions storefronts before 1.6.0 created without the ownership label,
 * as [tool id, CRD names]. Those storefronts installed CRDs from one bundle only,
 * Shift-on-Shift's (catalog/deploy/oct-shift-on-shift-virt.yaml, storefront 1.4.0 to 1.5.27),
 * and each of them carried app.kubernetes.io/part-of: oct-shift-on-shift-virt. Every storefront
 * since labels the CRDs it creates, so this list never grows. Frozen at every level, so no code
 * can widen the exception at runtime.
 */
export const PRE_LABEL_CRDS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = Object.freeze([
  Object.freeze(['oct-shift-on-shift-virt', Object.freeze(['ippools.octools.io', 'nestedclusters.octools.io'])] as const),
]);

/** The CRDs storefronts before 1.6.0 created for this tool id without the label (PRE_LABEL_CRDS); empty for every other id. */
export function preLabelCrdsOf(toolId: string): ReadonlyArray<string> {
  return PRE_LABEL_CRDS.find(([id]) => id === toolId)?.[1] || [];
}

/**
 * The existing unlabelled CRDs an install of this tool may adopt (PRE_LABEL_CRDS): only for a
 * catalog tool (never an external one, whatever it is called) that is already installed.
 */
export function preLabelCrds(toolId: string, opts: { catalogTool: boolean; installed: boolean }): string[] {
  if (!opts.catalogTool || !opts.installed) return [];
  return [...preLabelCrdsOf(toolId)];
}

/** The review screen's note for a CRD this install adopts (crdOwnershipProblems' `adopted`): what the cluster's copy shows, not a claim of who created it. */
export function adoptedCrdNote(mine: string): string {
  return `it carries ${PART_OF_LABEL}: ${mine} and no ownership label, as storefronts before 1.6.0 left the CRDs they created; it is labelled as the tool's from now on`;
}

const crdName = (d: Obj) => String(d.metadata?.name || '');

/**
 * The reserved API group a CustomResourceDefinition document is in, or undefined. Both its
 * spec.group and the group in its name (<plural>.<group>, which the API server requires to
 * match) count, so a bundle can't name one group and define another.
 */
export function reservedCrdGroup(doc: Obj): string | undefined {
  if (doc?.kind !== 'CustomResourceDefinition') return undefined;
  const name = crdName(doc);
  const groups = [String(doc.spec?.group || ''), name.includes('.') ? name.slice(name.indexOf('.') + 1) : ''];
  return groups.find((g) => g && reservedApiGroup(g));
}

/**
 * The bundle's CRDs in a reserved API group, one line each (`CustomResourceDefinition/<name>:
 * what to change`, no final full stop); empty when there are none.
 */
export function reservedCrdProblems(docs: Obj[]): string[] {
  const out: string[] = [];
  for (const d of docs) {
    const group = reservedCrdGroup(d);
    if (!group) continue;
    out.push(
      `CustomResourceDefinition/${crdName(d) || '(unnamed)'}: API group "${group}" is reserved for Kubernetes, OpenShift, a platform operator or the storefront, and a tool never ships a CustomResourceDefinition in it: that would redefine an API someone else owns (give your CRDs a group of your own, such as <tool>.<your domain>)`,
    );
  }
  return Array.from(new Set(out));
}

/** What the cluster has under a bundle CRD's name: `live` when it exists, `error` when it couldn't be read. */
export type CrdState = { live?: Obj; error?: string };

export type CrdOwnership = {
  /** Why the install can't go ahead, one sentence or more each; empty when it can. */
  problems: string[];
  /** Existing unlabelled CRDs this install adopts (PRE_LABEL_CRDS): the review screen lists them. */
  adopted: string[];
};

/**
 * The bundle's CRDs against what the cluster has (`states`, by CRD name; a name missing from
 * it doesn't exist). `mine` is the label value the storefront writes for this tool ('' when it
 * has none: then no existing CRD is the tool's). `adoptable` names the unlabelled CRDs the
 * caller lets this install adopt (preLabelCrds; applyYaml: those the review showed); each is
 * adopted only when the cluster's copy also says it came from this tool's manifests
 * (app.kubernetes.io/part-of: <mine>) and no admission object or conversion webhook of the
 * bundle uses it (those must be the tool's already). Reserved-group CRDs are refused first,
 * whatever the cluster has (reservedCrdProblems).
 */
export function crdOwnershipProblems(docs: Obj[], states: ReadonlyMap<string, CrdState>, opts: { mine: string; adoptable?: readonly string[] }): CrdOwnership {
  const problems = reservedCrdProblems(docs).map((p) => `${p}.`);
  const adopted: string[] = [];
  const targets = new Set(admissionTargetCrds(docs));
  const { mine } = opts;
  const names = docs.filter((d) => d?.kind === 'CustomResourceDefinition' && !reservedCrdGroup(d)).map(crdName).filter(Boolean);
  for (const name of Array.from(new Set(names))) {
    const state = states.get(name);
    const what = `CustomResourceDefinition/${name}`;
    if (state?.error) {
      problems.push(`Couldn't read ${what} to check that it isn't another tool's or an operator's: ${state.error.replace(/\.$/, '')}.`);
      continue;
    }
    const live = state?.live;
    if (!live) continue;
    const labels: Record<string, string> = live.metadata?.labels || {};
    const owner = labels[EXTENSION_LABEL_KEY];
    if (owner && mine && owner === mine) continue;
    if (owner) {
      problems.push(`${what} already exists and belongs to another tool (${EXTENSION_LABEL_KEY}: ${owner}). Installing this would take it over.`);
      continue;
    }
    const fromThisTool = Boolean(mine) && labels[PART_OF_LABEL] === mine;
    if (fromThisTool && !targets.has(name) && (opts.adoptable || []).includes(name)) {
      adopted.push(name);
      continue;
    }
    const checks = targets.has(name) ? " This tool's admission objects or conversion webhook would also check resources it doesn't own." : '';
    // The label command is only ever offered for a CRD the admin installed for this very tool,
    // after checking it: never as a way to hand an operator's or another tool's CRD to the tool.
    const label = mine ? `check that it really belongs to the tool, then label it (oc label crd ${name} ${EXTENSION_LABEL_KEY}=${mine}) and try again` : '';
    const next = !mine
      ? " Nothing on the cluster shows it is this tool's; the tool needs CRDs in an API group of its own."
      : fromThisTool
        ? ` It says it is part of ${mine} (${PART_OF_LABEL}): if an earlier install of this tool created it (by hand, or with a storefront before 1.6.0), ${label}.`
        : ` Nothing on the cluster shows it is this tool's. If you installed this CRD yourself for this very tool (for example by hand, before adding the tool here), ${label}; otherwise the tool needs CRDs in an API group of its own.`;
    problems.push(
      `${what} already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it.${checks}${next}`,
    );
  }
  return { problems, adopted: adopted.sort() };
}
