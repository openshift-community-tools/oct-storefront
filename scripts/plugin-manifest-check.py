#!/usr/bin/env python3
"""plugin-manifest-check.py: what the console checks before it loads a plugin, checked when
the catalog changes instead of on a cluster.

For catalog rows, reads plugin-manifest.json from the row's image (anonymously, from the
registry; only the top layers are read) and checks:
  - its name is the tool's spec.consolePlugin: the console refuses a ConsolePlugin whose
    plugin manifest names another plugin ("not allowed to be loaded");
  - its consolePlugin.dependencies["@console/pluginAPI"] accepts every OpenShift minor the row
    lists. The console resolves @console/pluginAPI as the cluster version (5.0.x on OpenShift
    5.0, not 4.23) and refuses the plugin when the range excludes it.

Rows checked: every row of a tool installed from generated manifests (no manifest of its own,
no file compiled into the storefront), and the rows of every other tool's newest version.
Each image is read once.

Prints one line per finding, "OK|WARN|ERROR <tool> <message>"; an image without a
plugin-manifest.json in its top layers, or one that can't be read, is a WARN (the registry
check already fails on a missing tag). Exit 2 on bad input.

  plugin-manifest-check.py ROWS.json                  # read the images from their registries
  plugin-manifest-check.py ROWS.json --manifests DIR  # offline: DIR/<image, '/', ':' and '@' as '_'>.json
  plugin-manifest-check.py --satisfies VERSION RANGE  # prints true or false (npm semver rules)

ROWS.json is the row list validate-catalog.sh writes (tool, version, openshift, image,
ownManifest, bundled, toolManifest, consolePlugin).
"""
import json
import os
import re
import sys
import tarfile
import urllib.error
import urllib.parse
import urllib.request

API = '@console/pluginAPI'
MAX_LAYER = 64 * 1024 * 1024  # plugin files sit in the small top layers; base layers are skipped
MAX_TOTAL = 200 * 1024 * 1024  # read at most this much of one image
TIMEOUT = 60

# ── npm semver ranges (node-semver rules; enough for what plugins declare) ──────────────
VERSION_RE = re.compile(r'^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$')
PARTIAL_RE = re.compile(r'^v?(\*|x|X|\d+)(?:\.(\*|x|X|\d+)(?:\.(\*|x|X|\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$')


class RangeError(ValueError):
    pass


def parse_version(v):
    m = VERSION_RE.match(v.strip())
    if not m:
        raise RangeError(f'not a version: {v!r}')
    pre = tuple(int(p) if p.isdigit() else p for p in m.group(4).split('.')) if m.group(4) else ()
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), pre)


def cmp(a, b):
    if a[:3] != b[:3]:
        return -1 if a[:3] < b[:3] else 1
    pa, pb = a[3], b[3]
    if pa == pb:
        return 0
    if not pa:  # a release is above its prereleases
        return 1
    if not pb:
        return -1
    for x, y in zip(pa, pb):
        if x == y:
            continue
        if isinstance(x, int) and isinstance(y, int):
            return -1 if x < y else 1
        if isinstance(x, int):  # numeric identifiers sort before alphanumeric ones
            return -1
        if isinstance(y, int):
            return 1
        return -1 if x < y else 1
    return -1 if len(pa) < len(pb) else 1


def is_x(p):
    return p is None or p in ('*', 'x', 'X')


def partial(text):
    m = PARTIAL_RE.match(text)
    if not m:
        raise RangeError(f'not a version or partial version: {text!r}')
    major, minor, patch, pre = m.groups()
    return major, minor, patch, pre


def V(major, minor, patch, pre=()):
    return (int(major), int(minor), int(patch), pre)


def LOW(major, minor, patch):
    """The lowest prerelease of a version ('-0'), as node-semver's desugaring uses."""
    return (int(major), int(minor), int(patch), (0,))


