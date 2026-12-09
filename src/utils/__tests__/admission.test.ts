import { dump } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { admissionProblems, admissionTargetCrds, checkAdmission, reservedApiGroup } from '../admission';
import { deriveProfile } from '../security-profile';

type Obj = Record<string, any>;

/** A tool with one CRD (widgets.example.io), a webhook Service in its own namespace, and one of each admission kind. */
function bundle(): Obj[] {
  return [
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'oct-w' } },
    {
      apiVersion: 'apiextensions.k8s.io/v1',
      kind: 'CustomResourceDefinition',
      metadata: { name: 'widgets.example.io' },
      spec: {
        group: 'example.io',
        names: { kind: 'Widget', plural: 'widgets' },
        scope: 'Namespaced',
        versions: [{ name: 'v1', served: true, storage: true, schema: { openAPIV3Schema: { type: 'object' } } }],
      },
    },
    { apiVersion: 'v1', kind: 'Service', metadata: { name: 'webhook', namespace: 'oct-w' }, spec: { ports: [{ port: 443, targetPort: 9443 }], selector: { app: 'oct-w-webhook' } } },
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'writers', namespace: 'oct-w' }, data: { who: 'oct-w' } },
    {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: 'ValidatingWebhookConfiguration',
      metadata: { name: 'oct-w', annotations: { 'service.beta.openshift.io/inject-cabundle': 'true' } },
      webhooks: [
        {
          name: 'vwidget.example.io',
          admissionReviewVersions: ['v1'],
          clientConfig: { service: { name: 'webhook', namespace: 'oct-w', path: '/validate' } },
          rules: [{ apiGroups: ['example.io'], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['widgets', 'widgets/status'] }],
          sideEffects: 'None',
          failurePolicy: 'Fail',
        },
      ],
    },
    {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: 'MutatingWebhookConfiguration',
      metadata: { name: 'oct-w' },
      webhooks: [
        {
          name: 'mwidget.example.io',
          admissionReviewVersions: ['v1'],
          clientConfig: { service: { name: 'webhook', namespace: 'oct-w', path: '/mutate' } },
          rules: [{ apiGroups: ['example.io'], apiVersions: ['v1'], operations: ['CREATE'], resources: ['widgets'] }],
          sideEffects: 'NoneOnDryRun',
        },
      ],
    },
    {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: 'ValidatingAdmissionPolicy',
      metadata: { name: 'widget-writers' },
      spec: {
        failurePolicy: 'Fail',
        paramKind: { apiVersion: 'v1', kind: 'ConfigMap' },
        matchConstraints: { resourceRules: [{ apiGroups: ['example.io'], apiVersions: ['*'], operations: ['CREATE'], resources: ['widgets'] }] },
        validations: [{ expression: 'request.userInfo.username == params.data.who' }],
      },
    },
    {
      apiVersion: 'admissionregistration.k8s.io/v1',
      kind: 'ValidatingAdmissionPolicyBinding',
      metadata: { name: 'widget-writers' },
      spec: { policyName: 'widget-writers', validationActions: ['Deny'], paramRef: { name: 'writers', namespace: 'oct-w', parameterNotFoundAction: 'Deny' } },
    },
  ];
}

const find = (docs: Obj[], kind: string) => docs.find((d) => d.kind === kind)!;
const webhook = (docs: Obj[], kind = 'ValidatingWebhookConfiguration') => find(docs, kind).webhooks[0];
/** The problems after `edit` changed the bundle. */
const after = (edit: (docs: Obj[]) => void) => {
  const docs = bundle();
  edit(docs);
  return admissionProblems(docs);
};

