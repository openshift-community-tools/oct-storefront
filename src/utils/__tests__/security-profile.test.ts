import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { deriveProfile, findingKeys, rbacDiff, imageRegistry } from '../security-profile';

const PLUGIN = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: oct-x, namespace: oct-x }
spec:
  template:
    spec:
      containers:
        - name: plugin
          image: quay.io/org/oct-x:1.0.0-ocp4.22
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, runAsNonRoot: true }
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: oct-x }
spec: { backend: { type: Service, service: { name: oct-x, namespace: oct-x, port: 9443 } } }
`;

const clusterRole = (name: string, rules: string) => `
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: ${name} }
rules:
${rules}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: ${name} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ${name} }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]
`;

describe('deriveProfile levels', () => {
  it('plugin-only bundle is level plugin with no findings', () => {
    const p = deriveProfile(PLUGIN);
    expect(p.level).toBe('plugin');
    expect(p.findings).toEqual([]);
    expect(p.images).toEqual([{ ref: 'quay.io/org/oct-x:1.0.0-ocp4.22', registry: 'quay.io', digest: false, workload: 'Deployment/oct-x' }]);
  });

  it('namespaced: ServiceAccount + Role in its own namespace', () => {
    const p = deriveProfile(`${PLUGIN}
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: sa, namespace: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: r, namespace: oct-x }
rules: [{ apiGroups: [""], resources: [configmaps], verbs: [get, update] }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: r, namespace: oct-x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: r }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]
`);
    expect(p.level).toBe('namespaced');
    expect(p.namespacedRules).toHaveLength(1);
    expect(p.clusterRules).toHaveLength(0);
  });

  it('cluster-read: read-only ClusterRole bound cluster-wide', () => {
    const p = deriveProfile(PLUGIN + clusterRole('reader', '  - { apiGroups: [kubevirt.io], resources: [virtualmachines], verbs: [get, list, watch] }'));
    expect(p.level).toBe('cluster-read');
  });

  it('cluster-write: write verbs cluster-wide', () => {
    const p = deriveProfile(PLUGIN + clusterRole('writer', '  - { apiGroups: [kubevirt.io], resources: [virtualmachines], verbs: [create, delete] }'));
    expect(p.level).toBe('cluster-write');
  });

  it('privileged: cluster-wide secret read, pods/exec, SCC use, RBAC write', () => {
    const p = deriveProfile(
      PLUGIN +
        clusterRole(
          'big',
          [
            '  - { apiGroups: [""], resources: [secrets], verbs: [get, list] }',
            '  - { apiGroups: [""], resources: [pods/exec], verbs: [create] }',
            '  - { apiGroups: [security.openshift.io], resources: [securitycontextconstraints], resourceNames: [anyuid], verbs: [use] }',
            '  - { apiGroups: [rbac.authorization.k8s.io], resources: [clusterrolebindings], verbs: [create, delete] }',
          ].join('\n'),
        ),
    );
    expect(p.level).toBe('privileged');
    const ids = p.findings.map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining(['rbac-cluster-secrets-read', 'rbac-cluster-pods-exec', 'scc-use', 'rbac-cluster-rbac-write']));
  });

  it('secret read limited by resourceNames is not cluster-wide secret read', () => {
    const p = deriveProfile(PLUGIN + clusterRole('one', '  - { apiGroups: [""], resources: [secrets], resourceNames: [one], verbs: [get] }'));
    expect(p.findings.map((f) => f.id)).not.toContain('rbac-cluster-secrets-read');
    expect(p.level).toBe('cluster-read');
  });

  it('a ClusterRole bound only by a RoleBinding is namespaced', () => {
    const p = deriveProfile(`${PLUGIN}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: cr }
rules: [{ apiGroups: [""], resources: [secrets], verbs: [get, list] }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: cr, namespace: oct-x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cr }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]
`);
    expect(p.level).toBe('namespaced');
    expect(p.findings.map((f) => f.id)).not.toContain('rbac-cluster-secrets-read');
  });

  it('binding cluster-admin cluster-wide is privileged', () => {
    const p = deriveProfile(`${PLUGIN}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]
