/**
 * Catalog tile marks shipped in the storefront webpack bundle.
 *
 * CommunityTool `spec.icon` should be a bundled key such as `tiles/oct-baremetal.svg`,
 * not a GitHub-raw or lab URL. Tiles also fall back to `metadata.name` / `consolePlugin`.
 *
 * To add an icon for a new extension:
 * 1. Draw an original SVG (64×64, readable at ~40px) in `src/assets/tiles/oct-<name>.svg`.
 * 2. `register('oct-<name>', importedUrl)` below.
 * 3. Set `spec.icon: tiles/oct-<name>.svg` in `catalog/tools/<id>.yaml` and run `scripts/gen-catalog.py`.
 */
import { CommunityTool } from './catalog-types';
import octBaremetal from '../assets/tiles/oct-baremetal.svg';
import octBanner from '../assets/tiles/oct-banner.svg';
import octNetworkBond from '../assets/tiles/oct-network-bond.svg';
import octStorageBench from '../assets/tiles/oct-storage-bench.svg';
import octOdfMacvlans from '../assets/tiles/oct-odf-macvlans.svg';
import octHelloWorld from '../assets/tiles/oct-hello-world.svg';
import octStorefront from '../assets/tiles/oct-storefront.svg';
import octNetworkBridge from '../assets/tiles/oct-network-bridge.svg';
import octNetworkDhcp from '../assets/tiles/oct-network-dhcp.svg';
import octNetworkVlan from '../assets/tiles/oct-network-vlan.svg';
import octWindowsBuilder from '../assets/tiles/oct-windows-builder.svg';
import octShiftOnShiftVirt from '../assets/tiles/oct-shift-on-shift-virt.svg';
import octMustGather from '../assets/tiles/oct-must-gather.svg';
import octResourceRelationships from '../assets/tiles/oct-resource-relationships.svg';

const BUNDLED: Record<string, string> = {};

function register(id: string, url: string): void {
  BUNDLED[id] = url;
  BUNDLED[`${id}.svg`] = url;
  BUNDLED[`tiles/${id}.svg`] = url;
}

register('oct-baremetal', octBaremetal);
register('oct-banner', octBanner);
register('oct-network-bond', octNetworkBond);
register('oct-network-bridge', octNetworkBridge);
register('oct-network-dhcp', octNetworkDhcp);
register('oct-network-vlan', octNetworkVlan);
register('oct-hello-world', octHelloWorld);
register('oct-storage-bench', octStorageBench);
/** Original storage octopus (Ceph nod): disk-stack body, network-lane tentacles. */
register('oct-odf-macvlans', octOdfMacvlans);
register('oct-storefront', octStorefront);
/** Original paperclip assistant (googly eyes + eyebrows). Not Microsoft Clippy art. */
register('oct-windows-builder', octWindowsBuilder);
register('oct-shift-on-shift-virt', octShiftOnShiftVirt);
/** Original archive box with data sheets and a download arrow. */
register('oct-must-gather', octMustGather);
/** Original red-and-white badge with a relationship tree whose two side edges curl. */
register('oct-resource-relationships', octResourceRelationships);

function normalizeIconKey(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('data:') || /^https?:\/\//i.test(s)) return s;
  return s.replace(/^\.?\//, '').replace(/^(src\/)?(assets\/)?/, '');
}

function lookupBundled(key: string): string | undefined {
  if (BUNDLED[key]) return BUNDLED[key];
  const base = key.split('/').pop() || key;
  if (BUNDLED[base]) return BUNDLED[base];
  return BUNDLED[base.replace(/\.svg$/i, '')];
}

/** Resolve a tile image src from spec.icon or the plugin id. */
export function resolveTileIcon(tool: CommunityTool): string | undefined {
  const candidates = [tool.spec.icon, tool.metadata.name, tool.spec.consolePlugin];
  for (const raw of candidates) {
    if (!raw) continue;
    const key = normalizeIconKey(raw);
    if (!key) continue;
    if (key.startsWith('data:') || /^https?:\/\//i.test(key)) return raw.trim();
    const hit = lookupBundled(key);
    if (hit) return hit;
  }
  return undefined;
}
