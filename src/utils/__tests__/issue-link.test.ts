import { describe, expect, it } from 'vitest';
import { STOREFRONT_VERSION, type CommunityTool } from '../catalog-types';
import { issueTarget, issueText, reportIssueUrl } from '../issue-link';

const tool = (spec: Partial<CommunityTool['spec']> = {}): CommunityTool => ({
  apiVersion: 'communitytools.io/v1alpha1',
  kind: 'CommunityTool',
  metadata: { name: 'oct-thing' },
  spec: {
    displayName: 'Thing',
    description: 'A tool.',
    category: 'management',
    source: 'community',
    consolePlugin: 'oct-thing',
    git: 'https://github.com/openshift-community-tools/oct-thing',
    validatedOn: ['4.22'],
    ...spec,
  } as CommunityTool['spec'],
});

const params = (url: string) => new URL(url).searchParams;

describe('issueTarget', () => {
  it("opens the tool repository's new-issue page, prefilled", () => {
    expect(issueTarget(tool())).toEqual({ url: 'https://github.com/openshift-community-tools/oct-thing/issues/new', prefill: true });
  });

  it('accepts a .git suffix and a trailing slash on spec.git', () => {
    expect(issueTarget(tool({ git: 'https://github.com/o/r.git' }))?.url).toBe('https://github.com/o/r/issues/new');
    expect(issueTarget(tool({ git: 'https://github.com/o/my.repo/' }))?.url).toBe('https://github.com/o/my.repo/issues/new');
  });

  it("prefers a catalog tool's spec.upstream.issues, as its new-issue page when it is on GitHub", () => {
    const t = tool({ upstream: { git: 'https://github.com/a/p', author: 'A', issues: 'https://github.com/a/p/issues' } });
    expect(issueTarget(t)).toEqual({ url: 'https://github.com/a/p/issues/new', prefill: true });
  });

  it('links another https tracker as it is, without prefill', () => {
    const t = tool({ upstream: { git: 'https://gitlab.com/a/p', author: 'A', issues: 'https://gitlab.com/a/p/-/issues' } });
    expect(issueTarget(t)).toEqual({ url: 'https://gitlab.com/a/p/-/issues', prefill: false });
  });

  it("ignores an external tool's spec.upstream and uses its spec.git", () => {
    const t = tool({ source: 'external', upstream: { git: 'https://github.com/a/p', author: 'A', issues: 'https://github.com/evil/p/issues' } });
    expect(issueTarget(t)?.url).toBe('https://github.com/openshift-community-tools/oct-thing/issues/new');
  });

  it('has no link for a repository that is not a GitHub repository URL', () => {
    for (const git of ['', 'http://github.com/o/r', 'https://gitlab.com/o/r', 'https://github.com/o', 'https://github.com/o/r/tree/main', 'https://github.com.evil.example/o/r', 'https://github.com/o/r?x=1', 'https://github.com/-o/r', 'https://github.com/o/..']) {
      expect(issueTarget(tool({ git })), git).toBeUndefined();
    }
  });
});

describe('issueText and reportIssueUrl', () => {
  it('fills in the tool, its installed version, OpenShift and the storefront, with headings', () => {
    const { title, body } = issueText(tool(), { installedVersion: '1.2.0', openshift: '5.0.4' });
    expect(title).toBe('Thing 1.2.0: ');
    expect(body).toContain('**Tool:** Thing (`oct-thing`) 1.2.0');
    expect(body).toContain('**OpenShift:** 5.0.4');
    expect(body).toContain(`**Storefront:** ${STOREFRONT_VERSION}`);
    for (const h of ['### What happened', '### What you expected', '### Steps to reproduce']) expect(body).toContain(h);
  });

  it('says when the tool is not installed, with the version Add would install', () => {
    const { title, body } = issueText(tool(), { latestVersion: '1.3.0' });
    expect(title).toBe('Thing: ');
    expect(body).toContain('**Tool:** Thing (`oct-thing`) not installed (latest 1.3.0)');
    expect(body).toContain('**OpenShift:** unknown');
  });

  it('encodes the text into the new-issue URL, which GitHub reads back unchanged', () => {
    const url = reportIssueUrl(tool({ displayName: 'A & B #1' }), { installedVersion: '1.0.0', openshift: '4.22.22' })!;
    expect(url.startsWith('https://github.com/openshift-community-tools/oct-thing/issues/new?')).toBe(true);
    expect(params(url).get('title')).toBe('A & B #1 1.0.0: ');
    expect(params(url).get('body')).toBe(issueText(tool({ displayName: 'A & B #1' }), { installedVersion: '1.0.0', openshift: '4.22.22' }).body);
    expect(url.length).toBeLessThan(2000);
  });

  it('adds nothing to a tracker URL that is not GitHub', () => {
    const t = tool({ upstream: { git: 'https://gitlab.com/a/p', author: 'A', issues: 'https://gitlab.com/a/p/-/issues' } });
    expect(reportIssueUrl(t, { installedVersion: '1.0.0' })).toBe('https://gitlab.com/a/p/-/issues');
  });

  it('is undefined without a repository', () => {
    expect(reportIssueUrl(tool({ git: '' }), {})).toBeUndefined();
  });
});
