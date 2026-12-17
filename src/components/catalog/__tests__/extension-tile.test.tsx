import React from 'react';
// react-dom ships no types here (@types/react-dom isn't a dependency).
// @ts-expect-error TS7016: no declaration file for react-dom/server
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const interpolate = (key: string, values?: Record<string, unknown>) => key.replace(/{{(\w+)}}/g, (_, k) => String(values?.[k] ?? ''));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: interpolate }) }));
vi.mock('react-router-dom-v5-compat', () => ({ useNavigate: () => () => undefined }));
vi.mock('../catalog.css', () => ({}));
vi.mock('../../../utils/tile-icons', () => ({ resolveTileIcon: () => '' }));
// PatternFly's CommonJS build loads CSS files, which vitest can't; plain stand-ins keep the text.
vi.mock('@patternfly/react-core', () => {
  const box =
    (tag: string) =>
    ({ title, children }: { title?: React.ReactNode; children?: React.ReactNode }) =>
      React.createElement(tag, null, title, children);
  return Object.fromEntries(
    ['Alert', 'Button', 'ExpandableSection', 'Label', 'LabelGroup', 'List', 'ListItem', 'Modal', 'ModalBody', 'ModalFooter', 'ModalHeader', 'Stack', 'StackItem', 'Title'].map(
      (name) => [name, box(name === 'ListItem' ? 'li' : 'div')],
    ),
  );
});

import { ExtensionTile, UpstreamCredit } from '../ExtensionTile';
import type { CatalogItem, CommunityTool } from '../../../utils/catalog-types';

const UP = { git: 'https://github.com/upstream-org/project', author: 'Jane Doe', issues: 'https://github.com/upstream-org/project/issues' };
const item = (upstream?: CommunityTool['spec']['upstream'], source: 'community' | 'external' = 'community'): CatalogItem => ({
  id: 'oct-up',
  tool: {
    apiVersion: 'communitytools.io/v1alpha1',
    kind: 'CommunityTool',
    metadata: { name: 'oct-up' },
    spec: { displayName: 'Up', description: 'A tool.', category: 'management', source, consolePlugin: 'up', validatedOn: ['4.22'], upstream },
  },
  stats: { downloads: 0, ratingSum: 0, ratingCount: 0 },
  installed: false,
  enabled: false,
});
const noop = () => undefined;
const tile = (i: CatalogItem) =>
  renderToStaticMarkup(
    <ExtensionTile item={i} preferPublic={false} busy={false} onAdd={noop} onEnable={noop} onUpdate={noop} onChangeVersion={noop} onRemove={noop} onRate={noop} />,
  );

describe('a packaged upstream project on its tile (spec.upstream)', () => {
  it('shows "by <author>" and a "Report an issue" link to its prefilled new-issue page, in a new tab', () => {
    const html = tile(item(UP));
    expect(html).toContain('by Jane Doe');
    expect(html).toMatch(/<a href="https:\/\/github\.com\/upstream-org\/project\/issues\/new\?title=Up%3A\+&amp;body=[^"]+" target="_blank" rel="noopener noreferrer">Report an issue<\/a>/);
  });

  it('shows nothing for a tool without spec.upstream or a repository', () => {
    const html = tile(item());
    expect(html).not.toContain('Report an issue');
    expect(html).not.toContain('by ');
  });

  it("shows nothing for an external tool's spec.upstream: anyone can write it into pasted YAML", () => {
    const html = tile(item(UP, 'external'));
    expect(html).not.toContain('Report an issue');
    expect(html).not.toContain('by Jane Doe');
  });

  it('never links an issues value that is not an https URL', () => {
    const html = renderToStaticMarkup(<UpstreamCredit upstream={{ ...UP, issues: 'javascript:alert(1)' }} />);
    expect(html).toContain('by Jane Doe');
    expect(html).not.toContain('<a');
  });
});

describe('"Report an issue" on every tile with a GitHub repository (spec.git)', () => {
  const withGit = (source: 'community' | 'external' = 'community', upstream?: CommunityTool['spec']['upstream']): CatalogItem => {
    const i = item(upstream, source);
    return { ...i, installed: true, installedVersion: '1.4.0', tool: { ...i.tool, spec: { ...i.tool.spec, git: 'https://github.com/openshift-community-tools/oct-up' } } };
  };
  const href = (html: string) => (html.match(/<a href="([^"]+)"[^>]*>Report an issue<\/a>/) || [])[1]?.replace(/&amp;/g, '&');

  it('links the repository\'s new-issue page, prefilled with the tool, versions and headings', () => {
    const html = renderToStaticMarkup(
      <ExtensionTile item={withGit()} preferPublic={false} busy={false} onAdd={noop} onEnable={noop} onUpdate={noop} onChangeVersion={noop} onRemove={noop} onRate={noop} openshift="5.0.4" />,
    );
    const url = new URL(href(html)!);
    expect(url.origin + url.pathname).toBe('https://github.com/openshift-community-tools/oct-up/issues/new');
    expect(url.searchParams.get('title')).toBe('Up 1.4.0: ');
    expect(url.searchParams.get('body')).toContain('**Tool:** Up (`oct-up`) 1.4.0');
    expect(url.searchParams.get('body')).toContain('**OpenShift:** 5.0.4');
    expect(html).toContain('target="_blank" rel="noopener noreferrer">Report an issue</a>');
  });

  it('shows it for an external tool too, from its spec.git, still without the author credit', () => {
    const html = tile(withGit('external', UP));
    expect(href(html)).toMatch(/^https:\/\/github\.com\/openshift-community-tools\/oct-up\/issues\/new\?/);
    expect(html).not.toContain('by Jane Doe');
  });
});
