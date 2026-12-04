import { describe, expect, it } from 'vitest';
import { declarationMismatches, nonResourceRules, parseSecurity, securityToJson, undeclaredPrivileged, undeclaredRules } from '../security-spec';
import { deriveProfile } from '../security-profile';
import { load } from 'js-yaml';
import { mergePublicIntoTool, parseSingleTool, parseToolList, toCommunityYaml, toolFromPublic } from '../parse-tools';
import { storefrontBlocker } from '../bundle-check';

const FULL = `
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata:
  name: oct-demo
spec:
  displayName: Demo
  description: "A demo"
  category: network
  consolePlugin: oct-demo
  security:
    schema: 1
    level: namespaced
    summary: "Reads NNCPs"
    contact: https://github.com/example/oct-demo/security/advisories
    backend:
      services: [oct-demo-backend]
      auth: ssar
      authModeDefault: enforce
      publicPaths: [/healthz]
    network:
      ingress: console-only
      networkPolicy: true
      routes: []
      egress: [{ host: quay.io, why: images }]
    rbac:
      rules:
        - apiGroups: [nmstate.io]
          resources: [nodenetworkconfigurationpolicies]
          verbs: [get, list]
          why: show current policies
    privileged:
      scc: []
      hostAccess: []
      runtimeCreates: [{ kind: SecurityContextConstraints, name: oct-demo, cleanup: deleted on uninstall, why: dhcp }]
    secrets: { access: none }
    supplyChain: { digestPinned: true, signed: none }
    futureKey: { anything: [1, 2] }
  versions:
    - version: "1.0.0"
      openshift: ["4.21", "4.22"]
      image: quay.io/example/oct-demo:1.0.0-ocp4.22
      minStorefront: "1.6.0"
      security: { schema: 1, level: cluster-read }
`;

describe('parseSecurity', () => {
  it('is undefined when absent and never throws on junk', () => {
    const w: string[] = [];
    expect(parseSecurity(undefined, w)).toBeUndefined();
    expect(parseSecurity('nope', w)).toBeUndefined();
    expect(parseSecurity([1], w)).toBeUndefined();
    expect(w).toHaveLength(2);
  });

  it('drops invalid enum values with a warning', () => {
    const w: string[] = [];
    const s = parseSecurity({ level: 'root', backend: { auth: 'magic', services: 'x' } }, w);
    expect(s).toEqual({ schema: 1, backend: { services: [], publicPaths: [] } });
    expect(w.join(' ')).toMatch(/level "root"/);
  });

  it('keeps unknown keys in extra and caps their size', () => {
    const w: string[] = [];
    expect(parseSecurity({ newThing: { a: 1 } }, w)?.extra).toEqual({ newThing: { a: 1 } });
    expect(parseSecurity({ big: 'x'.repeat(20000) }, w)?.extra).toBeUndefined();
    expect(w.join(' ')).toMatch(/16 KB/);
  });

  it('keeps "" (the core API group) in declared rules', () => {
    const s = parseSecurity({ rbac: { rules: [{ apiGroups: ['', 'apps'], resources: ['pods'], verbs: ['get'] }] } });
    expect(s?.rbac?.rules[0].apiGroups).toEqual(['', 'apps']);
  });

  it('warns on a newer schema but keeps the block', () => {
    const w: string[] = [];
    expect(parseSecurity({ schema: 2, level: 'plugin' }, w)?.level).toBe('plugin');
    expect(w.join(' ')).toMatch(/schema 2/);
  });

  it('securityToJson merges extra back without overriding known keys', () => {
    expect(securityToJson({ schema: 1, level: 'plugin', extra: { level: 'x', more: true } })).toEqual({
      schema: 1,
      level: 'plugin',
      more: true,
    });
  });
});

