import { K8sModel } from '@openshift-console/dynamic-plugin-sdk';

export const ConfigMapModel: K8sModel = {
  apiVersion: 'v1',
  kind: 'ConfigMap',
  abbr: 'CM',
  label: 'ConfigMap',
  labelPlural: 'ConfigMaps',
  plural: 'configmaps',
  namespaced: true,
};

export const NamespaceModel: K8sModel = {
  apiVersion: 'v1',
  kind: 'Namespace',
  abbr: 'NS',
  label: 'Namespace',
  labelPlural: 'Namespaces',
  plural: 'namespaces',
  namespaced: false,
};

export const ConsoleOperatorModel: K8sModel = {
  apiGroup: 'operator.openshift.io',
  apiVersion: 'v1',
  kind: 'Console',
  abbr: 'CO',
  label: 'Console',
  labelPlural: 'Consoles',
  plural: 'consoles',
  namespaced: false,
};

export const ConsolePluginModel: K8sModel = {
  apiGroup: 'console.openshift.io',
  apiVersion: 'v1',
  kind: 'ConsolePlugin',
  abbr: 'CP',
  label: 'ConsolePlugin',
  labelPlural: 'ConsolePlugins',
  plural: 'consoleplugins',
  namespaced: false,
};

export const ClusterVersionModel: K8sModel = {
  apiGroup: 'config.openshift.io',
  apiVersion: 'v1',
  kind: 'ClusterVersion',
  abbr: 'CV',
  label: 'ClusterVersion',
  labelPlural: 'ClusterVersions',
  plural: 'clusterversions',
  namespaced: false,
};

export const DeploymentModel: K8sModel = {
  apiGroup: 'apps',
  apiVersion: 'v1',
  kind: 'Deployment',
  abbr: 'D',
  label: 'Deployment',
  labelPlural: 'Deployments',
  plural: 'deployments',
  namespaced: true,
};

export const ServiceModel: K8sModel = {
  apiVersion: 'v1',
  kind: 'Service',
  abbr: 'SVC',
  label: 'Service',
  labelPlural: 'Services',
  plural: 'services',
  namespaced: true,
};

export const ServiceAccountModel: K8sModel = {
  apiVersion: 'v1',
  kind: 'ServiceAccount',
  abbr: 'SA',
  label: 'ServiceAccount',
  labelPlural: 'ServiceAccounts',
  plural: 'serviceaccounts',
  namespaced: true,
};

export const SecretModel: K8sModel = {
  apiVersion: 'v1',
  kind: 'Secret',
  abbr: 'S',
  label: 'Secret',
  labelPlural: 'Secrets',
  plural: 'secrets',
  namespaced: true,
};

export const CustomResourceDefinitionModel: K8sModel = {
  apiGroup: 'apiextensions.k8s.io',
  apiVersion: 'v1',
  kind: 'CustomResourceDefinition',
  abbr: 'CRD',
  label: 'CustomResourceDefinition',
  labelPlural: 'CustomResourceDefinitions',
  plural: 'customresourcedefinitions',
  namespaced: false,
};

export const ClusterRoleModel: K8sModel = {
  apiGroup: 'rbac.authorization.k8s.io',
  apiVersion: 'v1',
  kind: 'ClusterRole',
  abbr: 'CR',
  label: 'ClusterRole',
  labelPlural: 'ClusterRoles',
  plural: 'clusterroles',
  namespaced: false,
};

export const ClusterRoleBindingModel: K8sModel = {
  apiGroup: 'rbac.authorization.k8s.io',
  apiVersion: 'v1',
  kind: 'ClusterRoleBinding',
  abbr: 'CRB',
  label: 'ClusterRoleBinding',
  labelPlural: 'ClusterRoleBindings',
  plural: 'clusterrolebindings',
  namespaced: false,
};

export const RoleModel: K8sModel = {
  apiGroup: 'rbac.authorization.k8s.io',
  apiVersion: 'v1',
  kind: 'Role',
  abbr: 'R',
  label: 'Role',
  labelPlural: 'Roles',
  plural: 'roles',
  namespaced: true,
};

export const RoleBindingModel: K8sModel = {
  apiGroup: 'rbac.authorization.k8s.io',
  apiVersion: 'v1',
  kind: 'RoleBinding',
  abbr: 'RB',
  label: 'RoleBinding',
  labelPlural: 'RoleBindings',
  plural: 'rolebindings',
  namespaced: true,
};

export const PersistentVolumeClaimModel: K8sModel = {
  apiVersion: 'v1',
  kind: 'PersistentVolumeClaim',
  abbr: 'PVC',
  label: 'PersistentVolumeClaim',
  labelPlural: 'PersistentVolumeClaims',
  plural: 'persistentvolumeclaims',
  namespaced: true,
};

