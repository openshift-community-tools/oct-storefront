import { CommunityTool, EXTERNAL_CONFIGMAP, STOREFRONT_NS } from './catalog-types';

/** The catalog tool sharing an id or console plugin with `tool`, if any. */
function clashingTool(tool: CommunityTool, catalog: CommunityTool[]): CommunityTool | undefined {
  const keys = new Set([tool.metadata.name, tool.spec.consolePlugin].filter(Boolean));
  return catalog.find((c) => keys.has(c.metadata.name) || (c.spec.consolePlugin && keys.has(c.spec.consolePlugin)));
}

/**
 * Why an external tool can't be added: its metadata.name or spec.consolePlugin is
 * already a catalog tool's id or plugin. An external tool never replaces a catalog tool.
 */
export function catalogClash(tool: CommunityTool, catalog: CommunityTool[]): string | undefined {
  const hit = clashingTool(tool, catalog);
  if (!hit) return undefined;
  return `${tool.metadata.name} (console plugin ${tool.spec.consolePlugin}) uses the name or console plugin of the catalog tool ${hit.spec.displayName} (${hit.metadata.name}). An external tool can't replace a catalog tool: install that one from its tile, or give the external tool a different metadata.name and spec.consolePlugin.`;
}

/**
 * External tools that may be listed next to the catalog, and a warning naming the
 * ones skipped because they clash with a catalog tool (written before that was refused,
 * or edited into the ConfigMap by hand).
 */
export function splitExternal(
  external: CommunityTool[],
  catalog: CommunityTool[],
): { tools: CommunityTool[]; warning?: string } {
  const tools: CommunityTool[] = [];
  const skipped: string[] = [];
  for (const t of external) {
    if (clashingTool(t, catalog)) skipped.push(t.metadata.name);
    else tools.push(t);
  }
  if (!skipped.length) return { tools };
  return {
    tools,
    warning: `Ignored external tools that use the name or console plugin of a catalog tool: ${skipped.join(', ')}. Remove them from ConfigMap ${EXTERNAL_CONFIGMAP} in namespace ${STOREFRONT_NS}.`,
  };
}

/**
 * addExtension's beforeEnable step for an external tool: saves it to the external catalog
 * after its apply succeeded (a failed install leaves no tile) and before its plugin is
 * enabled (enabling rolls the console, and later writes from this page can fail).
 */
export function saveBeforeEnable(name: string, save: () => Promise<void>, alreadyEnabled = false): () => Promise<void> {
  return async () => {
    try {
      await save();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      // On an update of an enabled tool the new manifests are live and the plugin stays enabled.
      throw new Error(
        alreadyEnabled
          ? `Updated ${name}: its new manifests are applied and its plugin stays enabled, but saving it to the external catalog failed; try again: ${why}`
          : `Applied ${name}, but saving it to the external catalog failed, so its plugin was not enabled; try again: ${why}`,
      );
    }
  };
}