describe('catalog round-trip', () => {
  it('parses, serializes and re-parses spec.security without loss', () => {
    const [tool] = parseToolList(FULL, 'community');
    expect(tool.spec.security?.level).toBe('namespaced');
    expect(tool.spec.security?.rbac?.rules[0].why).toBe('show current policies');
    expect(tool.spec.security?.extra).toEqual({ futureKey: { anything: [1, 2] } });
    expect(tool.spec.versions?.[0].minStorefront).toBe('1.6.0');
    expect(tool.spec.versions?.[0].security?.level).toBe('cluster-read');

    const yaml = toCommunityYaml([tool]);
    const [again] = parseToolList(yaml, 'community');
    expect(again.spec.security).toEqual(tool.spec.security);
    // (the serializer already fills in the default channel; unrelated to security)
    expect(again.spec.versions?.[0].security).toEqual(tool.spec.versions?.[0].security);
    expect(again.spec.versions?.[0].minStorefront).toBe('1.6.0');
    expect(toCommunityYaml([again])).toBe(yaml);
  });

  it('serializes a tool without security exactly as before', () => {
    const plain = FULL.replace(/  security:[\s\S]*?(?=  versions:)/, '').replace(/      minStorefront.*\n      security.*\n/, '');
    const [tool] = parseToolList(plain, 'community');
    expect(tool.spec.security).toBeUndefined();
    const yaml = toCommunityYaml([tool]);
    expect(yaml).not.toMatch(/security|minStorefront/);
  });
});

describe('public catalog merge', () => {
  const [bundled] = parseToolList(FULL, 'community');

  it('keeps the bundled declaration when the public entry has none', () => {
    const merged = mergePublicIntoTool(bundled, { id: 'oct-demo', versions: [{ version: '1.0.0', openshift: '4.22' }] });
    expect(merged.spec.security?.level).toBe('namespaced');
    expect(merged.spec.versions?.[0].security?.level).toBe('cluster-read');
    expect(merged.spec.versions?.[0].minStorefront).toBe('1.6.0');
  });

  it('lets a public declaration win', () => {
    const merged = mergePublicIntoTool(bundled, { id: 'oct-demo', security: { schema: 1, level: 'privileged' } });
    expect(merged.spec.security?.level).toBe('privileged');
  });

  it('parses a declaration on a public-only tool', () => {
    const tool = toolFromPublic({ id: 'oct-new', security: { level: 'plugin' } });
    expect(tool?.spec.security).toEqual({ schema: 1, level: 'plugin' });
  });
});

describe('parseSingleTool warnings', () => {
  const external = (extra: string) => `
apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata: { name: oct-ext }
spec:
  consolePlugin: oct-ext
  versions: [{ version: "1.0.0", openshift: "4.22", image: "quay.io/x/oct-ext:1.0.0-ocp4.22" }]
${extra}`;

  it('warns, but does not fail, when undeclared', () => {
    const r = parseSingleTool(external(''));
    expect(r.error).toBeUndefined();
    expect(r.warnings?.join(' ')).toMatch(/No spec.security/);
  });

  it('warns, but does not fail, on a malformed block', () => {
    const r = parseSingleTool(external('  security: "everything"'));
    expect(r.error).toBeUndefined();
    expect(r.tool).toBeDefined();
    expect(r.warnings?.join(' ')).toMatch(/must be a mapping/);
  });

  it('has no warnings for a valid declaration', () => {
    const r = parseSingleTool(external('  security: { level: plugin }'));
    expect(r.warnings).toEqual([]);
  });
});

describe('storefrontBlocker', () => {
  it('blocks only rows that need a newer storefront', () => {
    expect(storefrontBlocker('Demo', '1.5.17', undefined)).toBe('');
    expect(storefrontBlocker('Demo', '1.5.17', '1.5.17')).toBe('');
    expect(storefrontBlocker('Demo', '1.6.0', '1.5.0')).toBe('');
    expect(storefrontBlocker('Demo', '1.5.17', '1.6.0')).toMatch(/needs storefront 1.6.0/);
  });
});

