import { describe, expect, it } from 'vitest';
import { CommunityTool, openshiftList, pickToolVersion, ToolVersion } from '../catalog-types';
import { mergePublicIntoTool, parseToolList, parseUpstream, toCommunityYaml, toolFromPublic } from '../parse-tools';

const RAW = 'https://raw.githubusercontent.com/openshift-community-tools/oct-storefront';
const tool = (name: string, versions: ToolVersion[]): CommunityTool => ({
  apiVersion: 'communitytools.io/v1alpha1',
  kind: 'CommunityTool',
  metadata: { name },
  spec: { displayName: name, description: '', category: 'management', source: 'community', consolePlugin: name, validatedOn: [], versions },
});
const row = (version: string, minor: string, extra: Partial<ToolVersion> = {}): ToolVersion => ({
  version,
  channel: 'stable',
  openshift: [minor],
  image: `quay.io/x/img:${version}-ocp${minor}`,
  ...extra,
});

describe('mergePublicIntoTool: the storefront installs itself from its release tag', () => {
  const bundled = tool('oct-storefront', [
    row('1.6.3', '4.21', { gitRef: 'v1.6.3', deployURL: `${RAW}/v1.6.3/deploy/upgrade.yaml` }),
    row('1.6.3', '4.22', { gitRef: 'v1.6.3', deployURL: `${RAW}/v1.6.3/deploy/upgrade.yaml` }),
  ]);

  it('keeps the bundled tag URL when a public row for the same version points at main', () => {
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-storefront',
      versions: [{ version: '1.6.3', openshift: ['4.21', '4.22'], gitRef: 'v1.6.3', deployURL: `${RAW}/main/deploy/upgrade.yaml` }],
    });
    expect(merged.spec.versions?.map((v) => v.deployURL)).toEqual([`${RAW}/v1.6.3/deploy/upgrade.yaml`]);
  });

  it('takes the public URL for a storefront version the bundle does not have', () => {
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-storefront',
      versions: [{ version: '1.7.0', openshift: '4.22', gitRef: 'v1.7.0', deployURL: `${RAW}/v1.7.0/deploy/upgrade.yaml` }],
    });
    expect(merged.spec.versions?.find((v) => v.version === '1.7.0')?.deployURL).toBe(`${RAW}/v1.7.0/deploy/upgrade.yaml`);
  });

  it('drops public storefront rows that would install from a branch, not their own tag', () => {
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-storefront',
      versions: [
        { version: '1.4.5', openshift: '4.22', gitRef: 'v1.4.5', deployURL: `${RAW}/main/deploy/upgrade.yaml` },
        { version: '1.4.4', openshift: '4.22', gitRef: 'v1.4.4' },
        { version: '1.7.0', openshift: '4.22', gitRef: 'v1.7.0', deployURL: `${RAW}/v1.7.0/deploy/upgrade.yaml` },
      ],
    });
    expect(Array.from(new Set(merged.spec.versions?.map((v) => v.version))).sort()).toEqual(['1.6.3', '1.7.0']);
  });

  it('lets a public deployURL win for every other tool', () => {
    const other = tool('oct-x', [row('1.0.0', '4.22', { deployURL: 'https://example.com/bundled.yaml' })]);
    const merged = mergePublicIntoTool(other, { id: 'oct-x', versions: [{ version: '1.0.0', openshift: '4.22', deployURL: 'https://example.com/public.yaml' }] });
    expect(merged.spec.versions?.map((v) => v.deployURL)).toEqual(['https://example.com/public.yaml']);
  });
});

