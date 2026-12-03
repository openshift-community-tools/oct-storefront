/**
 * The bytes a catalog deployURL into this repository serves, for scripts/security-check.ts.
 *
 * A row's deployURL counts as this repository's file only when the URL's ref is the
 * row's gitRef and that ref is a git tag: the file is then read at the tag
 * (`git show <tag>:<path>`), i.e. exactly what clusters download. Anything else
 * (another owner, a branch such as main, a ref other than gitRef, a tag that isn't
 * fetched) can't be checked here, and the caller treats it as remote and unchecked.
 *
 * One exception keeps the release workflow working: the release being prepared has
 * rows for STOREFRONT_VERSION whose tag is only created after the merge, from the
 * merged commit. While that tag doesn't exist yet, those rows are read from the
 * working tree, which is what the tag will contain.
 */
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const REPO_RAW = /^https:\/\/raw\.githubusercontent\.com\/openshift-community-tools\/oct-storefront\/([^/]+)\/(.+)$/;
/** The reason for a URL into another repository (security-check then tries it as a module-owned bundle). */
export const NOT_THIS_REPO = 'not this repository';

export type RepoFile = { ref: string; path: string; text: string };

const git = (root: string, args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });

function tagExists(root: string, tag: string): boolean {
  try {
    git(root, ['rev-parse', '--quiet', '--verify', `refs/tags/${tag}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The file `url` serves, or why it can't be checked. `version` and `gitRef` come from
 * the catalog row; `releasing` is STOREFRONT_VERSION.
 */
export function readRepoURL(
  root: string,
  url: string,
  row: { gitRef?: string; version?: string },
  releasing: string,
): RepoFile | { reason: string } {
  const m = REPO_RAW.exec(url);
  if (!m) return { reason: NOT_THIS_REPO };
  const [, ref, path] = m;
  if (path.split('/').includes('..')) return { reason: 'path leaves the repository' };
  if (!row.gitRef || ref !== row.gitRef) return { reason: `URL ref ${ref} is not the row's gitRef ${row.gitRef || '(none)'}` };
  if (tagExists(root, ref)) {
    try {
      return { ref, path, text: git(root, ['show', `refs/tags/${ref}:${path}`]) };
    } catch {
      return { reason: `${path} does not exist at tag ${ref}` };
    }
  }
  if (row.version === releasing && ref === `v${releasing}` && existsSync(join(root, path))) {
    return { ref, path, text: readFileSync(join(root, path), 'utf8') };
  }
  return { reason: `no tag ${ref} here; run git fetch --tags` };
}