`);
    expect(p.level).toBe('privileged');
    expect(p.findings.map((f) => f.id)).toContain('rbac-binds-cluster-admin');
  });

  it('host access and capabilities are privileged', () => {
    const p = deriveProfile(`
apiVersion: apps/v1
kind: Deployment
metadata: { name: d, namespace: oct-x }
spec:
  template:
    spec:
      hostNetwork: true
      volumes: [{ name: h, hostPath: { path: /var/run } }]
      containers:
        - name: c
          image: quay.io/org/c:1.0.0
          securityContext: { capabilities: { add: [NET_ADMIN] } }
`);
    expect(p.level).toBe('privileged');
    expect(p.hostAccess.length).toBe(3);
  });

  it('flags plain-HTTP Routes, proxies without UserToken, missing NetworkPolicy and Secrets with data', () => {
    const p = deriveProfile(`
apiVersion: route.openshift.io/v1
kind: Route
metadata: { name: r, namespace: oct-x }
spec: { to: { kind: Service, name: svc } }
---
apiVersion: console.openshift.io/v1
kind: ConsolePlugin
metadata: { name: oct-x }
spec:
  proxy:
    - { alias: api, endpoint: { type: Service, service: { name: svc, namespace: oct-x, port: 8443 } } }
---
apiVersion: v1
kind: Secret
metadata: { name: s, namespace: oct-x }
stringData: { password: x }
`);
    const ids = p.findings.map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining(['route-exposed-plain-http', 'proxy-no-user-token', 'backend-no-networkpolicy', 'secret-with-data']));
    expect(p.proxies[0]).toMatchObject({ alias: 'api', authorization: 'None' });
  });

  it('invalid YAML yields an empty plugin-level profile instead of throwing', () => {
    expect(deriveProfile(': : :\n  - [').level).toBe('plugin');
  });
});

describe('helpers', () => {
  it('imageRegistry', () => {
    expect(imageRegistry('quay.io/a/b:1')).toBe('quay.io');
    expect(imageRegistry('nginx:1.27')).toBe('docker.io');
    expect(imageRegistry('library/nginx')).toBe('docker.io');
    expect(imageRegistry('localhost/x:1')).toBe('localhost');
    expect(imageRegistry('image-registry.openshift-image-registry.svc:5000/ns/x')).toBe('image-registry.openshift-image-registry.svc:5000');
  });

  it('rbacDiff reports added and removed rules per role', () => {
    const before = clusterRole('r', '  - { apiGroups: [""], resources: [configmaps], verbs: [get] }');
    const after = clusterRole('r', '  - { apiGroups: [""], resources: [configmaps, secrets], verbs: [get] }');
    expect(rbacDiff(before, after)).toEqual([{ role: 'ClusterRole/r', added: ['core/secrets get'], removed: [] }]);
    expect(rbacDiff(after, after)).toEqual([]);
  });
});

describe('catalog deploy bundles', () => {
  const dir = join(__dirname, '..', '..', '..', 'catalog', 'deploy');
  const files = readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort();

  it('derives a profile for every bundle (levels snapshot)', () => {
    const levels = Object.fromEntries(files.map((f) => [f, deriveProfile(readFileSync(join(dir, f), 'utf8')).level]));
    expect(levels).toMatchSnapshot();
  });

  it('finding keys are stable and sorted', () => {
    for (const f of files) {
      const keys = findingKeys(deriveProfile(readFileSync(join(dir, f), 'utf8')));
      expect([...keys].sort()).toEqual(keys);
    }
  });
});

describe('review findings 2026-11-10: privilege derivation gaps', () => {
  const ids = (yaml: string) => deriveProfile(yaml).findings.map((f) => f.id);
  const lvl = (yaml: string) => deriveProfile(yaml).level;
  const crb = (role: string) => `
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: ${role} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: ${role} }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]`;
  const clusterRole = (name: string, rules: string) => `
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: ${name} }
rules: ${rules}${crb(name)}`;

  it('flags writing the storefront policy or admission settings as privileged', () => {
    const y = `