describe('mergePublicIntoTool: public rows never remove bundled versions', () => {
  const versions = (t: CommunityTool) => t.spec.versions?.map((v) => `${v.version} ${openshiftList(v).join(',')} ${v.image}`);

  it('keeps the bundle version when the public catalog lags it, so Add can still install it', () => {
    const bundled = tool('oct-sos', [row('0.6.0', '4.22'), row('0.7.0', '4.21'), row('0.7.0', '4.22')]);
    const merged = mergePublicIntoTool(bundled, { id: 'oct-sos', versions: [{ version: '0.6.0', openshift: ['4.21', '4.22'], image: 'quay.io/x/img:0.6.0' }] });
    expect(versions(merged)).toEqual([
      '0.6.0 4.21,4.22 quay.io/x/img:0.6.0',
      '0.7.0 4.21 quay.io/x/img:0.7.0-ocp4.21',
      '0.7.0 4.22 quay.io/x/img:0.7.0-ocp4.22',
    ]);
    expect(pickToolVersion(merged.spec, '4.22').version?.version).toBe('0.7.0');
  });

  it('replaces the bundled rows a public row covers, per version and OpenShift minor', () => {
    const bundled = tool('oct-x', [row('1.0.0', '4.21'), row('1.0.0', '4.22'), { ...row('1.1.0', '4.21'), openshift: ['4.21', '4.22'] }]);
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-x',
      versions: [
        { version: '1.0.0', openshift: ['4.21', '4.22'], image: 'quay.io/x/public:1.0.0' },
        { version: '1.1.0', openshift: '4.22', image: 'quay.io/x/public:1.1.0' },
      ],
    });
    expect(versions(merged)).toEqual([
      '1.0.0 4.21,4.22 quay.io/x/public:1.0.0',
      '1.1.0 4.22 quay.io/x/public:1.1.0',
      '1.1.0 4.21 quay.io/x/img:1.1.0-ocp4.21',
    ]);
  });

  it('a public row with an OpenShift range covers the bundled rows of that version in the range', () => {
    const bundled = tool('oct-x', [row('1.0.0', '4.20'), row('1.0.0', '4.21'), row('1.0.0', '4.22')]);
    const merged = mergePublicIntoTool(bundled, {
      id: 'oct-x',
      versions: [{ version: '1.0.0', openshift: [], minOpenShift: '4.21', image: 'quay.io/x/public:1.0.0' }],
    });
    // The public row lists no minors (hence the empty middle field); 4.20 is outside its range.
    expect(versions(merged)).toEqual(['1.0.0  quay.io/x/public:1.0.0', '1.0.0 4.20 quay.io/x/img:1.0.0-ocp4.20']);
  });
});

