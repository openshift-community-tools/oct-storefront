/**
 * Namespaces a community tool should never put objects in: the storefront's own
 * (policy, admission settings, caches) and the platform's. RBAC granted inside them
 * is judged like cluster-wide RBAC, because their ServiceAccounts and config are
 * cluster-critical. Pure module (no imports), shared by security-profile.ts and
 * admission.ts.
 */
export function isProtectedNamespace(ns: string): boolean {
  return ns === 'oct-storefront' || ns === 'default' || ns === 'openshift' || ns.startsWith('openshift-') || ns.startsWith('kube-');
}
