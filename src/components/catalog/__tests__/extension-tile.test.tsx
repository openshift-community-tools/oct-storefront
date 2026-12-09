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
  it('shows "by <author>" and a "Report an issue" link that opens in a new tab', () => {
    const html = tile(item(UP));
    expect(html).toContain('by Jane Doe');
    expect(html).toContain(`<a href="${UP.issues}" target="_blank" rel="noopener noreferrer">Report an issue</a>`);
  });

  it('shows nothing for a tool without spec.upstream', () => {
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