describe('mergePublicIntoTool: deployURL and deploySHA256 are one pair (P1-E)', () => {
  const MOD = 'https://raw.githubusercontent.com/openshift-community-tools/oct-x';
  const A = `${MOD}/${'a'.repeat(40)}/deploy/bundle.yaml`;
  const B = `${MOD}/${'b'.repeat(40)}/deploy/bundle.yaml`;
  const SHA_A = 'a'.repeat(64);
  const SHA_B = 'b'.repeat(64);
  const pairs = (t: CommunityTool) => t.spec.versions?.map((v) => [v.version, v.deployURL, v.deploySHA256]);
  const merge = (bundledRows: ToolVersion[], publicRows: ToolVersion[], id = 'oct-x') => mergePublicIntoTool(tool(id, bundledRows), { id, versions: publicRows });
  const pub = (extra: Partial<ToolVersion>): ToolVersion => ({ version: '1.0.0', openshift: ['4.21', '4.22'], ...extra });

  describe('a version the bundle pins by sha: the bundled pair is authoritative (published module rows never change)', () => {
    const pinned = [row('1.0.0', '4.21', { deployURL: A, deploySHA256: SHA_A }), row('1.0.0', '4.22', { deployURL: A, deploySHA256: SHA_A })];
    const cases: [string, Partial<ToolVersion>][] = [
      ['another URL without a sha', { deployURL: B }],
      ['another URL with the sha of its file', { deployURL: B, deploySHA256: SHA_B }],
      ['another URL with the bundled sha', { deployURL: B, deploySHA256: SHA_A }],
      ['the same URL with a wrong sha (would refuse a good bundle)', { deployURL: A, deploySHA256: SHA_B }],
      ['the same URL without a sha (an API that does not carry it yet)', { deployURL: A }],
      ['no URL', {}],
      ['no URL and a stray sha', { deploySHA256: SHA_B }],
    ];
    for (const [what, extra] of cases) {
      it(`public row with ${what}: keeps the bundled pair`, () => {
        expect(pairs(merge(pinned, [pub(extra)]))).toEqual([['1.0.0', A, SHA_A]]);
      });
    }
    it("also in the API's deploySha256 spelling", () => {
      expect(pairs(merge(pinned, [pub({ deployURL: A, deploySha256: SHA_B } as unknown as Partial<ToolVersion>)]))).toEqual([['1.0.0', A, SHA_A]]);
    });
  });

  describe('a version the bundle does not pin', () => {
    it("takes the public row's pair when it has a URL", () => {
      expect(pairs(merge([row('1.0.0', '4.22', { deployURL: A })], [pub({ deployURL: B, deploySHA256: SHA_B })]))).toEqual([['1.0.0', B, SHA_B]]);
      expect(pairs(merge([row('1.0.0', '4.22', { deployURL: A })], [pub({ deployURL: B })]))).toEqual([['1.0.0', B, undefined]]);
    });
    it('a public row without a URL takes the bundled URL alone, never with the public sha', () => {
      expect(pairs(merge([row('1.0.0', '4.22', { deployURL: A })], [pub({})]))).toEqual([['1.0.0', A, undefined]]);
      expect(pairs(merge([row('1.0.0', '4.22', { deployURL: A })], [pub({ deploySHA256: SHA_B })]))).toEqual([['1.0.0', A, undefined]]);
    });
    it('a version only the public catalog has keeps its own pair', () => {
      expect(pairs(merge([], [pub({ version: '2.0.0', deployURL: B, deploySHA256: SHA_B })]))).toEqual([['2.0.0', B, SHA_B]]);
      expect(pairs(merge([row('1.0.0', '4.22', { deployURL: A, deploySHA256: SHA_A })], [pub({ version: '2.0.0', deployURL: B, deploySHA256: SHA_B })]))).toEqual([
        ['2.0.0', B, SHA_B],
        ['1.0.0', A, SHA_A],
      ]);
    });
  });

  it("the storefront's own rows keep the bundled pair: never the bundled URL with a public sha", () => {
    const tag = `${RAW}/v1.7.0/deploy/upgrade.yaml`;
    const own = [row('1.7.0', '4.22', { gitRef: 'v1.7.0', deployURL: tag })];
    expect(pairs(merge(own, [{ ...pub({ deployURL: tag, deploySHA256: SHA_B }), version: '1.7.0', gitRef: 'v1.7.0' }], 'oct-storefront'))).toEqual([['1.7.0', tag, undefined]]);
    const pinned = [row('1.7.0', '4.22', { gitRef: 'v1.7.0', deployURL: tag, deploySHA256: SHA_A })];
    expect(pairs(merge(pinned, [{ ...pub({ deployURL: tag, deploySHA256: SHA_B }), version: '1.7.0', gitRef: 'v1.7.0' }], 'oct-storefront'))).toEqual([['1.7.0', tag, SHA_A]]);
  });

  it('survives the cache round trip (toCommunityYaml, then parse)', () => {
    const merged = merge([row('1.0.0', '4.22', { deployURL: A, deploySHA256: SHA_A }), row('0.9.0', '4.22')], [pub({ deployURL: A })]);
    const back = parseToolList(toCommunityYaml([merged]), 'community')[0];
    expect(pairs(back)).toEqual([
      ['1.0.0', A, SHA_A],
      ['0.9.0', undefined, undefined],
    ]);
  });
});