def comparators(token):
    """One range token as a list of (op, version) comparators."""
    m = re.match(r'^(<=|>=|<|>|=|~>|~|\^)?\s*(.*)$', token)
    op, rest = m.group(1) or '', m.group(2)
    major, minor, patch, pre = partial(rest)
    pre_t = tuple(int(p) if p.isdigit() else p for p in pre.split('.')) if pre else ()
    if op in ('~', '~>'):
        if is_x(major):
            return [('>=', V(0, 0, 0, (0,)))]
        if is_x(minor):
            return [('>=', V(major, 0, 0)), ('<', LOW(int(major) + 1, 0, 0))]
        if is_x(patch):
            return [('>=', V(major, minor, 0)), ('<', LOW(major, int(minor) + 1, 0))]
        return [('>=', V(major, minor, patch, pre_t)), ('<', LOW(major, int(minor) + 1, 0))]
    if op == '^':
        if is_x(major):
            return [('>=', V(0, 0, 0, (0,)))]
        if is_x(minor):
            return [('>=', V(major, 0, 0)), ('<', LOW(int(major) + 1, 0, 0))]
        if is_x(patch):
            if major == '0':
                return [('>=', V(major, minor, 0)), ('<', LOW(major, int(minor) + 1, 0))]
            return [('>=', V(major, minor, 0)), ('<', LOW(int(major) + 1, 0, 0))]
        low = ('>=', V(major, minor, patch, pre_t))
        if major != '0':
            return [low, ('<', LOW(int(major) + 1, 0, 0))]
        if minor != '0':
            return [low, ('<', LOW(major, int(minor) + 1, 0))]
        return [low, ('<', LOW(major, minor, int(patch) + 1))]
    # A plain or compared (partial) version.
    if is_x(major):
        return [('<', V(0, 0, 0, (0,)))] if op in ('<', '>') else [('>=', V(0, 0, 0, (0,)))]
    if is_x(minor) or is_x(patch):
        lo = V(major, 0 if is_x(minor) else minor, 0)
        hi = LOW(int(major) + 1, 0, 0) if is_x(minor) else LOW(major, int(minor) + 1, 0)
        if op in ('', '='):
            return [('>=', lo), ('<', hi)]
        if op == '>':
            return [('>=', hi[:3] + ((),))]
        if op == '>=':
            return [('>=', lo)]
        if op == '<':
            return [('<', LOW(*lo[:3]))]
        return [('<', hi)]  # <=
    return [(op or '=', V(major, minor, patch, pre_t))]


def hyphen(lo_text, hi_text):
    major, minor, patch, pre = partial(lo_text)
    lo = V(0 if is_x(major) else major, 0 if is_x(minor) else minor, 0 if is_x(patch) else patch,
           tuple(int(p) if p.isdigit() else p for p in pre.split('.')) if pre else ())
    out = [('>=', lo)]
    major, minor, patch, pre = partial(hi_text)
    if is_x(major):
        return out
    if is_x(minor):
        return out + [('<', LOW(int(major) + 1, 0, 0))]
    if is_x(patch):
        return out + [('<', LOW(major, int(minor) + 1, 0))]
    return out + [('<=', V(major, minor, patch, tuple(int(p) if p.isdigit() else p for p in pre.split('.')) if pre else ()))]


def comparator_sets(rng):
    sets = []
    for part in rng.split('||'):
        part = part.strip()
        if part in ('', '*', 'x', 'X'):
            sets.append([('>=', V(0, 0, 0, (0,)))])
            continue
        m = re.match(r'^(\S+)\s+-\s+(\S+)$', part)
        if m:
            sets.append(hyphen(m.group(1), m.group(2)))
            continue
        # "> = 1.2" style spacing: glue each operator to its version.
        tokens = re.sub(r'(<=|>=|<|>|=|~>|~|\^)\s+', r'\1', part).split()
        cs = []
        for t in tokens:
            cs.extend(comparators(t))
        sets.append(cs)
    return sets


def test(op, v, c):
    r = cmp(v, c)
    return {'<': r < 0, '<=': r <= 0, '>': r > 0, '>=': r >= 0, '=': r == 0}[op]


def satisfies(version, rng):
    """node-semver satisfies(version, range, { includePrerelease: true })."""
    v = parse_version(version)
    return any(all(test(op, v, c) for op, c in cs) for cs in comparator_sets(rng))


