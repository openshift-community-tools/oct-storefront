/**
 * Tile icons (src/utils/tile-icons.ts): every SVG in src/assets/tiles/ is registered and
 * resolves by its key, its file name and the tool's id. An icon may ship before its tool
 * is in the catalog; nothing ties the two together.
 */
import { readdirSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { CommunityTool } from '../catalog-types';
import { resolveTileIcon } from '../tile-icons';

const TILES = join(__dirname, '..', '..', 'assets', 'tiles');
const ids = readdirSync(TILES)
  .filter((f) => f.endsWith('.svg'))
  .map((f) => f.replace(/\.svg$/, ''))
  .sort();

const tool = (name: string, spec: Partial<CommunityTool['spec']> = {}): CommunityTool => ({
  apiVersion: 'communitytools.io/v1alpha1',
  kind: 'CommunityTool',
  metadata: { name },
  spec: { displayName: name, description: '', category: 'management', source: 'community', consolePlugin: name, validatedOn: [], versions: [], ...spec },
});

describe('resolveTileIcon', () => {
  it('has the icon of a tool that comes later', () => {
    expect(ids).toContain('oct-resource-relationships');
  });

  it.each(ids)('%s: resolves from spec.icon, the file name, metadata.name and consolePlugin', (id) => {
    const url = resolveTileIcon(tool(id));
    expect(url).toBeTruthy();
    expect(resolveTileIcon(tool('oct-other', { icon: `tiles/${id}.svg` }))).toBe(url);
    expect(resolveTileIcon(tool('oct-other', { icon: `${id}.svg` }))).toBe(url);
    expect(resolveTileIcon(tool('oct-other', { consolePlugin: id }))).toBe(url);
  });

  it('has nothing for an unknown tool', () => {
    expect(resolveTileIcon(tool('oct-unknown'))).toBeUndefined();
  });
});