describe('declaration comparisons for module CI', () => {
  const bundle = `apiVersion: v1
kind: Namespace
metadata: { name: oct-x }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: x }
rules:
  - { apiGroups: [kubevirt.io], resources: [virtualmachines/start], verbs: [update] }
  - { apiGroups: [""], resources: [secrets], resourceNames: [a, b], verbs: [get] }
  - { nonResourceURLs: [/metrics], verbs: [get] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata: { name: x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: x }
subjects: [{ kind: ServiceAccount, name: x, namespace: oct-x }]
`;
  const spec = (rules: string) => parseSecurity(load(`schema: 1\nlevel: cluster-write\nrbac:\n  rules:\n${rules}`))!;

  it('matches subresources as RBAC does, and names by a rule without names or with each name', () => {
    const p = deriveProfile(bundle);
    const names = '    - { apiGroups: [""], resources: [secrets], resourceNames: [a], verbs: [get] }\n';
    // A declared resource doesn't cover its subresources (pods doesn't cover pods/exec).
    expect(undeclaredRules(p, spec(`    - { apiGroups: [kubevirt.io], resources: [virtualmachines], verbs: [update] }\n${names}`))).toEqual([
      'ClusterRole/x (cluster-wide): kubevirt.io/virtualmachines/start update',
      'ClusterRole/x (cluster-wide): core/secrets get b',
    ]);
    for (const res of ['virtualmachines/start', 'virtualmachines/*', '"*/start"']) {
      expect(undeclaredRules(p, spec(`    - { apiGroups: [kubevirt.io], resources: [${res}], verbs: [update] }\n${names}`))).toEqual(['ClusterRole/x (cluster-wide): core/secrets get b']);
    }
    expect(undeclaredRules(p, spec('    - { apiGroups: ["*"], resources: ["*"], verbs: ["*"] }\n'))).toEqual([]);
    // Non-resource URLs can't be declared at all.
    expect(nonResourceRules(p)).toEqual(['ClusterRole/x (cluster-wide): get on /metrics']);
  });

  it('reports SCCs and host access that spec.security.privileged does not list', () => {
    const host = `apiVersion: apps/v1
kind: Deployment
metadata: { name: d, namespace: oct-x }
spec:
  template:
    spec:
      hostNetwork: true
      containers: [{ name: c, image: quay.io/x/y:1 }]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: scc, namespace: oct-x }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: system:openshift:scc:privileged }
subjects: [{ kind: ServiceAccount, name: x, namespace: oct-x }]
`;
    const p = deriveProfile(`${bundle}---\n${host}`);
    expect(undeclaredPrivileged(p, { schema: 1 })).toEqual([
      "uses SCC privileged, which spec.security.privileged.scc doesn't list",
      "host access hostNetwork (Deployment/d), which spec.security.privileged.hostAccess doesn't list",
    ]);
    expect(undeclaredPrivileged(p, { schema: 1, privileged: { scc: ['privileged'], hostAccess: ['hostNetwork'], runtimeCreates: [] } })).toEqual([]);
  });

  it('reports a level above the declared one and unlisted Routes, as security-check does', () => {
    const route = 'apiVersion: route.openshift.io/v1\nkind: Route\nmetadata: { name: r, namespace: oct-x }\nspec: { to: { name: s }, tls: {} }\n';
    const p = deriveProfile(`${bundle}---\n${route}`);
    expect(declarationMismatches(p, { schema: 1, level: 'cluster-write' })).toEqual(['Route r is not listed in spec.security.network.routes (say why it is needed)']);
    expect(declarationMismatches(p, { schema: 1, level: 'cluster-write', network: { routes: [{ name: 'r', paths: [] }], egress: [] } })).toEqual([]);
    expect(declarationMismatches(deriveProfile(bundle), { schema: 1, level: 'namespaced' })).toEqual(['declares level namespaced, but the bundle needs cluster-write']);
  });
});
