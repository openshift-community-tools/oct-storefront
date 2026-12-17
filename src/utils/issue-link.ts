import { STOREFRONT_VERSION, type CommunityTool } from './catalog-types';

/**
 * The tile's "Report an issue" link: GitHub's new-issue page for the tool's repository, with
 * the title and body filled in with what a maintainer asks first (the tool and its version,
 * OpenShift, the storefront) and headings for the rest. Versions only: nothing that names or
 * locates the cluster. Nothing is sent until the user reviews it on GitHub and submits it.
 *
 * Where it points: a catalog tool's `spec.upstream.issues` (a packaged upstream project's,
 * or a plugin-only tool's author's tracker), else the tool's `spec.git` repository. External
 * tools use `spec.git` only, as their credit line ignores `spec.upstream`. Only GitHub
 * repositories get the prefilled new-issue page; any other https `upstream.issues` URL is
 * linked as it is.
 */

const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
const REPO = '[A-Za-z0-9._-]{1,100}';
const GITHUB_REPO = new RegExp(`^https://github\\.com/(${OWNER})/(${REPO}?)(?:\\.git)?/?$`);
const GITHUB_ISSUES = new RegExp(`^https://github\\.com/(${OWNER})/(${REPO})/issues/?$`);

export type IssueContext = {
  /** The installed version, if the tool is installed. */
  installedVersion?: string;
  /** The version Add would install, if the tool isn't installed. */
  latestVersion?: string;
  /** The cluster's OpenShift version (x.y.z, or x.y when that is all that is known). */
  openshift?: string;
};

function githubNewIssue(owner: string, repo: string): string | undefined {
  if (repo === '.' || repo === '..' || repo.endsWith('.git')) return undefined;
  return `https://github.com/${owner}/${repo}/issues/new`;
}

/** The tracker a tool's issues go to: GitHub's new-issue page (prefilled) or another https URL as it is. */
export function issueTarget(tool: CommunityTool): { url: string; prefill: boolean } | undefined {
  const upstream = tool.spec.source === 'community' ? tool.spec.upstream?.issues : undefined;
  if (upstream) {
    const m = GITHUB_ISSUES.exec(upstream);
    if (m) {
      const url = githubNewIssue(m[1], m[2]);
      if (url) return { url, prefill: true };
    }
    if (/^https:\/\/[^\s/]+/.test(upstream)) return { url: upstream, prefill: false };
  }
  const m = GITHUB_REPO.exec((tool.spec.git || '').trim());
  if (m) {
    const url = githubNewIssue(m[1], m[2]);
    if (url) return { url, prefill: true };
  }
  return undefined;
}

/** The issue's title and body as the storefront fills them in. */
export function issueText(tool: CommunityTool, ctx: IssueContext): { title: string; body: string } {
  const name = tool.spec.displayName || tool.metadata.name;
  const version = ctx.installedVersion
    ? ctx.installedVersion
    : ctx.latestVersion
      ? `not installed (latest ${ctx.latestVersion})`
      : 'not installed';
  const title = ctx.installedVersion ? `${name} ${ctx.installedVersion}: ` : `${name}: `;
  const body = [
    '<!-- Opened from the OpenShift Community Tools storefront. Describe the problem below, and remove anything you would rather not share. -->',
    '',
    `**Tool:** ${name} (\`${tool.metadata.name}\`) ${version}`,
    `**OpenShift:** ${ctx.openshift || 'unknown'}`,
    `**Storefront:** ${STOREFRONT_VERSION}`,
    '',
    '### What happened',
    '',
    '',
    '### What you expected',
    '',
    '',
    '### Steps to reproduce',
    '',
  ].join('\n');
  return { title, body };
}

/** The "Report an issue" URL for a tool, or undefined when it has nowhere to report to. */
export function reportIssueUrl(tool: CommunityTool, ctx: IssueContext): string | undefined {
  const target = issueTarget(tool);
  if (!target) return undefined;
  if (!target.prefill) return target.url;
  const { title, body } = issueText(tool, ctx);
  return `${target.url}?${new URLSearchParams({ title, body }).toString()}`;
}
