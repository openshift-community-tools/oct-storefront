import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dump, loadAll } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { RESERVED_API_GROUPS } from '../admission';
import { adoptedCrdNote, crdOwnershipProblems, CrdState, PRE_LABEL_CRDS, preLabelCrds, preLabelCrdsOf, reservedCrdGroup, reservedCrdProblems } from '../crd-rules';
import { deriveProfile } from '../security-profile';

type Obj = Record<string, any>;

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const docsOf = (text: string): Obj[] => (loadAll(text) as Obj[]).filter((d) => d && typeof d === 'object' && d.kind);

const crd = (name: string, group = name.slice(name.indexOf('.') + 1)): Obj => ({
  apiVersion: 'apiextensions.k8s.io/v1',
  kind: 'CustomResourceDefinition',
  metadata: { name },
  spec: { group, names: { kind: 'Thing', plural: name.split('.')[0] }, scope: 'Namespaced', versions: [{ name: 'v1', served: true, storage: true }] },
});
/** A CRD as the cluster has it, with these labels. */
const live = (name: string, labels: Record<string, string> = {}): CrdState => ({ live: { kind: 'CustomResourceDefinition', metadata: { name, labels } } });
const OWNER = 'communitytools.io/extension';
const PART_OF = 'app.kubernetes.io/part-of';

describe('reserved API groups for CRDs', () => {
  it.each([
    ['routes.route.openshift.io', 'route.openshift.io'],
    ['machineconfigs.machineconfiguration.openshift.io', 'machineconfiguration.openshift.io'],
    ['gateways.gateway.networking.k8s.io', 'gateway.networking.k8s.io'],
    ['virtualmachines.kubevirt.io', 'kubevirt.io'],
    ['clusterserviceversions.operators.coreos.com', 'operators.coreos.com'],
    ['communitytools.communitytools.io', 'communitytools.io'],
    // Operators OpenShift ships or offers through OperatorHub (owner decision: keep strict).
    ['servicemeshcontrolplanes.maistra.io', 'maistra.io'],
    ['applications.argoproj.io', 'argoproj.io'],
    ['backups.velero.io', 'velero.io'],
    ['providers.forklift.konveyor.io', 'forklift.konveyor.io'],
    ['metallbs.metallb.io', 'metallb.io'],
    ['lokistacks.loki.grafana.com', 'loki.grafana.com'],
    ['monitoringstacks.monitoring.rhobs', 'monitoring.rhobs'],
    ['quayregistries.quay.redhat.com', 'quay.redhat.com'],
    ['replicationsources.volsync.backube', 'volsync.backube'],
    ['checlusters.org.eclipse.che', 'org.eclipse.che'],
    // Kubernetes SIG projects come through OperatorHub, not as OCT tools.
    ['clusterqueues.kueue.x-k8s.io', 'kueue.x-k8s.io'],
    ['jobsets.jobset.x-k8s.io', 'jobset.x-k8s.io'],
    ['clusters.cluster.x-k8s.io', 'cluster.x-k8s.io'],
    ['nodefeatures.nfd.k8s-sigs.io', 'nfd.k8s-sigs.io'],
  ])('refuses %s', (name, group) => {
    expect(reservedCrdGroup(crd(name))).toBe(group);
    expect(reservedCrdProblems([crd(name)])).toEqual([
      `CustomResourceDefinition/${name}: API group "${group}" is reserved for Kubernetes, OpenShift, a platform operator or the storefront, and a tool never ships a CustomResourceDefinition in it: that would redefine an API someone else owns (give your CRDs a group of your own, such as <tool>.<your domain>)`,
    ]);
  });

  it('accepts a group of the tool\'s own, including names that only look like a reserved one', () => {
    for (const name of ['nestedclusters.octools.io', 'widgets.example.io', 'things.notk8s.io', 'things.myopenshift.io', 'schedules.chronos.ocp.run', 'things.array.io', 'things.notrhobs']) {
      expect(reservedCrdGroup(crd(name))).toBeUndefined();
    }
    expect(reservedCrdProblems([crd('nestedclusters.octools.io'), crd('widgets.example.io')])).toEqual([]);
  });

  it('judges the group in the name too, so spec.group can\'t hide it', () => {
    expect(reservedCrdGroup(crd('routes.route.openshift.io', 'example.io'))).toBe('route.openshift.io');
    expect(reservedCrdGroup(crd('widgets.example.io', 'config.openshift.io'))).toBe('config.openshift.io');
  });

  it('ignores every other kind', () => {
    expect(reservedCrdProblems([{ kind: 'ConfigMap', metadata: { name: 'x.openshift.io' } }])).toEqual([]);
  });

  it('the security profile rates one privileged (crd-reserved-group, high); a CRD of its own stays cluster-read', () => {
    const reserved = deriveProfile(dump(crd('routes.route.openshift.io')));
    expect(reserved.findings).toEqual([
      {
        id: 'crd-reserved-group',
        severity: 'high',
        object: 'CustomResourceDefinition/routes.route.openshift.io',
        level: 'privileged',
        message:
          'Defines CustomResourceDefinition routes.route.openshift.io in API group "route.openshift.io", which is reserved for Kubernetes, OpenShift, a platform operator or the storefront (the storefront refuses it).',
      },
    ]);
    expect(reserved.level).toBe('privileged');
    const own = deriveProfile(dump(crd('widgets.example.io')));
    expect(own.findings).toEqual([]);
    expect(own.level).toBe('cluster-read');
  });

  it('the guide and the security model list every reserved group (the one list)', () => {
    for (const doc of ['docs/extension-standard.md', 'docs/security-model.md']) {
      const text = readFileSync(join(ROOT, doc), 'utf8');
      for (const g of RESERVED_API_GROUPS) expect(text, `${doc}: ${g}`).toContain(`\`${g}\``);
    }
  });

  it('no bundle the storefront ships defines one', () => {
    const files = readdirSync(join(ROOT, 'catalog/deploy'))
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => join(ROOT, 'catalog/deploy', f));
    for (const file of [...files, join(ROOT, 'deploy/upgrade.yaml')]) {
      expect(reservedCrdProblems(docsOf(readFileSync(file, 'utf8'))), file).toEqual([]);
    }
  });
});

