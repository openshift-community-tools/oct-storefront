/**
 * deploy/uninstall.sh against a fake `oc` that serves fixture objects and records every
 * patch and delete. No cluster is involved.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { loadAll } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const FAKE_OC = `#!/bin/bash
echo "$*" >> "$FAKE_DIR/calls.log"
case "$1" in
  whoami) if [ "\${2:-}" = --show-server ]; then echo https://api.example.test:6443; else echo admin; fi ;;
  get)
    if [ "$2" = console.operator.openshift.io ]; then cat "$FAKE_DIR/console.json"; exit 0; fi
    if [[ " $* " == *" -o name "* ]]; then cat "$FAKE_DIR/$2.names" 2>/dev/null; exit 0; fi
    cat "$FAKE_DIR/$2.json" 2>/dev/null || echo '{"items":[]}' ;;
esac
`;
const RESOURCE: Record<string, string> = {
  ConsolePlugin: 'consoleplugins.console.openshift.io',
  Namespace: 'namespaces',
  ClusterRole: 'clusterroles.rbac.authorization.k8s.io',
  ClusterRoleBinding: 'clusterrolebindings.rbac.authorization.k8s.io',
  Role: 'roles.rbac.authorization.k8s.io',
  RoleBinding: 'rolebindings.rbac.authorization.k8s.io',
  CustomResourceDefinition: 'customresourcedefinitions.apiextensions.k8s.io',
  ValidatingAdmissionPolicy: 'validatingadmissionpolicies.admissionregistration.k8s.io',
  ValidatingAdmissionPolicyBinding: 'validatingadmissionpolicybindings.admissionregistration.k8s.io',
};
type Obj = { kind: string; metadata: { name: string; namespace?: string; labels?: Record<string, string> } };

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Runs uninstall.sh against `objects`; returns its output and the patch/delete calls. */
function uninstall(objects: Obj[], plugins: string[], args: string[], crdObjects: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oct-uninstall-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'oc'), FAKE_OC);
  chmodSync(join(dir, 'oc'), 0o755);
  for (const [kind, resource] of Object.entries(RESOURCE)) {
    writeFileSync(join(dir, `${resource}.json`), JSON.stringify({ items: objects.filter((o) => o.kind === kind) }));
  }
  for (const [crd, names] of Object.entries(crdObjects)) writeFileSync(join(dir, `${crd}.names`), names);
  writeFileSync(join(dir, 'console.json'), JSON.stringify({ spec: { plugins } }));
  writeFileSync(join(dir, 'calls.log'), '');
  const r = spawnSync('bash', [join(ROOT, 'deploy', 'uninstall.sh'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_DIR: dir },
  });
  const calls = readFileSync(join(dir, 'calls.log'), 'utf8')
    .split('\n')
    .filter((l) => /^(patch|delete) /.test(l));
  return { code: r.status, out: r.stdout + r.stderr, calls };
}

const o = (kind: string, name: string, labels?: Record<string, string>, namespace?: string): Obj => ({
  kind,
  metadata: { name, ...(namespace ? { namespace } : {}), ...(labels ? { labels } : {}) },
});
const PART_OF = (tool: string) => ({ 'app.kubernetes.io/part-of': tool });

// OCT objects next to look-alikes the old unanchored greps would have deleted.
const MIXED: Obj[] = [
  o('ConsolePlugin', 'oct-storefront'),
  o('ConsolePlugin', 'oct-banner', { 'communitytools.io/extension': 'oct-banner' }),
  o('ConsolePlugin', 'my-external', { 'communitytools.io/extension': 'my-external' }),
  o('ConsolePlugin', 'community-portal'),
  o('ConsolePlugin', 'billing-oct-1'),
  o('ConsolePlugin', 'kubevirt-plugin'),
  o('Namespace', 'oct-storefront', PART_OF('oct-storefront')),
  o('Namespace', 'oct-baremetal'),
  o('Namespace', 'community-network-bond'),
  o('Namespace', 'community-portal'),
  o('Namespace', 'billing-oct-1'),
  o('Namespace', 'openshift-storage'),
  // A user's own unlabelled namespace that merely starts with oct-: never touched.
  o('Namespace', 'oct-mything'),
  o('ClusterRole', 'oct-storefront-enable-plugin', PART_OF('oct-storefront')),
  o('ClusterRole', 'discovery-service-image-cache', PART_OF('oct-baremetal')),
  o('ClusterRole', 'community-admin'),
  o('ClusterRole', 'billing-oct-1-reader'),
  o('ClusterRole', 'portal', PART_OF('community-portal')),
  o('ClusterRoleBinding', 'oct-storefront-enable-plugin', PART_OF('oct-storefront')),
  o('ClusterRoleBinding', 'community-admin'),
  o('Role', 'oct-storage-bench-rados', PART_OF('oct-storage-bench'), 'openshift-storage'),
  o('Role', 'community-tools-policy-reader', PART_OF('oct-storefront'), 'oct-storefront'),
  o('Role', 'oct-not-ours', undefined, 'openshift-storage'),
  o('RoleBinding', 'oct-storage-bench-rados', PART_OF('oct-storage-bench'), 'openshift-storage'),
  o('CustomResourceDefinition', 'nestedclusters.octools.io', PART_OF('oct-shift-on-shift-virt')),
  o('CustomResourceDefinition', 'ippools.octools.io', PART_OF('oct-shift-on-shift-virt')),
  o('CustomResourceDefinition', 'widgets.example.com'),
  o('ValidatingAdmissionPolicy', 'oct-image-rules', PART_OF('oct-storefront')),
  o('ValidatingAdmissionPolicy', 'other-policy'),
  o('ValidatingAdmissionPolicyBinding', 'oct-image-rules', PART_OF('oct-storefront')),
];
const LOOK_ALIKES = ['community-portal', 'billing-oct-1', 'kubevirt-plugin', 'openshift-storage', 'oct-mything', 'community-admin', 'billing-oct-1-reader', 'portal', 'widgets.example.com', 'other-policy'];
const PLUGINS = ['kubevirt-plugin', 'oct-storefront', 'oct-banner', 'community-portal', 'billing-oct-1', 'oct-gone', 'my-external'];
const CRD_OBJECTS = { 'nestedclusters.octools.io': 'nestedcluster.octools.io/demo\n' };