describe('admission objects limited to the bundle\'s own CRDs: accepted', () => {
  it('accepts webhooks, a policy and its binding that keep to the bundle\'s CRDs and Services', () => {
    expect(admissionProblems(bundle())).toEqual([]);
    expect(checkAdmission(bundle())).toEqual([
      {
        object: 'ValidatingWebhookConfiguration/oct-w',
        kind: 'ValidatingWebhookConfiguration',
        checks: ['widgets.example.io', 'widgets/status.example.io'],
        crds: ['widgets.example.io'],
        via: 'Service oct-w/webhook',
        problems: [],
      },
      {
        object: 'MutatingWebhookConfiguration/oct-w',
        kind: 'MutatingWebhookConfiguration',
        checks: ['widgets.example.io'],
        crds: ['widgets.example.io'],
        via: 'Service oct-w/webhook',
        problems: [],
      },
      { object: 'ValidatingAdmissionPolicy/widget-writers', kind: 'ValidatingAdmissionPolicy', checks: ['widgets.example.io'], crds: ['widgets.example.io'], via: undefined, problems: [] },
      {
        object: 'ValidatingAdmissionPolicyBinding/widget-writers',
        kind: 'ValidatingAdmissionPolicyBinding',
        checks: ['widgets.example.io'],
        crds: ['widgets.example.io'],
        via: 'ValidatingAdmissionPolicy widget-writers',
        problems: [],
      },
    ]);
  });

  it('accepts parameters of one of the bundle\'s own CRDs, and a bundle with no admission objects', () => {
    expect(
      after((docs) => {
        find(docs, 'ValidatingAdmissionPolicy').spec.paramKind = { apiVersion: 'example.io/v1', kind: 'Widget' };
        delete find(docs, 'ValidatingAdmissionPolicyBinding').spec.paramRef.namespace;
      }),
    ).toEqual([]);
    expect(admissionProblems(bundle().filter((d) => !d.kind.includes('Webhook') && !d.kind.includes('Admission')))).toEqual([]);
  });

  it('derives cluster-write with an info finding for each admission object', () => {
    const p = deriveProfile(bundle().map((d) => dump(d)).join('---\n'));
    expect(p.level).toBe('cluster-write');
    expect(p.findings.filter((f) => f.id === 'admission-own-groups').map((f) => [f.severity, f.object])).toEqual([
      ['info', 'ValidatingWebhookConfiguration/oct-w'],
      ['info', 'MutatingWebhookConfiguration/oct-w'],
      ['info', 'ValidatingAdmissionPolicy/widget-writers'],
      ['info', 'ValidatingAdmissionPolicyBinding/widget-writers'],
    ]);
    expect(p.findings.find((f) => f.object === 'MutatingWebhookConfiguration/oct-w')?.message).toBe(
      "Can change and check requests for widgets.example.io (the bundle's own CustomResourceDefinitions) through Service oct-w/webhook.",
    );
    expect(p.admission.every((a) => a.ok)).toBe(true);
  });
});