export const RouteModel: K8sModel = {
  apiGroup: 'route.openshift.io',
  apiVersion: 'v1',
  kind: 'Route',
  abbr: 'RT',
  label: 'Route',
  labelPlural: 'Routes',
  plural: 'routes',
  namespaced: true,
};

export const NetworkPolicyModel: K8sModel = {
  apiGroup: 'networking.k8s.io',
  apiVersion: 'v1',
  kind: 'NetworkPolicy',
  abbr: 'NP',
  label: 'NetworkPolicy',
  labelPlural: 'NetworkPolicies',
  plural: 'networkpolicies',
  namespaced: true,
};

/**
 * Admission objects (storefront 1.9.0 and later): a bundle may ship them only to check
 * its own CustomResourceDefinitions (src/utils/admission.ts). The policy page also reads
 * bindings to show whether the admission policy pack is installed.
 */
export const MutatingWebhookConfigurationModel: K8sModel = {
  apiGroup: 'admissionregistration.k8s.io',
  apiVersion: 'v1',
  kind: 'MutatingWebhookConfiguration',
  abbr: 'MWC',
  label: 'MutatingWebhookConfiguration',
  labelPlural: 'MutatingWebhookConfigurations',
  plural: 'mutatingwebhookconfigurations',
  namespaced: false,
};

export const ValidatingWebhookConfigurationModel: K8sModel = {
  apiGroup: 'admissionregistration.k8s.io',
  apiVersion: 'v1',
  kind: 'ValidatingWebhookConfiguration',
  abbr: 'VWC',
  label: 'ValidatingWebhookConfiguration',
  labelPlural: 'ValidatingWebhookConfigurations',
  plural: 'validatingwebhookconfigurations',
  namespaced: false,
};

export const ValidatingAdmissionPolicyModel: K8sModel = {
  apiGroup: 'admissionregistration.k8s.io',
  apiVersion: 'v1',
  kind: 'ValidatingAdmissionPolicy',
  abbr: 'VAP',
  label: 'ValidatingAdmissionPolicy',
  labelPlural: 'ValidatingAdmissionPolicies',
  plural: 'validatingadmissionpolicies',
  namespaced: false,
};

export const ValidatingAdmissionPolicyBindingModel: K8sModel = {
  apiGroup: 'admissionregistration.k8s.io',
  apiVersion: 'v1',
  kind: 'ValidatingAdmissionPolicyBinding',
  abbr: 'VAPB',
  label: 'ValidatingAdmissionPolicyBinding',
  labelPlural: 'ValidatingAdmissionPolicyBindings',
  plural: 'validatingadmissionpolicybindings',
  namespaced: false,
};

/**
 * The kinds a bundle may contain (Add/Update applies only these). The cluster
 * Console config is not one: setPluginEnabled uses ConsoleOperatorModel directly.
 */
export const KIND_MODELS: Record<string, K8sModel> = {
  ConfigMap: ConfigMapModel,
  Namespace: NamespaceModel,
  ConsolePlugin: ConsolePluginModel,
  Deployment: DeploymentModel,
  Service: ServiceModel,
  ServiceAccount: ServiceAccountModel,
  Secret: SecretModel,
  CustomResourceDefinition: CustomResourceDefinitionModel,
  ClusterRole: ClusterRoleModel,
  ClusterRoleBinding: ClusterRoleBindingModel,
  Role: RoleModel,
  RoleBinding: RoleBindingModel,
  PersistentVolumeClaim: PersistentVolumeClaimModel,
  Route: RouteModel,
  // From storefront 1.6. Catalog rows whose manifest has a NetworkPolicy set
  // versions[].minStorefront so older storefronts refuse them cleanly.
  NetworkPolicy: NetworkPolicyModel,
  // From storefront 1.9, limited to the bundle's own CRDs (admission.ts).
  MutatingWebhookConfiguration: MutatingWebhookConfigurationModel,
  ValidatingWebhookConfiguration: ValidatingWebhookConfigurationModel,
  ValidatingAdmissionPolicy: ValidatingAdmissionPolicyModel,
  ValidatingAdmissionPolicyBinding: ValidatingAdmissionPolicyBindingModel,
};

/**
 * The storefront release that first applies each kind newer than the original set. A
 * catalog row whose manifest has one of these needs versions[].minStorefront at least
 * that release, so older storefronts refuse it cleanly (scripts/security-check.ts).
 * Add an entry with every new kind in KIND_MODELS.
 */
export const KIND_SINCE: Record<string, string> = {
  NetworkPolicy: '1.6.0',
  MutatingWebhookConfiguration: '1.9.0',
  ValidatingWebhookConfiguration: '1.9.0',
  ValidatingAdmissionPolicy: '1.9.0',
  ValidatingAdmissionPolicyBinding: '1.9.0',
};

export function modelForKind(kind: string): K8sModel | undefined {
  return KIND_MODELS[kind];
}
