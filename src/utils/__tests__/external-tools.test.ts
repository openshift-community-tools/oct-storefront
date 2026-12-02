import { describe, expect, it, vi } from 'vitest';
import { CommunityTool } from '../catalog-types';
import { catalogClash, saveBeforeEnable, splitExternal } from '../external-tools';

const tool = (name: string, plugin = name, source: 'community' | 'external' = 'community'): CommunityTool => ({
  apiVersion: 'communitytools.io/v1alpha1',
  kind: 'CommunityTool',
  metadata: { name },
  spec: { displayName: name, description: '', validatedOn: [], category: 'network', source, consolePlugin: plugin },
});

const catalog = [tool('oct-network-bond'), tool('oct-banner')];

describe('catalogClash (F-10)', () => {
  it('refuses an external tool with a catalog id', () => {
    expect(catalogClash(tool('oct-network-bond', 'my-plugin', 'external'), catalog)).toMatch(/oct-network-bond/);
  });

  it('refuses an external tool with a catalog console plugin', () => {
    expect(catalogClash(tool('my-bond', 'oct-network-bond', 'external'), catalog)).toMatch(/can't replace a catalog tool/);
  });

  it('refuses an external id equal to a catalog plugin, and the reverse', () => {
    const odd = [tool('oct-a', 'oct-a-plugin')];
    expect(catalogClash(tool('oct-a-plugin', 'x', 'external'), odd)).toBeDefined();
    expect(catalogClash(tool('x', 'oct-a', 'external'), odd)).toBeDefined();
  });

  it('allows an external tool with its own id and plugin', () => {
    expect(catalogClash(tool('oct-hello-external', 'oct-hello-external', 'external'), catalog)).toBeUndefined();
  });

  it('does not match on an empty console plugin', () => {
    expect(catalogClash(tool('x', '', 'external'), [tool('y', '')])).toBeUndefined();
  });
});

describe('splitExternal (F-10)', () => {
  it('never lets an external entry replace a catalog tile, and warns', () => {
    const shadow = tool('oct-network-bond', 'oct-network-bond', 'external');
    const fine = tool('oct-hello-external', 'oct-hello-external', 'external');
    const { tools, warning } = splitExternal([shadow, fine], catalog);
    expect(tools).toEqual([fine]);
    expect(warning).toMatch(/oct-network-bond/);
    expect(warning).toMatch(/community-tools-external/);
  });

  it('has no warning when nothing clashes', () => {
    expect(splitExternal([tool('oct-x', 'oct-x', 'external')], catalog).warning).toBeUndefined();
  });
});

describe('saveBeforeEnable (F-19, E2E B1)', () => {
  it('saves, and says the plugin was not enabled when the save fails', async () => {
    const save = vi.fn(async () => undefined);
    await saveBeforeEnable('Tool', save)();
    expect(save).toHaveBeenCalledTimes(1);
    await expect(saveBeforeEnable('Tool', () => Promise.reject(new Error('forbidden')))()).rejects.toThrow(
      /^Applied Tool, but saving it to the external catalog failed, so its plugin was not enabled; try again: forbidden$/,
    );
    // An update of a tool whose plugin is already enabled: the new manifests are live.
    await expect(saveBeforeEnable('Tool', () => Promise.reject(new Error('forbidden')), true)()).rejects.toThrow(
      /^Updated Tool: its new manifests are applied and its plugin stays enabled, but saving it to the external catalog failed; try again: forbidden$/,
    );
  });
});
