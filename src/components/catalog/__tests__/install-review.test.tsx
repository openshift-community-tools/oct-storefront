import React from 'react';
// react-dom ships no types here (@types/react-dom isn't a dependency).
// @ts-expect-error TS7016: no declaration file for react-dom/server
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../catalog.css', () => ({}));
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

import { AdmissionChecks, UnlabelledExisting, UpstreamSource } from '../InstallReviewModal';
import { adoptedCrdNote } from '../../../utils/crd-rules';

describe('existing objects on the review screen', () => {
  const objects = [
    { object: 'ConsolePlugin/monitoring-plugin', updated: true },
    { object: 'Namespace/team-a', updated: false },
  ];

  it('says what the install changes when it can go ahead', () => {
    const html = renderToStaticMarkup(<UnlabelledExisting objects={objects} refused={false} />);
    expect(html).toContain('The install takes them over:');
    expect(html).toContain('will be updated to match this bundle');
    expect(html).toContain('used as it is, not changed');
  });

  it('never says "will be updated" when the install is refused (for example a takeover)', () => {
    const html = renderToStaticMarkup(<UnlabelledExisting objects={objects} refused />);
    expect(html).toContain('The install is refused, so nothing is changed. If it went ahead it would take over:');
    expect(html).toContain('would be updated to match this bundle');
    expect(html).toContain('would be used as it is');
    expect(html).not.toContain('will be updated');
  });

  it('says why a CRD from before the ownership label is adopted: what the cluster shows', () => {
    const note = adoptedCrdNote('oct-shift-on-shift-virt');
    const html = renderToStaticMarkup(<UnlabelledExisting objects={[{ object: 'CustomResourceDefinition/nestedclusters.octools.io', updated: true, note }]} refused={false} />);
    expect(html).toContain('CustomResourceDefinition/nestedclusters.octools.io');
    expect(html).toContain(`will be updated to match this bundle: ${note.replace(/'/g, '&#x27;')}`);
  });
});

describe('admission objects and packaged upstream projects on the review screen', () => {
  it('lists the admission objects, says they check only the tool\'s own resources and stay after Remove', () => {
    const html = renderToStaticMarkup(<AdmissionChecks lines={['ValidatingWebhookConfiguration/oct-w: checks requests for widgets.example.io']} toolId="oct-w" />);
    expect(html).toContain('<li>ValidatingWebhookConfiguration/oct-w: checks requests for widgets.example.io</li>');
    expect(html).toContain('A tool may only check its own resources');
    expect(html).toContain('Remove leaves them');
  });

  const up = { git: 'https://github.com/upstream-org/project', author: 'Jane Doe', issues: 'https://github.com/upstream-org/project/issues' };

  it('names the upstream repository, linked only when it is https', () => {
    for (const packaged of [true, false]) {
      expect(renderToStaticMarkup(<UpstreamSource upstream={up} packaged={packaged} />)).toContain(`<a href="${up.git}" target="_blank" rel="noopener noreferrer">${up.git}</a>`);
      expect(renderToStaticMarkup(<UpstreamSource upstream={{ ...up, git: 'javascript:x' }} packaged={packaged} />)).not.toContain('<a');
    }
  });

  it('says "packaged" only for a row with its own manifest; a plugin-only row only credits the author; external claims stay unverified', () => {
    // (The mocked t() returns the key, so the text shows with its {{author}} placeholder.)
    expect(renderToStaticMarkup(<UpstreamSource upstream={up} packaged />)).toContain('Packaged from an upstream project by {{author}}:');
    const credit = renderToStaticMarkup(<UpstreamSource upstream={up} packaged={false} />);
    expect(credit).toContain('By {{author}}:');
    expect(credit).not.toMatch(/packaged/i);
    // An external tool's claim is only what its pasted YAML says.
    expect(renderToStaticMarkup(<UpstreamSource upstream={up} packaged unverified />)).toContain(
      'The pasted YAML says this is packaged from an upstream project by {{author}} (not verified):',
    );
    const externalCredit = renderToStaticMarkup(<UpstreamSource upstream={up} packaged={false} unverified />);
    expect(externalCredit).toContain('The pasted YAML says this is by {{author}} (not verified):');
    expect(externalCredit).not.toMatch(/packaged/i);
    expect(renderToStaticMarkup(<UpstreamSource upstream={up} packaged />)).not.toContain('not verified');
  });
});