describe('crdOwnershipProblems', () => {
  const BUNDLE = [crd('widgets.example.io'), { kind: 'Namespace', metadata: { name: 'oct-x' } }];
  const check = (states: Record<string, CrdState>, opts: { mine?: string; adoptable?: string[]; docs?: Obj[] } = {}) =>
    crdOwnershipProblems(opts.docs || BUNDLE, new Map(Object.entries(states)), { mine: opts.mine ?? 'oct-x', adoptable: opts.adoptable });

  it('passes a CRD that is new, or already labelled for the tool (an update)', () => {
    expect(check({})).toEqual({ problems: [], adopted: [] });
    expect(check({ 'widgets.example.io': {} })).toEqual({ problems: [], adopted: [] });
    expect(check({ 'widgets.example.io': live('widgets.example.io', { [OWNER]: 'oct-x' }) })).toEqual({ problems: [], adopted: [] });
  });

  it("refuses one labelled for another tool", () => {
    expect(check({ 'widgets.example.io': live('widgets.example.io', { [OWNER]: 'oct-other' }) }).problems).toEqual([
      'CustomResourceDefinition/widgets.example.io already exists and belongs to another tool (communitytools.io/extension: oct-other). Installing this would take it over.',
    ]);
  });

  it("refuses an unlabelled one nothing shows is the tool's, and offers labelling only for a CRD the admin installed for this very tool", () => {
    const r = check({ 'widgets.example.io': live('widgets.example.io', { 'operators.coreos.com/widgets.openshift-operators': '' }) });
    expect(r.problems).toEqual([
      "CustomResourceDefinition/widgets.example.io already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. Nothing on the cluster shows it is this tool's. If you installed this CRD yourself for this very tool (for example by hand, before adding the tool here), check that it really belongs to the tool, then label it (oc label crd widgets.example.io communitytools.io/extension=oct-x) and try again; otherwise the tool needs CRDs in an API group of its own.",
    ]);
    // Never a claim about who installed it.
    expect(r.problems.join(' ')).not.toMatch(/something else|installed it;/i);
    expect(r.adopted).toEqual([]);
  });

  it("says how to label one that says it is the tool's (an earlier install by hand), and still refuses it", () => {
    const r = check({ 'widgets.example.io': live('widgets.example.io', { [PART_OF]: 'oct-x' }) });
    expect(r.problems).toEqual([
      "CustomResourceDefinition/widgets.example.io already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. It says it is part of oct-x (app.kubernetes.io/part-of): if an earlier install of this tool created it (by hand, or with a storefront before 1.6.0), check that it really belongs to the tool, then label it (oc label crd widgets.example.io communitytools.io/extension=oct-x) and try again.",
    ]);
    expect(r.adopted).toEqual([]);
  });

  it('refuses one that can\'t be read: it can\'t be shown to be the tool\'s', () => {
    expect(check({ 'widgets.example.io': { error: 'forbidden' } }).problems).toEqual([
      "Couldn't read CustomResourceDefinition/widgets.example.io to check that it isn't another tool's or an operator's: forbidden.",
    ]);
  });

  it('without a tool id, no existing CRD is the tool\'s', () => {
    expect(check({ 'widgets.example.io': live('widgets.example.io', { [OWNER]: 'oct-x', [PART_OF]: 'oct-x' }) }, { mine: '', adoptable: ['widgets.example.io'] }).problems).toEqual([
      expect.stringMatching(/^CustomResourceDefinition\/widgets\.example\.io already exists and belongs to another tool/),
    ]);
    expect(check({ 'widgets.example.io': live('widgets.example.io') }, { mine: '' }).problems).toEqual([
      "CustomResourceDefinition/widgets.example.io already exists and isn't labelled as this tool's. A tool never redefines a CustomResourceDefinition it didn't install: its schema applies to every client of that API, and the install would replace it. Nothing on the cluster shows it is this tool's; the tool needs CRDs in an API group of its own.",
    ]);
  });

  it('adopts a listed unlabelled CRD only when the cluster\'s copy says it came from this tool', () => {
    const adoptable = ['widgets.example.io'];
    expect(check({ 'widgets.example.io': live('widgets.example.io', { [PART_OF]: 'oct-x' }) }, { adoptable })).toEqual({ problems: [], adopted: ['widgets.example.io'] });
    expect(check({ 'widgets.example.io': live('widgets.example.io') }, { adoptable }).problems).toHaveLength(1);
    expect(check({ 'widgets.example.io': live('widgets.example.io', { [PART_OF]: 'oct-other' }) }, { adoptable }).problems).toHaveLength(1);
    // Listed, but labelled for another tool: still that tool's.
    expect(check({ 'widgets.example.io': live('widgets.example.io', { [OWNER]: 'oct-other', [PART_OF]: 'oct-x' }) }, { adoptable }).problems).toEqual([
      expect.stringMatching(/belongs to another tool/),
    ]);
  });

  it('never adopts a CRD the bundle\'s admission objects or conversion webhook use', () => {
    const docs = [
      { kind: 'Namespace', metadata: { name: 'oct-x' } },
      { kind: 'Service', metadata: { name: 'hook', namespace: 'oct-x' }, spec: { selector: { app: 'hook' } } },
      { ...crd('widgets.example.io'), spec: { ...crd('widgets.example.io').spec, conversion: { strategy: 'Webhook', webhook: { clientConfig: { service: { name: 'hook', namespace: 'oct-x' } } } } } },
    ];
    const r = check({ 'widgets.example.io': live('widgets.example.io', { [PART_OF]: 'oct-x' }) }, { docs, adoptable: ['widgets.example.io'] });
    expect(r.adopted).toEqual([]);
    expect(r.problems).toEqual([expect.stringContaining("This tool's admission objects or conversion webhook would also check resources it doesn't own.")]);
  });

  it('refuses a reserved-group CRD first, whatever the cluster has, and only once', () => {
    const docs = [crd('routes.route.openshift.io')];
    expect(check({ 'routes.route.openshift.io': live('routes.route.openshift.io', { [OWNER]: 'oct-x' }) }, { docs }).problems).toEqual([
      expect.stringMatching(/^CustomResourceDefinition\/routes\.route\.openshift\.io: API group "route\.openshift\.io" is reserved .*\.$/),
    ]);
  });

  it('a bundle without CRDs has nothing to check', () => {
    expect(check({}, { docs: [{ kind: 'Namespace', metadata: { name: 'oct-x' } }] })).toEqual({ problems: [], adopted: [] });
  });
});