describe('admission objects limited to the bundle\'s own CRDs: refused', () => {
  it('a wildcard API group or resource', () => {
    expect(after((docs) => (webhook(docs).rules[0].apiGroups = ['*']))).toEqual([
      'ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io rules[0]: apiGroups "*" matches every API group; name the groups of this bundle\'s CustomResourceDefinitions',
    ]);
    expect(after((docs) => (webhook(docs).rules[0].resources = ['*/status']))).toEqual([
      'ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io rules[0]: resources "*/status" matches every resource of its groups; name this bundle\'s CustomResourceDefinitions (a subresource such as <plural>/status is fine)',
    ]);
  });

  it('a foreign group: the core group (pods, Secrets) or apps', () => {
    expect(
      after((docs) => {
        webhook(docs).rules[0].apiGroups = [''];
        webhook(docs).rules[0].resources = ['pods'];
      }),
    ).toEqual([
      'ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io rules[0]: API group "" (the core group: pods, Secrets, ConfigMaps...) is not the group of a CustomResourceDefinition in this bundle; an admission object may check only the bundle\'s own resources',
    ]);
    expect(
      after((docs) => (find(docs, 'ValidatingAdmissionPolicy').spec.matchConstraints.resourceRules[0].apiGroups = ['example.io', 'apps'])),
    ).toEqual([
      'ValidatingAdmissionPolicy/widget-writers: matchConstraints.resourceRules[0]: API group "apps" is not the group of a CustomResourceDefinition in this bundle; an admission object may check only the bundle\'s own resources',
    ]);
  });

  it("a resource of the bundle's group that the bundle doesn't define (another tool's CRD in the same group)", () => {
    expect(after((docs) => webhook(docs, 'MutatingWebhookConfiguration').rules[0].resources.push('gadgets'))).toEqual([
      'MutatingWebhookConfiguration/oct-w: webhook mwidget.example.io rules[0]: resource "gadgets" of group "example.io" is not a CustomResourceDefinition in this bundle (it defines widgets)',
    ]);
  });

  it('rules without groups or resources', () => {
    expect(after((docs) => delete webhook(docs).rules[0].apiGroups)).toEqual([
      "ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io rules[0] names no apiGroups: list the API groups of this bundle's CustomResourceDefinitions",
    ]);
  });

  it('a webhook with clientConfig.url', () => {
    expect(after((docs) => (webhook(docs).clientConfig = { url: 'https://hooks.example.com/validate' }))).toEqual([
      "ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: clientConfig.url sends admission requests to an address outside the bundle; use clientConfig.service with a Service of this bundle in the tool's own namespace",
    ]);
  });

  it("a webhook Service outside the bundle's namespaces, or not in the bundle", () => {
    expect(after((docs) => (webhook(docs).clientConfig.service.namespace = 'openshift-config'))).toEqual([
      "ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: clientConfig.service is in namespace openshift-config, which this bundle doesn't create; put the webhook's Service in the tool's own namespace",
    ]);
    // A Service there in the bundle doesn't make the namespace the bundle's.
    expect(
      after((docs) => {
        find(docs, 'Service').metadata.namespace = 'team-a';
        webhook(docs).clientConfig.service.namespace = 'team-a';
      }),
    ).toContain(
      "ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: clientConfig.service is in namespace team-a, which this bundle doesn't create; put the webhook's Service in the tool's own namespace",
    );
    expect(after((docs) => (webhook(docs).clientConfig.service.name = 'other'))).toEqual([
      'ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: clientConfig.service oct-w/other is not a Service in this bundle; ship the Service with the webhook',
    ]);
  });

  it('a webhook with side effects', () => {
    for (const sideEffects of ['Some', undefined]) {
      expect(after((docs) => (webhook(docs).sideEffects = sideEffects))).toEqual([
        `ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: sideEffects ${sideEffects || '(unset)'}; set sideEffects: None (or NoneOnDryRun): the webhook may change nothing but its answer`,
      ]);
    }
  });

  it('a binding that names a policy the bundle lacks', () => {
    expect(after((docs) => (find(docs, 'ValidatingAdmissionPolicyBinding').spec.policyName = 'openshift-policy'))).toEqual([
      'ValidatingAdmissionPolicyBinding/widget-writers: policyName openshift-policy is not a ValidatingAdmissionPolicy in this bundle; a binding may bind only the bundle\'s own policies',
    ]);
  });

  it("parameters outside the tool's own namespace, from each request's namespace, or of a kind like Secret", () => {
    expect(after((docs) => (find(docs, 'ValidatingAdmissionPolicyBinding').spec.paramRef.namespace = 'kube-system'))).toEqual([
      "ValidatingAdmissionPolicyBinding/widget-writers: paramRef.namespace kube-system is not a namespace this bundle creates; keep the parameters in the tool's own namespace",
    ]);
    expect(after((docs) => delete find(docs, 'ValidatingAdmissionPolicyBinding').spec.paramRef.namespace)).toEqual([
      "ValidatingAdmissionPolicyBinding/widget-writers: paramRef has no namespace, so the ConfigMap parameters would be read from each request's namespace; set paramRef.namespace to the tool's own namespace",
    ]);
    expect(after((docs) => (find(docs, 'ValidatingAdmissionPolicy').spec.paramKind = { apiVersion: 'v1', kind: 'Secret' }))).toEqual([
      "ValidatingAdmissionPolicy/widget-writers: paramKind v1/Secret: parameters must be one of this bundle's CustomResourceDefinitions or a ConfigMap in the tool's own namespace (a policy's messages can show parameter values)",
    ]);
  });

  it('derives privileged with a high finding for an object that breaks the rule', () => {
    const docs = bundle();
    webhook(docs).rules[0].apiGroups = [''];
    const p = deriveProfile(docs.map((d) => dump(d)).join('---\n'));
    expect(p.level).toBe('privileged');
    const f = p.findings.find((x) => x.id === 'admission-outside-own-groups');
    expect(f).toMatchObject({ severity: 'high', object: 'ValidatingWebhookConfiguration/oct-w', level: 'privileged' });
    expect(f?.message).toContain('the storefront refuses it');
    expect(p.admission.find((a) => a.object === 'ValidatingWebhookConfiguration/oct-w')?.ok).toBe(false);
  });
});