describe('deploy/uninstall.sh', () => {
  it('is a dry run by default: lists, changes nothing', () => {
    const r = uninstall(MIXED, PLUGINS, [], CRD_OBJECTS);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain('Dry run');
    expect(r.out).toContain('    namespace oct-baremetal');
    expect(r.out).toContain('    consoleplugin oct-storefront');
    expect(r.out).not.toContain('oct-mything');
  });

  it("knows every Namespace deploy/install.yaml and the bundles create (OCT_NAMESPACES)", () => {
    const script = readFileSync(join(ROOT, 'deploy', 'uninstall.sh'), 'utf8');
    const listed = /^OCT_NAMESPACES="([^"]*)"$/m.exec(script)![1].split(' ');
    const files = [join(ROOT, 'deploy', 'install.yaml'), ...readdirSync(join(ROOT, 'catalog', 'deploy')).map((f) => join(ROOT, 'catalog', 'deploy', f))];
    const created = files
      .flatMap((f) => loadAll(readFileSync(f, 'utf8')) as Obj[])
      .filter((d) => d?.kind === 'Namespace')
      .map((d) => d.metadata.name);
    const legacy = ['openshift-baremetal-dashboard', 'community-network-bond'];
    expect(listed.filter((n) => !legacy.includes(n)).sort()).toEqual(Array.from(new Set(created)).sort());
  });

  it('with --yes deletes only OCT objects, not look-alikes', () => {
    const r = uninstall(MIXED, PLUGINS, ['--yes'], CRD_OBJECTS);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      'patch console.operator.openshift.io cluster --type=merge -p {"spec":{"plugins":["kubevirt-plugin", "community-portal", "billing-oct-1"]}}',
      'delete consoleplugin oct-storefront --ignore-not-found --wait=false',
      'delete consoleplugin oct-banner --ignore-not-found --wait=false',
      'delete consoleplugin my-external --ignore-not-found --wait=false',
      'delete validatingadmissionpolicybinding oct-image-rules --ignore-not-found --wait=false',
      'delete validatingadmissionpolicy oct-image-rules --ignore-not-found --wait=false',
      'delete rolebinding oct-storage-bench-rados -n openshift-storage --ignore-not-found --wait=false',
      'delete role oct-storage-bench-rados -n openshift-storage --ignore-not-found --wait=false',
      'delete namespace oct-storefront --ignore-not-found --wait=false',
      'delete namespace oct-baremetal --ignore-not-found --wait=false',
      'delete namespace community-network-bond --ignore-not-found --wait=false',
      'delete clusterrolebinding oct-storefront-enable-plugin --ignore-not-found --wait=false',
      'delete clusterrole oct-storefront-enable-plugin --ignore-not-found --wait=false',
      'delete clusterrole discovery-service-image-cache --ignore-not-found --wait=false',
      'delete customresourcedefinition ippools.octools.io --ignore-not-found --wait=false',
    ]);
    expect(r.out).toContain('CustomResourceDefinitions kept');
  });

  it('removes everything deploy/install.yaml, the tool bundles and the admission policies create', () => {
    const files = [
      join(ROOT, 'deploy', 'install.yaml'),
      ...readdirSync(join(ROOT, 'catalog', 'deploy')).map((f) => join(ROOT, 'catalog', 'deploy', f)),
      ...readdirSync(join(ROOT, 'deploy', 'policy', 'vap', 'base'))
        .filter((f) => f.endsWith('.yaml') && f !== 'kustomization.yaml')
        .map((f) => join(ROOT, 'deploy', 'policy', 'vap', 'base', f)),
    ];
    const key = (d: Obj) => `${d.kind} ${d.metadata.namespace || ''} ${d.metadata.name}`;
    const all = files.flatMap((f) => loadAll(readFileSync(f, 'utf8')) as Obj[]).filter((d) => d?.kind);
    const docs = [...new Map(all.map((d) => [key(d), d])).values()];
    // As applied by hand (no communitytools.io/extension label), plus the look-alikes.
    const objects = [...docs.filter((d) => RESOURCE[d.kind]), ...MIXED.filter((m) => LOOK_ALIKES.includes(m.metadata.name))];
    const plugins = docs.filter((d) => d.kind === 'ConsolePlugin').map((d) => d.metadata.name);
    const r = uninstall(objects, ['kubevirt-plugin', ...plugins], ['--yes']);
    expect(r.code).toBe(0);

    const ownNamespaces = new Set(docs.filter((d) => d.kind === 'Namespace').map((d) => d.metadata.name));
    const expected = docs
      .filter((d) => RESOURCE[d.kind] && !(d.metadata.namespace && ownNamespaces.has(d.metadata.namespace)))
      .map((d) => `delete ${d.kind.toLowerCase()} ${d.metadata.name}${d.metadata.namespace ? ` -n ${d.metadata.namespace}` : ''} --ignore-not-found --wait=false`);
    expect(expected.length).toBeGreaterThan(40);
    expect(r.calls.filter((c) => c.startsWith('delete')).sort()).toEqual(expected.sort());
    expect(r.calls[0]).toBe('patch console.operator.openshift.io cluster --type=merge -p {"spec":{"plugins":["kubevirt-plugin"]}}');
  });
});
