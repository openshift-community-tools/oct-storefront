import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readRepoURL } from '../repo-url';

const RAW = 'https://raw.githubusercontent.com/openshift-community-tools/oct-storefront';
let root = '';
const git = (...args: string[]) =>
  execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });

// A repository with deploy/upgrade.yaml "tagged" at v1.0.0, changed afterwards in the
// working tree, and a branch named like a tag would be.
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'oct-repo-url-'));
  mkdirSync(join(root, 'deploy'));
  git('init', '-q');
  writeFileSync(join(root, 'deploy', 'upgrade.yaml'), 'at: v1.0.0\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  git('tag', 'v1.0.0');
  git('branch', 'v0.9.0');
  writeFileSync(join(root, 'deploy', 'upgrade.yaml'), 'at: working tree\n');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('readRepoURL', () => {
  it('reads the file at the row’s gitRef tag, not the working tree', () => {
    expect(readRepoURL(root, `${RAW}/v1.0.0/deploy/upgrade.yaml`, { gitRef: 'v1.0.0', version: '1.0.0' }, '1.1.0')).toEqual({
      ref: 'v1.0.0',
      path: 'deploy/upgrade.yaml',
      text: 'at: v1.0.0\n',
    });
  });

  it('refuses a URL whose ref is not the row’s gitRef (main, or another tag)', () => {
    for (const ref of ['main', 'v1.0.0']) {
      const r = readRepoURL(root, `${RAW}/${ref}/deploy/upgrade.yaml`, { gitRef: 'v1.1.0', version: '1.1.0' }, '1.2.0');
      expect(r).toEqual({ reason: `URL ref ${ref} is not the row's gitRef v1.1.0` });
    }
    expect(readRepoURL(root, `${RAW}/v1.0.0/deploy/upgrade.yaml`, { version: '1.0.0' }, '1.2.0')).toHaveProperty('reason');
  });

  it('no longer accepts the old owner', () => {
    const url = 'https://raw.githubusercontent.com/OOsemka/oct-storefront/v1.0.0/deploy/upgrade.yaml';
    expect(readRepoURL(root, url, { gitRef: 'v1.0.0', version: '1.0.0' }, '1.1.0')).toEqual({ reason: 'not this repository' });
  });

  it('refuses a branch even when it is the gitRef', () => {
    const r = readRepoURL(root, `${RAW}/v0.9.0/deploy/upgrade.yaml`, { gitRef: 'v0.9.0', version: '0.9.0' }, '1.1.0');
    expect(r).toEqual({ reason: 'no tag v0.9.0 here; run git fetch --tags' });
  });

  it('refuses a file missing at the tag, and paths outside the repository', () => {
    expect(readRepoURL(root, `${RAW}/v1.0.0/deploy/other.yaml`, { gitRef: 'v1.0.0', version: '1.0.0' }, '1.1.0')).toEqual({
      reason: 'deploy/other.yaml does not exist at tag v1.0.0',
    });
    expect(readRepoURL(root, `${RAW}/v1.0.0/deploy/../../x`, { gitRef: 'v1.0.0', version: '1.0.0' }, '1.1.0')).toHaveProperty('reason');
  });

  it('reads the working tree only for the release being prepared, before its tag exists', () => {
    const url = `${RAW}/v1.1.0/deploy/upgrade.yaml`;
    expect(readRepoURL(root, url, { gitRef: 'v1.1.0', version: '1.1.0' }, '1.1.0')).toEqual({
      ref: 'v1.1.0',
      path: 'deploy/upgrade.yaml',
      text: 'at: working tree\n',
    });
    expect(readRepoURL(root, url, { gitRef: 'v1.1.0', version: '1.1.0' }, '1.0.0')).toEqual({
      reason: 'no tag v1.1.0 here; run git fetch --tags',
    });
  });
});