# ── registry: plugin-manifest.json from an image's top layers ───────────────────────────
MANIFEST_TYPES = ', '.join([
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
])


def split_ref(image):
    name, digest = (image.split('@', 1) + [None])[:2]
    tag = None
    last = name.rsplit('/', 1)[-1]
    if ':' in last:
        name, tag = name.rsplit(':', 1)
    first, _, rest = name.partition('/')
    if rest and ('.' in first or ':' in first or first == 'localhost'):
        registry, repo = first, rest
    else:
        registry, repo = 'docker.io', name
    if registry == 'docker.io':
        registry = 'registry-1.docker.io'
        if '/' not in repo:
            repo = 'library/' + repo
    return registry, repo, digest or tag or 'latest'


class Registry:
    def __init__(self, registry, repo):
        self.base = f'https://{registry}/v2/{repo}'
        self.token = None

    def _open(self, url, accept=None):
        for attempt in (1, 2):
            req = urllib.request.Request(url)
            if accept:
                req.add_header('Accept', accept)
            if self.token:
                # Not sent on to the blob storage a registry redirects to (signed URLs refuse it).
                req.add_unredirected_header('Authorization', f'Bearer {self.token}')
            try:
                return urllib.request.urlopen(req, timeout=TIMEOUT)
            except urllib.error.HTTPError as e:
                if e.code != 401 or attempt == 2:
                    raise
                self.token = self._anonymous_token(e.headers.get('WWW-Authenticate', ''))
                if not self.token:
                    raise

    @staticmethod
    def _anonymous_token(challenge):
        if not challenge.lower().startswith('bearer '):
            return None
        params = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
        realm = params.pop('realm', None)
        if not realm:
            return None
        with urllib.request.urlopen(realm + '?' + urllib.parse.urlencode(params), timeout=TIMEOUT) as r:
            body = json.load(r)
        return body.get('token') or body.get('access_token')

    def manifest(self, ref):
        with self._open(f'{self.base}/manifests/{ref}', MANIFEST_TYPES) as r:
            return json.load(r), r.headers.get('Docker-Content-Digest') or ref

    def blob(self, digest):
        return self._open(f'{self.base}/blobs/{digest}')


def find_manifest_in_layer(fileobj):
    """plugin-manifest.json files in one layer (path, parsed JSON)."""
    found = []
    with tarfile.open(fileobj=fileobj, mode='r|*') as tar:
        for m in tar:
            if m.isfile() and os.path.basename(m.name) == 'plugin-manifest.json' and m.size < 1024 * 1024:
                try:
                    found.append((m.name, json.load(tar.extractfile(m))))
                except ValueError:
                    pass
    return found


def pick(found):
    # Prefer the file a web server serves (html/, dist/), then the shortest path.
    return sorted(found, key=lambda f: (not re.search(r'(^|/)(html|dist|public|static)/', f[0]), len(f[0])))[0]


_BY_DIGEST = {}


def read_from_registry(image):
    """(digest, plugin manifest or None, note). The tags of one image are read once."""
    registry, repo, ref = split_ref(image)
    reg = Registry(registry, repo)
    top, digest = reg.manifest(ref)
    key = (registry, repo, digest)
    if key not in _BY_DIGEST:
        _BY_DIGEST[key] = _read_layers(reg, top, digest)
    return _BY_DIGEST[key]


def _read_layers(reg, top, digest):
    m = top
    if m.get('manifests'):  # an index: the linux/amd64 image
        entries = m['manifests']
        e = next((x for x in entries if (x.get('platform') or {}).get('os') == 'linux' and (x.get('platform') or {}).get('architecture') == 'amd64'), entries[0])
        m, _ = reg.manifest(e['digest'])
    total = 0
    for layer in reversed(m.get('layers') or []):
        size, media = layer.get('size') or 0, layer.get('mediaType') or ''
        if size > MAX_LAYER or 'zstd' in media:
            continue
        if total + size > MAX_TOTAL:
            break
        total += size
        with reg.blob(layer['digest']) as r:
            found = find_manifest_in_layer(r)
        if found:
            path, doc = pick(found)
            return digest, doc, path
    return digest, None, 'no plugin-manifest.json in its top layers'