describe('spec.upstream (packaged upstream projects)', () => {
  const UP = { git: 'https://github.com/upstream-org/project', author: 'Jane Doe', issues: 'https://github.com/upstream-org/project/issues' };
  const doc = (upstream: string) => `apiVersion: communitytools.io/v1alpha1
kind: CommunityTool
metadata: { name: oct-up }
spec:
  displayName: Up
  consolePlugin: up
${upstream}  versions: [{ version: "0.1.0", openshift: ["4.22"], image: "quay.io/u/p:v1@sha256:${'a'.repeat(64)}" }]
`;

  it('parses git, author and issues, and writes them back to the cache unchanged', () => {
    const [tool] = parseToolList(doc(`  upstream: { git: "${UP.git}", author: " Jane Doe ", issues: "${UP.issues}" }\n`), 'community');
    expect(tool.spec.upstream).toEqual(UP);
    const [again] = parseToolList(toCommunityYaml([tool]), 'community');
    expect(again.spec.upstream).toEqual(UP);
    expect(parseToolList(doc(''), 'community')[0].spec.upstream).toBeUndefined();
  });

  it('drops a block with a URL that is not https (or has credentials), an empty author, or missing fields, with a warning', () => {
    for (const bad of [
      { ...UP, issues: 'javascript:alert(1)' },
      { ...UP, git: 'http://github.com/upstream-org/project' },
      { ...UP, issues: 'https://user:secret@example.com/issues' },
      { ...UP, author: '  ' },
      { ...UP, author: 'x'.repeat(101) },
      { git: UP.git, author: UP.author },
      'https://github.com/upstream-org/project',
      // Bidi overrides and isolates, zero-width and other invisible format characters, controls.
      { ...UP, author: 'Jane \u202eeoD' },
      { ...UP, author: 'Jane\u2066 Doe\u2069' },
      { ...UP, author: 'Ja\u200bne Doe' },
      { ...UP, author: 'Jane\u00adDoe' },
      { ...UP, author: 'Jane Doe\udb40\udc41' },
      { ...UP, author: 'Jane\u0085Doe' },
    ]) {
      const warnings: string[] = [];
      expect(parseUpstream(bad, warnings)).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining('spec.upstream needs git and issues as https URLs and a non-empty author')]);
    }
    expect(parseUpstream(undefined)).toBeUndefined();
  });

  it('counts the author\'s length in code points, as validate-catalog.sh does', () => {
    const emoji = '\ud83d\ude00';
    expect(parseUpstream({ ...UP, author: emoji.repeat(100) })?.author).toBe(emoji.repeat(100));
    expect(parseUpstream({ ...UP, author: emoji.repeat(101) })).toBeUndefined();
    expect(parseUpstream({ ...UP, author: 'Zoë Ñúñez (日本)' })?.author).toBe('Zoë Ñúñez (日本)');
  });

  it('takes a valid public spec.upstream, keeps the bundled one when the API has none or an invalid one', () => {
    const [bundled] = parseToolList(doc(`  upstream: { git: "${UP.git}", author: "${UP.author}", issues: "${UP.issues}" }\n`), 'community');
    const other = { ...UP, author: 'J. Doe' };
    expect(mergePublicIntoTool(bundled, { id: 'oct-up', upstream: other }).spec.upstream).toEqual(other);
    expect(mergePublicIntoTool(bundled, { id: 'oct-up' }).spec.upstream).toEqual(UP);
    expect(mergePublicIntoTool(bundled, { id: 'oct-up', upstream: { ...UP, issues: 'javascript:x' } }).spec.upstream).toEqual(UP);
    expect(toolFromPublic({ id: 'oct-up', upstream: UP })?.spec.upstream).toEqual(UP);
    expect(toolFromPublic({ id: 'oct-up', upstream: { ...UP, git: 'ftp://x' } })?.spec.upstream).toBeUndefined();
  });
});
