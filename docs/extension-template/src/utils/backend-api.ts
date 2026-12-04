/**
 * Calling the backend from the plugin (copy to src/utils/ in your repository).
 *
 * The console proxies /api/proxy/plugin/<plugin id>/<alias>/... to the Service the
 * ConsolePlugin names for that alias (deploy/consoleplugin.yaml: alias "backend"), and
 * forwards the signed-in user's token (authorization: UserToken), which the backend
 * checks on every request.
 *
 * Use the console SDK's consoleFetchJSON and its .post/.put/.patch/.delete: they send the
 * console's CSRF header (X-CSRFToken, from the csrf-token cookie) with every request.
 * The console proxy refuses a write without it (403 "invalid CSRFToken"), so a plain
 * fetch() POST fails. consoleFetch (lower level) sends it too, through the console's own
 * fetch; only a plain fetch() write must add the header itself.
 */
import { consoleFetchJSON } from '@openshift-console/dynamic-plugin-sdk';

// oct-example is the plugin id (consolePlugin.name); rename it with the rest.
const BACKEND = '/api/proxy/plugin/oct-example/backend';

/** What the backend returns for a Job (here, the Kubernetes object as-is). */
export type Job = { metadata: { name: string; creationTimestamp?: string }; status?: { succeeded?: number; failed?: number } };

/** GET: the tool's Jobs. */
export const listJobs = async (): Promise<Job[]> => {
  const list = (await consoleFetchJSON(`${BACKEND}/api/v1/jobs`)) as { items?: Job[] };
  return list.items || [];
};

/** DELETE: a write, sent with the CSRF header. */
export const deleteJob = (name: string): Promise<unknown> =>
  consoleFetchJSON.delete(`${BACKEND}/api/v1/jobs/${encodeURIComponent(name)}`);

/**
 * A write with a JSON body, for a route of your own, for example:
 *   consoleFetchJSON.post(`${BACKEND}/api/v1/notes`, { title, text })
 */

/** A failed call's message, to show in an Alert (the SDK rejects with an Error for a non-2xx answer). */
export const errorText = (err: unknown): string => (err instanceof Error && err.message ? err.message : String(err));
