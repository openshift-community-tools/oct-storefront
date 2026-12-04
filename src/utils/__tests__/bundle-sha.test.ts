/**
 * Storefront 1.8 verifies a module bundle's deploySHA256 in the browser (bundleSha256,
 * verifyBundleSha256), hashing the text catalog-service's fetch-yaml returned. That text
 * reaches the browser as a JSON string, so these tests check that a valid UTF-8 file's
 * text hashes to the file's own sha256 (what CI and the render script compute) after a
 * JSON round trip shaped like Go's encoder, starting from the real Storage Bench 0.2.1
 * bundle. catalog-service/fetchyaml_test.go checks the Go side (transport and encoder).
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundleSha256, verifyBundleSha256 } from '../bundle-check';

const SB_URL =
  'https://raw.githubusercontent.com/openshift-community-tools/oct-storage-bench/e970ad6d81261272a10893b3ceb968b95c02e302/deploy/bundle.yaml';
const SB_SHA = '3fa4d343a49625a6cc2eb202a24ad581e2746784b56a9a55dbe4201edf4d2a96';
/** The file at SB_URL, byte for byte (the catalog's oct-storage-bench 0.2.1 rows pin it). */
const SB_BYTES = readFileSync(join(__dirname, 'fixtures', 'oct-storage-bench-0.2.1-bundle.yaml'));

/** sha256sum of raw bytes, with node's crypto (independent of Web Crypto). */
const fileSha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * What the browser gets from fetch-yaml for these bytes: Go's string(body) (invalid UTF-8
 * becomes U+FFFD), encoded as Go's encoding/json does (it also escapes <, >, &, U+2028 and
 * U+2029), then response.text() and JSON.parse, as consoleFetchJSON does.
 */
function throughCatalogService(bytes: Buffer): string {
  // Go's string(body) keeps a BOM (ignoreBOM); the browser's decode of the response can only
  // strip one at the start of the body, which is `{`.
  const goString = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  const body = JSON.stringify({ ok: true, yaml: goString }).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  const wire = new TextEncoder().encode(body);
  return (JSON.parse(new TextDecoder('utf-8').decode(wire)) as { yaml: string }).yaml;
}

afterEach(() => vi.unstubAllGlobals());

describe('bundleSha256: the bytes the browser hashes are the file bytes', () => {
  it('the fixture is the published Storage Bench 0.2.1 bundle', () => {
    expect(fileSha(SB_BYTES)).toBe(SB_SHA);
  });

  it('hashes the real bundle, as fetch-yaml returns it, to the catalog row sha', async () => {
    const text = throughCatalogService(SB_BYTES);
    expect(await bundleSha256(text)).toBe(SB_SHA);
    await expect(verifyBundleSha256(text, SB_SHA, SB_URL)).resolves.toBeUndefined();
  });

  it('keeps CRLF, a BOM, HTML characters, non-ASCII text and a missing final newline', async () => {
    const files = [
      'kind: Namespace\r\nmetadata:\r\n  name: x\r\n',
      '\uFEFFkind: Namespace\n',
      '# <script> & "quotes" \'x\' \\ \t\nkind: Namespace\n',
      '# caf\u00e9 \u2028 \u2029 \u{1F4E6} \u007f\nkind: Namespace\n',
      'kind: Namespace',
    ].map((s) => Buffer.from(s, 'utf8'));
    for (const bytes of files) {
      expect(await bundleSha256(throughCatalogService(bytes))).toBe(fileSha(bytes));
    }
  });

  it('fails closed on a file that is not valid UTF-8 (it comes back altered)', async () => {
    const bytes = Buffer.concat([Buffer.from('kind: Namespace # '), Buffer.from([0xff, 0xfe, 0x0a])]);
    await expect(verifyBundleSha256(throughCatalogService(bytes), fileSha(bytes), SB_URL)).rejects.toThrow(/isn't the reviewed file/);
  });
});

describe('verifyBundleSha256', () => {
  const text = SB_BYTES.toString('utf8');

  it('accepts the sha in either case', async () => {
    await expect(verifyBundleSha256(text, SB_SHA.toUpperCase(), SB_URL)).resolves.toBeUndefined();
  });

  it('refuses another file, naming both hashes and the URL', async () => {
    const changed = text.replace('0.2.1-ocp4.22@sha256:', '0.2.1-ocp4.22@sha256:0');
    await expect(verifyBundleSha256(changed, SB_SHA, SB_URL)).rejects.toThrow(
      new RegExp(`^The manifest at ${SB_URL.replace(/[.]/g, '\\.')} has sha256 [0-9a-f]{64}, but the catalog pins ${SB_SHA}\\.`),
    );
    // One byte is enough: a trailing newline more, or a re-serialized copy.
    await expect(verifyBundleSha256(`${text}\n`, SB_SHA, SB_URL)).rejects.toThrow(/isn't the reviewed file/);
  });

  it('refuses a deploySHA256 that is not a sha256', async () => {
    for (const bad of ['', 'abc', 'g'.repeat(64), `${SB_SHA}0`]) {
      await expect(verifyBundleSha256(text, bad, SB_URL)).rejects.toThrow(/is not a sha256/);
    }
  });

  it('refuses when Web Crypto is missing (not a secure context) instead of skipping the check', async () => {
    vi.stubGlobal('crypto', undefined);
    await expect(verifyBundleSha256(text, SB_SHA, SB_URL)).rejects.toThrow(/can't compute sha256/);
  });
});
