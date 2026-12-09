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

  it('names the upstream repository, linked only when it is https', () => {
    const up = { git: 'https://github.com/upstream-org/project', author: 'Jane Doe', issues: 'https://github.com/upstream-org/project/issues' };
    expect(renderToStaticMarkup(<UpstreamSource upstream={up} />)).toContain(`<a href="${up.git}" target="_blank" rel="noopener noreferrer">${up.git}</a>`);
    expect(renderToStaticMarkup(<UpstreamSource upstream={{ ...up, git: 'javascript:x' }} />)).not.toContain('<a');
    // An external tool's claim is only what its pasted YAML says.
    expect(renderToStaticMarkup(<UpstreamSource upstream={up} unverified />)).toContain('(not verified)');
    expect(renderToStaticMarkup(<UpstreamSource upstream={up} />)).not.toContain('not verified');
  });
});