def read_from_dir(directory, image):
    path = os.path.join(directory, re.sub(r'[/:@]', '_', image) + '.json')
    if not os.path.isfile(path):
        return image, None, 'no plugin-manifest.json in its top layers'
    with open(path) as f:
        return image, json.load(f), path


# ── the check ───────────────────────────────────────────────────────────────────────────
def semver_key(v):
    return tuple(int(x) if x.isdigit() else 0 for x in str(v).split('-')[0].split('.'))


def selected(rows):
    by_tool = {}
    for r in rows:
        if r.get('image'):
            by_tool.setdefault(r['tool'], []).append(r)
    for tool, rs in by_tool.items():
        generated = all(not r.get('ownManifest') and not r.get('bundled') and not r.get('toolManifest') for r in rs)
        if generated:
            yield tool, rs
        else:
            newest = max((r['version'] for r in rs), key=semver_key)
            yield tool, [r for r in rs if r['version'] == newest]


def console_versions(minor):
    # The console resolves @console/pluginAPI as the cluster version: the first and a late z-stream.
    return f'{minor}.0', f'{minor}.99'


def check(rows, reader):
    cache = {}
    for tool, rs in selected(rows):
        ok_versions = []
        for r in sorted(rs, key=lambda r: (semver_key(r['version']), r['openshift'])):
            image, plugin = r['image'], r.get('consolePlugin') or tool
            where = f"{r['version']} ocp{','.join(r['openshift'])} ({image})"
            if image not in cache:
                try:
                    cache[image] = reader(image)
                except Exception as e:  # noqa: BLE001 - any read failure is a warning, never a pass
                    cache[image] = (None, None, f"can't read the image: {str(e)[:200]}")
            _, doc, note = cache[image]
            if doc is None:
                print(f'WARN {tool} {where}: {note}; name and @console/pluginAPI not checked')
                continue
            bad = warned = False
            name = doc.get('name')
            if name != plugin:
                bad = True
                print(f'ERROR {tool} {where}: plugin-manifest.json names the plugin {name!r}, spec.consolePlugin is {plugin!r}. '
                      f'The console refuses a ConsolePlugin whose manifest names another plugin; spec.consolePlugin must be '
                      f'package.json consolePlugin.name')
            rng = (doc.get('dependencies') or {}).get(API)
            if rng is not None:
                for minor in r['openshift']:
                    try:
                        early, late = (satisfies(v, str(rng)) for v in console_versions(minor))
                    except RangeError as e:
                        warned = True
                        print(f'WARN {tool} {where}: {API} {rng!r} could not be read ({e}); not checked')
                        break
                    if not early and not late:
                        bad = True
                        print(f'ERROR {tool} {where}: {API} {rng!r} excludes OpenShift {minor}: the console resolves it as the '
                              f'cluster version ({minor}.x) and won\'t load the plugin. Widen the range (for example "*" or '
                              f'">=4.22.0-0 <5.1.0-0") or drop the {minor} row')
                    elif not (early and late):
                        warned = True
                        print(f'WARN {tool} {where}: {API} {rng!r} accepts only some OpenShift {minor} z-streams')
            if not bad and not warned:
                ok_versions.append(f"{r['version']}/ocp{','.join(r['openshift'])}")
        if ok_versions:
            print(f'OK {tool} plugin manifest matches ({", ".join(ok_versions)})')


def main(argv):
    if len(argv) == 4 and argv[1] == '--satisfies':
        try:
            print('true' if satisfies(argv[2], argv[3]) else 'false')
        except RangeError as e:
            print(f'error: {e}', file=sys.stderr)
            return 2
        return 0
    if len(argv) not in (2, 4) or (len(argv) == 4 and argv[2] != '--manifests'):
        print(__doc__, file=sys.stderr)
        return 2
    try:
        with open(argv[1]) as f:
            rows = json.load(f)
    except (OSError, ValueError) as e:
        print(f'error: {e}', file=sys.stderr)
        return 2
    reader = (lambda img: read_from_dir(argv[3], img)) if len(argv) == 4 else read_from_registry
    check(rows, reader)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