describe('admission objects: reserved groups, reserved names, webhook Services, conversion webhooks', () => {
  /** A bundle that copies platform CRDs and checks them with a webhook of its own. */
  const platform = () => {
    const docs = bundle();
    docs.push(
      ...[
        ['machineconfigs', 'machineconfiguration.openshift.io', 'MachineConfig'],
        ['routes', 'route.openshift.io', 'Route'],
      ].map(([plural, group, kind]) => ({
        apiVersion: 'apiextensions.k8s.io/v1',
        kind: 'CustomResourceDefinition',
        metadata: { name: `${plural}.${group}` },
        spec: { group, names: { kind, plural }, scope: 'Cluster', versions: [{ name: 'v1', served: true, storage: true }] },
      })),
    );
    webhook(docs).rules = [
      { apiGroups: ['machineconfiguration.openshift.io'], apiVersions: ['v1'], operations: ['CREATE'], resources: ['machineconfigs'] },
      { apiGroups: ['route.openshift.io'], apiVersions: ['v1'], operations: ['CREATE'], resources: ['routes'] },
    ];
    return docs;
  };
  const reserved = (g: string) =>
    `API group "${g}" is reserved for Kubernetes, OpenShift or a platform operator, so an admission object may not check it, even through a CustomResourceDefinition in this bundle (use a group of your own, such as <tool>.<your domain>)`;

  it('reservedApiGroup: a reserved group, or a subgroup of one; not a lookalike', () => {
    for (const g of ['k8s.io', 'apps.k8s.io', 'cluster.x-k8s.io', 'route.openshift.io', 'monitoring.coreos.com', 'kubevirt.io', 'k8s.cni.cncf.io', 'k8s.ovn.org', 'ceph.rook.io', 'Operators.CoreOS.com']) {
      expect(reservedApiGroup(g)).toBe(true);
    }
    for (const g of ['example.io', 'notk8s.io', 'myopenshift.io.example.com', 'chronos.ocp.run']) expect(reservedApiGroup(g)).toBe(false);
  });

  it("refuses a webhook on a platform CRD the bundle copies (its group is reserved), even though the CRD is in the bundle", () => {
    expect(admissionProblems(platform())).toEqual([
      `ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io rules[0]: ${reserved('machineconfiguration.openshift.io')}`,
      `ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io rules[1]: ${reserved('route.openshift.io')}`,
    ]);
    const p = deriveProfile(platform().map((d) => dump(d)).join('---\n'));
    expect(p.level).toBe('privileged');
    expect(p.findings.find((f) => f.object === 'ValidatingWebhookConfiguration/oct-w')?.id).toBe('admission-outside-own-groups');
  });

  it('refuses parameters of a reserved group, even from a CRD in the bundle', () => {
    expect(
      after((docs) => {
        docs.push({
          apiVersion: 'apiextensions.k8s.io/v1',
          kind: 'CustomResourceDefinition',
          metadata: { name: 'clusterversions.config.openshift.io' },
          spec: { group: 'config.openshift.io', names: { kind: 'ClusterVersion', plural: 'clusterversions' }, scope: 'Cluster', versions: [] },
        });
        find(docs, 'ValidatingAdmissionPolicy').spec.paramKind = { apiVersion: 'config.openshift.io/v1', kind: 'ClusterVersion' };
        delete find(docs, 'ValidatingAdmissionPolicyBinding').spec.paramRef.namespace;
      }),
    ).toEqual([`ValidatingAdmissionPolicy/widget-writers: paramKind config.openshift.io/v1/ClusterVersion: ${reserved('config.openshift.io')}`]);
  });

  it("refuses the admission policy pack's names, for every admission kind", () => {
    const problems = after((docs) => {
      find(docs, 'ValidatingAdmissionPolicy').metadata.name = 'oct-image-rules';
      find(docs, 'ValidatingAdmissionPolicyBinding').metadata.name = 'oct-image-rules';
      find(docs, 'ValidatingAdmissionPolicyBinding').spec.policyName = 'oct-image-rules';
      find(docs, 'MutatingWebhookConfiguration').metadata.name = 'oct-protect-security-config';
    });
    expect(problems).toEqual([
      "MutatingWebhookConfiguration/oct-protect-security-config: the name oct-protect-security-config belongs to the storefront's admission policy pack; give the object a name of its own",
      "ValidatingAdmissionPolicy/oct-image-rules: the name oct-image-rules belongs to the storefront's admission policy pack; give the object a name of its own",
      "ValidatingAdmissionPolicyBinding/oct-image-rules: the name oct-image-rules belongs to the storefront's admission policy pack; give the object a name of its own",
    ]);
  });

  it('refuses a webhook Service that is ExternalName, NodePort or without a selector (its endpoints could be outside the cluster)', () => {
    expect(after((docs) => (find(docs, 'Service').spec = { type: 'ExternalName', externalName: 'hooks.example.com' }))).toEqual([
      'ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: Service oct-w/webhook is type ExternalName (externalName hooks.example.com), which can send admission requests out of the cluster; use a ClusterIP Service with a selector for the tool\'s own pods',
      'MutatingWebhookConfiguration/oct-w: webhook mwidget.example.io: Service oct-w/webhook is type ExternalName (externalName hooks.example.com), which can send admission requests out of the cluster; use a ClusterIP Service with a selector for the tool\'s own pods',
    ]);
    expect(after((docs) => (find(docs, 'Service').spec.type = 'NodePort'))[0]).toContain('Service oct-w/webhook is type NodePort');
    expect(after((docs) => delete find(docs, 'Service').spec.selector)[0]).toBe(
      'ValidatingWebhookConfiguration/oct-w: webhook vwidget.example.io: Service oct-w/webhook has no selector, so its endpoints could be anywhere; give it a selector for the tool\'s own pods',
    );
  });

  it("refuses a CRD conversion webhook with a url or outside the bundle's Services; accepts one through its own ClusterIP Service", () => {
    const withConversion = (clientConfig: Obj) =>
      after((docs) => {
        find(docs, 'CustomResourceDefinition').spec.conversion = { strategy: 'Webhook', webhook: { clientConfig, conversionReviewVersions: ['v1'] } };
      });
    expect(withConversion({ service: { name: 'webhook', namespace: 'oct-w', path: '/convert' } })).toEqual([]);
    expect(withConversion({ url: 'https://convert.example.com/' })).toEqual([
      "CustomResourceDefinition/widgets.example.io: conversion webhook: clientConfig.url sends its resources to an address outside the bundle; use clientConfig.service with a Service of this bundle in the tool's own namespace",
    ]);
    expect(withConversion({ service: { name: 'other', namespace: 'oct-w' } })).toEqual([
      'CustomResourceDefinition/widgets.example.io: conversion webhook: clientConfig.service oct-w/other is not a Service in this bundle; ship the Service with the webhook',
    ]);
    const docs = bundle();
    find(docs, 'CustomResourceDefinition').spec.conversion = { strategy: 'Webhook', webhook: { clientConfig: { url: 'https://convert.example.com/' } } };
    const p = deriveProfile(docs.map((d) => dump(d)).join('---\n'));
    expect(p.findings.find((f) => f.id === 'conversion-webhook-outside-bundle')).toMatchObject({ severity: 'high', level: 'privileged', object: 'CustomResourceDefinition/widgets.example.io' });
  });

  it('admissionTargetCrds: the CRDs the admission objects check or take parameters from, and those with a conversion webhook', () => {
    expect(admissionTargetCrds(bundle())).toEqual(['widgets.example.io']);
    const docs = bundle().filter((d) => !d.kind.includes('Webhook') && !d.kind.includes('Admission'));
    expect(admissionTargetCrds(docs)).toEqual([]);
    find(docs, 'CustomResourceDefinition').spec.conversion = { strategy: 'Webhook', webhook: { clientConfig: { service: { name: 'webhook', namespace: 'oct-w' } } } };
    expect(admissionTargetCrds(docs)).toEqual(['widgets.example.io']);
  });
});