apiVersion: v1
kind: ConfigMap
metadata: { name: community-tools-policy, namespace: oct-storefront }
data: { policy.yaml: "mode: off" }`;
    expect(ids(y)).toContain('object-in-storefront-namespace');
    expect(lvl(y)).toBe('privileged');
  });

  it('flags objects in platform namespaces and in namespaces the bundle does not create', () => {
    const plat = `
apiVersion: v1
kind: ConfigMap
metadata: { name: user-ca-bundle, namespace: openshift-config }`;
    expect(ids(plat)).toContain('object-in-platform-namespace');
    expect(lvl(plat)).toBe('privileged');
    const foreign = `
apiVersion: v1
kind: ConfigMap
metadata: { name: cm, namespace: someone-else }`;
    expect(ids(foreign)).toContain('object-outside-own-namespace');
    expect(lvl(foreign)).toBe('cluster-write');
    const own = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: cm, namespace: oct-x }`;
    expect(lvl(own)).toBe('plugin');
  });

  describe('Roles and RoleBindings in a platform namespace are judged by their rules and bindings', () => {
    const OWN_NS = 'apiVersion: v1\nkind: Namespace\nmetadata: { name: oct-x }\n---\n';
    const role = (ns: string, rules: string) => `
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: r, namespace: ${ns} }
rules: ${rules}`;
    const binding = (ns: string, kind: string, name: string, subjects = '[{ kind: ServiceAccount, name: sa, namespace: oct-x }]') => `
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: rb, namespace: ${ns} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ${kind}, name: ${name} }
subjects: ${subjects}`;
    const both = (ns: string, rules: string, subjects?: string) => `${OWN_NS}${role(ns, rules)}\n---${binding(ns, 'Role', 'r', subjects)}`;
    const READ = `[{ apiGroups: [template.openshift.io], resources: [templates], verbs: [get, list] }]`;

    it('a read-only Role there, bound to the bundle\'s own ServiceAccount, rates by its rules', () => {
      const y = both('openshift', READ);
      expect(ids(y)).not.toContain('object-in-platform-namespace');
      expect(lvl(y)).toBe('cluster-read');
    });

    it.each([
      ['configmaps update in openshift-config (the admin kubeconfig client CA)', 'openshift-config', `[{ apiGroups: [""], resources: [configmaps], verbs: [update] }]`, 'rbac-platform-namespace-write'],
      ['secrets create in openshift-storage (token Secrets for privileged ServiceAccounts)', 'openshift-storage', `[{ apiGroups: [""], resources: [secrets], verbs: [create] }]`, 'rbac-platform-namespace-write'],
      ['get of one named Secret (a Ceph admin keyring)', 'openshift-storage', `[{ apiGroups: [""], resources: [secrets], resourceNames: [rook-ceph-admin-keyring], verbs: [get] }]`, 'rbac-cluster-secrets-read'],
      ['any other write (create DataVolumes)', 'openshift-virtualization-os-images', `[{ apiGroups: [cdi.kubevirt.io], resources: [datavolumes], verbs: [create] }]`, 'rbac-platform-namespace-write'],
      ['pods/exec', 'openshift-config', `[{ apiGroups: [""], resources: [pods/exec], verbs: [create] }]`, 'rbac-cluster-pods-exec'],
      ['a wildcard', 'openshift-config', `[{ apiGroups: [""], resources: ["*"], verbs: [get] }]`, 'rbac-wildcard'],
      ['workload creation', 'openshift-config', `[{ apiGroups: [apps], resources: [deployments], verbs: [create] }]`, 'rbac-cluster-workload-create'],
      ['RBAC writes', 'openshift-config', `[{ apiGroups: [rbac.authorization.k8s.io], resources: [rolebindings], verbs: [create] }]`, 'rbac-cluster-rbac-write'],
    ])('a Role there with %s is privileged, bound or not', (_what, ns, rules, finding) => {
      for (const y of [both(ns, rules), `${OWN_NS}${role(ns, rules)}`]) {
        expect(ids(y)).toContain(finding);
        expect(lvl(y)).toBe('privileged');
      }
    });

    it.each([
      ['every authenticated user', '[{ kind: Group, apiGroup: rbac.authorization.k8s.io, name: "system:authenticated" }]'],
      ['every ServiceAccount', '[{ kind: Group, apiGroup: rbac.authorization.k8s.io, name: "system:serviceaccounts" }]'],
      ['a user', '[{ kind: User, apiGroup: rbac.authorization.k8s.io, name: alice }]'],
      ['another namespace\'s ServiceAccount', '[{ kind: ServiceAccount, name: sa, namespace: team-a }]'],
      ['a ServiceAccount of the platform namespace itself', '[{ kind: ServiceAccount, name: default }]'],
    ])('a RoleBinding there for %s stays privileged, even to a read-only Role', (_who, subjects) => {
      const y = both('openshift', READ, subjects);
      expect(ids(y)).toContain('object-in-platform-namespace');
      expect(lvl(y)).toBe('privileged');
    });

    it.each(['cluster-admin', 'admin', 'edit'])('a RoleBinding there to %s is privileged', (name) => {
      const y = `${OWN_NS}${binding('kube-system', 'ClusterRole', name)}`;
      expect(ids(y)).toContain(name === 'cluster-admin' ? 'rbac-binds-cluster-admin' : `rbac-binds-builtin-${name}`);
      expect(lvl(y)).toBe('privileged');
    });

    it('a RoleBinding there to a role the bundle does not define is privileged (its rules are unknown)', () => {
      for (const y of [`${OWN_NS}${binding('openshift', 'Role', 'existing')}`, `${OWN_NS}${binding('openshift', 'ClusterRole', 'some-operator-role')}`]) {
        expect(ids(y)).toContain('rbac-binds-external-role');
        expect(lvl(y)).toBe('privileged');
      }
    });

    it('every other kind there is still privileged', () => {
      const sa = `
apiVersion: v1
kind: ServiceAccount
metadata: { name: sa, namespace: openshift }`;
      expect(ids(sa)).toContain('object-in-platform-namespace');
      expect(lvl(sa)).toBe('privileged');
    });
  });

  describe('platform-owned role names, aggregation content, broad groups (final review)', () => {
    const OWN_NS = 'apiVersion: v1\nkind: Namespace\nmetadata: { name: oct-x }\n---\n';
    const SA = '[{ kind: ServiceAccount, name: sa, namespace: oct-x }]';
    const cr = (name: string, rules: string, labels = '') => `
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: "${name}"${labels ? `, labels: { ${labels} }` : ''} }
rules: ${rules}`;
    const rb = (ns: string, kind: string, name: string, subjects = SA) => `
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: rb, namespace: ${ns} }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ${kind}, name: "${name}" }
subjects: ${subjects}`;
    const HARMLESS = `[{ apiGroups: [""], resources: [configmaps], verbs: [get] }]`;
    const p = (y: string) => deriveProfile(y);

    it.each(['admin', 'edit', 'cluster-admin', 'system:openshift:scc:privileged', 'system:controller:foo'])(
      'a bundle that redefines ClusterRole %s is rated as the real role, not by its own rules',
      (name) => {
        const y = `${OWN_NS}${cr(name, HARMLESS)}\n---${rb('openshift-config', 'ClusterRole', name)}`;
        expect(p(y).findings.map((f) => f.id)).toContain('rbac-redefines-builtin-role');
        expect(p(y).level).toBe('privileged');
      },
    );

    it('a Role named system:* is flagged too', () => {
      const y = `${OWN_NS}apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: { name: "system:leader-locking", namespace: oct-x }\nrules: ${HARMLESS}`;
      expect(p(y).findings.map((f) => f.id)).toContain('rbac-redefines-builtin-role');
      expect(p(y).level).toBe('privileged');
    });

    it('rules aggregated into the built-in roles are judged by content', () => {
      const label = (to: string) => `rbac.authorization.k8s.io/aggregate-to-${to}: "true"`;
      const bound = (rules: string, to: string) => `${OWN_NS}${cr('agg', rules, label(to))}\n---${rb('oct-x', 'ClusterRole', 'agg')}`;
      for (const to of ['view', 'edit', 'admin', 'cluster-reader']) {
        const secrets = p(bound(`[{ apiGroups: [""], resources: [secrets], verbs: [get] }]`, to));
        expect(secrets.findings.find((f) => f.id === 'rbac-aggregates-into-builtin')?.level).toBe('privileged');
        expect(secrets.level).toBe('privileged');
        const exec = p(bound(`[{ apiGroups: [""], resources: [pods/exec], verbs: [get] }]`, to));
        expect(exec.findings.find((f) => f.id === 'rbac-aggregates-into-builtin')?.level).toBe('privileged');
      }
      expect(p(bound(`[{ apiGroups: [example.io], resources: [widgets], verbs: [get, list] }]`, 'view')).findings.find((f) => f.id === 'rbac-aggregates-into-builtin')?.level).toBe('cluster-read');
    });

    it('keys the platform-namespace write finding by kind, namespace and name', () => {
      const write = `[{ apiGroups: [""], resources: [configmaps], verbs: [update] }]`;
      const role = (ns: string) => `apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: { name: r, namespace: ${ns} }\nrules: ${write}\n---\n`;
      const y = `${OWN_NS}${role('openshift-config')}${role('openshift-storage')}${cr('crole', write)}\n---${rb('openshift-monitoring', 'ClusterRole', 'crole')}`;
      expect(findingKeys(p(y)).filter((k) => k.startsWith('rbac-platform-namespace-write'))).toEqual([
        'rbac-platform-namespace-write ClusterRole/openshift-monitoring/crole',
        'rbac-platform-namespace-write Role/openshift-config/r',
        'rbac-platform-namespace-write Role/openshift-storage/r',
      ]);
    });

    it.each([
      ['system:authenticated', 'read-only', `[{ apiGroups: [""], resources: [configmaps], resourceNames: [policy], verbs: [get] }]`, 'cluster-read'],
      ['system:serviceaccounts', 'writes', `[{ apiGroups: [""], resources: [configmaps], verbs: [update] }]`, 'privileged'],
      ['system:unauthenticated', 'read-only', `[{ apiGroups: [""], resources: [configmaps], verbs: [get] }]`, 'cluster-read'],
    ])('a binding to %s (%s) is flagged in any namespace', (group, _what, rules, level) => {
      const subjects = `[{ kind: Group, apiGroup: rbac.authorization.k8s.io, name: "${group}" }]`;
      const y = `${OWN_NS}apiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata: { name: r, namespace: oct-x }\nrules: ${rules}\n---${rb('oct-x', 'Role', 'r', subjects)}`;
      const f = p(y).findings.find((x) => x.id === 'rbac-binds-broad-group');
      expect(f?.severity).toBe('high');
      expect(f?.level).toBe(level);
    });

    it('a cluster-wide binding of a broad group to edit is privileged', () => {
      const y = `apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRoleBinding\nmetadata: { name: everyone }\nroleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: edit }\nsubjects: [{ kind: Group, apiGroup: rbac.authorization.k8s.io, name: "system:authenticated" }]`;
      expect(p(y).findings.find((x) => x.id === 'rbac-binds-broad-group')?.level).toBe('privileged');
    });

    it('the kube-system extension-apiserver-authentication-reader binding is cluster-read, not privileged', () => {
      const y = `${OWN_NS}${rb('kube-system', 'Role', 'extension-apiserver-authentication-reader')}`;
      expect(p(y).findings.find((f) => f.id === 'rbac-binds-external-role')?.level).toBe('cluster-read');
      expect(p(y).level).toBe('cluster-read');
      // Any other unknown Role there stays privileged.
      expect(p(`${OWN_NS}${rb('kube-system', 'Role', 'something-else')}`).level).toBe('privileged');
    });
  });

  it('flags namespaces that skip pod security', () => {
    const y = `
apiVersion: v1
kind: Namespace
metadata: { name: oct-x, labels: { openshift.io/run-level: "0" } }`;
    expect(ids(y)).toContain('namespace-privileged');
    expect(lvl(y)).toBe('privileged');
  });

  it('treats aggregationRule and aggregate-to labels as privileged', () => {
    const agg = `
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: agg }
aggregationRule: { clusterRoleSelectors: [{ matchLabels: { rbac.authorization.k8s.io/aggregate-to-admin: "true" } }] }
rules: []${crb('agg')}`;
    expect(ids(agg)).toContain('rbac-aggregation-rule');
    expect(lvl(agg)).toBe('privileged');
    const into = `
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: into, labels: { rbac.authorization.k8s.io/aggregate-to-edit: "true" } }
rules: [{ apiGroups: [""], resources: [configmaps], verbs: [create] }]`;
    expect(ids(into)).toContain('rbac-aggregates-into-builtin');
    expect(lvl(into)).toBe('privileged');
  });

  it('judges RBAC in platform namespaces like cluster-wide RBAC', () => {
    const y = `
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: r, namespace: openshift-config }
rules: [{ apiGroups: [""], resources: [secrets], verbs: [get] }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: r, namespace: openshift-config }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: r }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]`;
    const p = deriveProfile(y);
    expect(p.findings.find((f) => f.id === 'rbac-cluster-secrets-read')?.object).toBe('Role/r');
    expect(p.level).toBe('privileged');
    const adminInKubeSystem = `
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: b, namespace: kube-system }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: admin }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]`;
    expect(lvl(adminInKubeSystem)).toBe('privileged');
  });

  it.each([
    ['pods/* exec', '[{ apiGroups: [""], resources: ["*/exec"], verbs: [create] }]', 'rbac-cluster-pods-exec'],
    ['serviceaccount tokens', '[{ apiGroups: [""], resources: [serviceaccounts/token], verbs: [create] }]', 'rbac-cluster-sa-token'],
    ['SCC update', '[{ apiGroups: [security.openshift.io], resources: [securitycontextconstraints], verbs: [patch] }]', 'rbac-scc-write'],
    ['webhooks', '[{ apiGroups: [admissionregistration.k8s.io], resources: [mutatingwebhookconfigurations], verbs: [create] }]', 'rbac-cluster-admission-write'],
    ['VAP binding delete', '[{ apiGroups: [admissionregistration.k8s.io], resources: [validatingadmissionpolicybindings], verbs: [delete] }]', 'rbac-cluster-admission-write'],
    ['CRD patch', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [get, patch] }]', 'rbac-cluster-crd-write'],
    ['CRD update', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [update] }]', 'rbac-cluster-crd-write'],
    ['CRD create', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [create] }]', 'rbac-cluster-crd-write'],
    ['CRD delete', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [delete] }]', 'rbac-cluster-crd-write'],
    ['CRD deletecollection', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [deletecollection] }]', 'rbac-cluster-crd-write'],
    ['CRD any verb', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: ["*"] }]', 'rbac-cluster-crd-write'],
    ['CRD by group wildcard', '[{ apiGroups: ["*"], resources: [customresourcedefinitions], verbs: [patch] }]', 'rbac-cluster-crd-write'],
    ['every apiextensions resource', '[{ apiGroups: [apiextensions.k8s.io], resources: ["*"], verbs: [update] }]', 'rbac-cluster-crd-write'],
    ['PV create', '[{ apiGroups: [""], resources: [persistentvolumes], verbs: [create] }]', 'rbac-cluster-pv-create'],
    ['workload patch', '[{ apiGroups: [apps], resources: [daemonsets], verbs: [patch] }]', 'rbac-cluster-workload-create'],
    ['ephemeral containers', '[{ apiGroups: [""], resources: [pods/ephemeralcontainers], verbs: [patch] }]', 'rbac-cluster-workload-create'],
    ['node proxy', '[{ apiGroups: [""], resources: [nodes/proxy], verbs: [get] }]', 'rbac-cluster-nodes-proxy'],
    ['groups', '[{ apiGroups: [user.openshift.io], resources: [groups], verbs: [update] }]', 'rbac-cluster-identity-write'],
    ['CSR approval', '[{ apiGroups: [certificates.k8s.io], resources: [certificatesigningrequests/approval], verbs: [update] }]', 'rbac-cluster-csr-approve'],
  ])('rates %s as privileged', (_name, rules, id) => {
    const y = clusterRole('r', rules);
    expect(ids(y)).toContain(id);
    expect(lvl(y)).toBe('privileged');
  });

  it('rbac-cluster-crd-write: high, privileged, cluster-wide only; reading CRDs is not it', () => {
    const write = clusterRole('r', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [patch] }]');
    expect(deriveProfile(write).findings.find((f) => f.id === 'rbac-cluster-crd-write')).toEqual({
      id: 'rbac-cluster-crd-write',
      severity: 'high',
      object: 'ClusterRole/r',
      level: 'privileged',
      message: "Can create, change or delete CustomResourceDefinitions (can redefine any API at runtime, the platform's and other tools' included).",
    });
    const read = clusterRole('r', '[{ apiGroups: [apiextensions.k8s.io], resources: [customresourcedefinitions], verbs: [get, list, watch] }]');
    expect(ids(read)).not.toContain('rbac-cluster-crd-write');
    expect(lvl(read)).toBe('cluster-read');
    // Another group's "customresourcedefinitions" isn't the API server's.
    expect(ids(clusterRole('r', '[{ apiGroups: [example.io], resources: [customresourcedefinitions], verbs: [patch] }]'))).not.toContain('rbac-cluster-crd-write');
  });

  it('shows new or changed bindings in the update diff', () => {
    const prev = clusterRole('r', '[{ apiGroups: [""], resources: [configmaps], verbs: [get] }]');
    const next = `${prev}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: extra }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }
subjects: [{ kind: ServiceAccount, name: sa, namespace: oct-x }]`;
    const diff = rbacDiff(prev, next);
    expect(diff).toEqual([
      { role: 'ClusterRoleBinding/extra', added: ['grants ClusterRole cluster-admin', 'to ServiceAccount oct-x/sa'], removed: [] },
    ]);
  });
});