describe('CRDs created before the ownership label (PRE_LABEL_CRDS)', () => {
  it('is exactly Shift-on-Shift\'s two CRDs, and frozen at every level', () => {
    expect([...PRE_LABEL_CRDS]).toEqual([['oct-shift-on-shift-virt', ['ippools.octools.io', 'nestedclusters.octools.io']]]);
    expect(Object.isFrozen(PRE_LABEL_CRDS)).toBe(true);
    for (const entry of PRE_LABEL_CRDS) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry[1])).toBe(true);
    }
    expect(() => (PRE_LABEL_CRDS as unknown as unknown[]).push(['oct-x', ['widgets.example.io']])).toThrow(TypeError);
    expect(() => (preLabelCrdsOf('oct-shift-on-shift-virt') as string[]).push('widgets.example.io')).toThrow(TypeError);
    // preLabelCrds hands out a copy: changing it changes nothing.
    preLabelCrds('oct-shift-on-shift-virt', { catalogTool: true, installed: true }).push('widgets.example.io');
    expect(preLabelCrdsOf('oct-shift-on-shift-virt')).toEqual(['ippools.octools.io', 'nestedclusters.octools.io']);
  });

  it("the review note says what the cluster's copy shows, not who created it", () => {
    expect(adoptedCrdNote('oct-shift-on-shift-virt')).toBe(
      "it carries app.kubernetes.io/part-of: oct-shift-on-shift-virt and no ownership label, as storefronts before 1.6.0 left the CRDs they created; it is labelled as the tool's from now on",
    );
  });

  it('are adoptable only by the installed catalog tool they were created for', () => {
    expect(preLabelCrds('oct-shift-on-shift-virt', { catalogTool: true, installed: true })).toEqual(['ippools.octools.io', 'nestedclusters.octools.io']);
    expect(preLabelCrds('oct-shift-on-shift-virt', { catalogTool: true, installed: false })).toEqual([]);
    expect(preLabelCrds('oct-shift-on-shift-virt', { catalogTool: false, installed: true })).toEqual([]);
    for (const id of ['oct-storage-bench', 'constructor', '__proto__', 'toString', '']) {
      expect(preLabelCrds(id, { catalogTool: true, installed: true }), id).toEqual([]);
      expect(preLabelCrdsOf(id), id).toEqual([]);
    }
  });

  it('are CRDs of that tool\'s bundled file, labelled part-of the tool, in groups that aren\'t reserved', () => {
    for (const [tool, names] of Array.from(PRE_LABEL_CRDS)) {
      const docs = docsOf(readFileSync(join(ROOT, 'catalog/deploy', `${tool}.yaml`), 'utf8'));
      for (const name of names) {
        const doc = docs.find((d) => d.kind === 'CustomResourceDefinition' && d.metadata?.name === name);
        expect(doc, `${tool}: ${name}`).toBeDefined();
        expect(doc!.metadata.labels?.[PART_OF]).toBe(tool);
        expect(reservedCrdGroup(doc!)).toBeUndefined();
      }
    }
  });
});
