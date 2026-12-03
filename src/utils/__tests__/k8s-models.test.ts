import { describe, expect, it } from 'vitest';
import { KIND_MODELS, KIND_SINCE } from '../k8s-models';

/**
 * The kinds KIND_SINCE doesn't list: storefronts applied them before KIND_SINCE existed
 * (NetworkPolicy, from 1.6.0, is its first entry), so rows need no minStorefront for them.
 */
const ORIGINAL_KINDS = [
  'ClusterRole',
  'ClusterRoleBinding',
  'ConfigMap',
  'ConsolePlugin',
  'CustomResourceDefinition',
  'Deployment',
  'Namespace',
  'PersistentVolumeClaim',
  'Role',
  'RoleBinding',
  'Route',
  'Secret',
  'Service',
  'ServiceAccount',
];

describe('KIND_SINCE', () => {
  it('names the release of every kind added to KIND_MODELS after the original set (rows need it as minStorefront)', () => {
    expect(Object.keys(KIND_MODELS).sort()).toEqual([...ORIGINAL_KINDS, ...Object.keys(KIND_SINCE)].sort());
    for (const since of Object.values(KIND_SINCE)) expect(since).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