describe('own-namespace exemptions cannot be claimed', () => {
  const withNs = (ns: string) => `
apiVersion: v1
kind: Namespace
metadata: { name: ${ns} }
---
apiVersion: v1
kind: ConfigMap
metadata: { name: community-tools-policy, namespace: ${ns} }`;
  it('a Namespace document for oct-storefront or a platform namespace does not exempt the bundle', () => {
    expect(deriveProfile(withNs('oct-storefront')).findings.map((f) => f.id)).toContain('object-in-storefront-namespace');
    expect(deriveProfile(withNs('openshift-config')).findings.map((f) => f.id)).toContain('object-in-platform-namespace');
    expect(deriveProfile(withNs('oct-storefront')).level).toBe('privileged');
  });
  it('only the explicit option lets the storefront own its namespace', () => {
    expect(deriveProfile(withNs('oct-storefront'), { ownsStorefrontNamespace: true }).level).toBe('plugin');
    expect(deriveProfile(withNs('openshift-config'), { ownsStorefrontNamespace: true }).level).toBe('privileged');
  });

  // A bundle that "creates" an existing team namespace and binds admin there.
  const TEAM = `
apiVersion: v1
kind: Namespace
metadata: { name: team-a }
---
apiVersion: v1
kind: ServiceAccount
metadata: { name: sa, namespace: team-a }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: sa-admin, namespace: team-a }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: admin }
subjects: [{ kind: ServiceAccount, name: sa, namespace: team-a }]
`;
  it('a Namespace document is the bundle\'s own unless the preflight found it existing and foreign', () => {
    expect(deriveProfile(TEAM).level).toBe('namespaced');
    const foreign = deriveProfile(TEAM, { foreignNamespaces: ['team-a'] });
    expect(foreign.level).toBe('cluster-write');
    expect(foreign.findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(['rbac-binds-builtin-admin', 'object-outside-own-namespace']),
    );
  });
  it('foreign namespaces only affect the namespaces listed', () => {
    expect(deriveProfile(TEAM, { foreignNamespaces: ['team-b'] }).level).toBe('namespaced');
    expect(deriveProfile(withNs('oct-storefront'), { ownsStorefrontNamespace: true, foreignNamespaces: [] }).level).toBe('plugin');
  });
});
