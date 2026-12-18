#!/usr/bin/env bash
# validate-catalog.sh — Pre-ship check for OCT catalog consistency
#
# Verifies:
#   1. Every image tag in community.yaml versions[] exists on the registry
#   2. Every image tag in catalog/deploy/*.yaml exists on the registry
#   3. Each (tool, semver) has a row for every catalog minor (4.21, 4.22, 5.0) within the tool's
#      spec.minOpenShift / spec.maxOpenShift (all when it sets neither), and none outside them.
#      A rolling minor (5.0) is required from the tool's first version that lists it on, and not
#      at all while the tool lists none (reported as a note)
#   4. Each minor's row points at its own tag (4.22 at -ocp4.22, 5.0 at -ocp5.0, ...), and a plugin-only row (no
#      manifest of its own) at exactly <version>-ocp<minor>, the tag the storefront installs
#      (imageForRow); or a plugin-only row of a tool on generated manifests names its image pinned,
#      registry/repo:tag@sha256:<digest> (the author's own release tag, never latest), which every
#      storefront since 1.2.5 installs exactly as written, for every minor the row lists; the
#      registry check then also fails when that tag no longer names that digest; a packaged upstream project's module-owned rows (spec.upstream, deployURL
#      and deploySHA256) instead name the plugin pinned as registry/repo:tag@sha256
#      (security-check checks the image). A tool with spec.upstream may also have plugin-only
#      rows (no deployURL, deploySHA256 or deployYAML): there spec.upstream is credit only, and
#      the plugin-only rules apply. Any other row of such a tool (a deployURL without a sha,
#      inline deployYAML) fails. Manifest fields count as the storefront reads them: trimmed.
#      As the storefront refuses it (withoutOwnManifest), a row without a manifest of its own
#      fails when the tool's other rows bring theirs and there is no catalog/deploy file for it.
#   5. Deploy YAML image tags match the newest catalog version for that tool among
#      rows without a manifest of their own (module-owned rows bring their own bundle,
#      so a bundled file stays at the last version that installs from it; each tool with such
#      rows gets a line saying so)
#   6. Every deploy YAML has a matching BUNDLED_DEPLOY entry; no row or tool sets both
#      deployYAML and deployURL (the public catalog carries only the URL)
#   7. Storefront self rows: present for STOREFRONT_VERSION, and deployURL is
#      deploy/upgrade.yaml at the row's own gitRef (never a branch such as main)
#   8. community.yaml is what scripts/gen-catalog.py generates from catalog/tools/
#   9. deploy/install.yaml's community-tools-cache and community-tools-external ConfigMaps
#      carry no data (the storefront seeds the cache from its bundled catalog and writes
#      the external tools list; data here would come back on every re-apply)
#  10. spec.upstream, when set: git and issues are https URLs, author is a non-empty name
#      (at most 100 characters), and nothing else (the storefront drops a block that isn't).
#      Allowed on packaged upstream projects (module-owned rows) and, as credit only, on tools
#      with plugin-only rows (check 4 checks the rows); never with spec.deployURL or
#      spec.deployYAML (a manifest for every row)
#  11. What the console checks before loading a plugin (scripts/plugin-manifest-check.py, with
#      the registry): the plugin-manifest.json in each checked row's image names the plugin
#      spec.consolePlugin, and its @console/pluginAPI range accepts every OpenShift minor the
#      row lists (the console resolves it as the cluster version, 5.0.x on OpenShift 5.0).
#      Checked: every row of a tool installed from generated manifests, and the newest
#      version of every other tool. An image without a readable manifest is a warning
#  12. Every tool has somewhere to report issues, which its tile's "Report an issue" opens
#      (src/utils/issue-link.ts): spec.git is a GitHub repository URL
#      (https://github.com/<owner>/<repo>), or spec.upstream.issues is an https URL. The
#      repository must keep Issues turned on (not checked here)
#
# Fails closed: a check that cannot run (bad YAML, missing Python module) stops the
# script with a non-zero exit instead of reporting success. Catalog data reaches
# Python only through files and arguments, never pasted into Python source.
#
# Requires: python3 with PyYAML, skopeo (optional — pass --skip-registry to skip remote checks)
#
# Usage:
#   ./scripts/validate-catalog.sh              # full check
#   ./scripts/validate-catalog.sh --skip-registry  # offline, structural only
#   ./scripts/validate-catalog.sh --skip-self-row-ref-check
#       # warn instead of fail when a storefront row's deployURL is not at its gitRef
#   ./scripts/validate-catalog.sh --skip-gen-check
#       # don't compare community.yaml with catalog/tools/ (test fixtures that edit
#       # community.yaml directly)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CATALOG="$REPO_DIR/catalog/community.yaml"
DEPLOY_DIR="$REPO_DIR/catalog/deploy"
ACTIONS_TS="$REPO_DIR/src/utils/catalog-actions.ts"

OCP_MINORS=("4.21" "4.22" "5.0")   # CATALOG_MINORS in scripts/module-bundle.ts, SUPPORTED in render-module-bundle.sh
# Minors that roll in per tool: required for every version from the tool's first version that lists one
# (older versions are not backfilled), not required while a tool lists none. Every other minor is required
# for every version, as before.
ROLLING_MINORS="5.0"
SKIP_REGISTRY=false
SELF_ROW_REF_CHECK=true
GEN_CHECK=true
ERRORS=0
WARNINGS=0

for arg in "$@"; do
  case "$arg" in
    --skip-registry) SKIP_REGISTRY=true ;;
    --skip-self-row-ref-check) SELF_ROW_REF_CHECK=false ;;
    --skip-gen-check) GEN_CHECK=false ;;
  esac
done

red()    { printf '\033[0;31mERROR: %s\033[0m\n' "$1"; }
yellow() { printf '\033[0;33mWARN:  %s\033[0m\n' "$1"; }
green()  { printf '\033[0;32mOK:    %s\033[0m\n' "$1"; }
info()   { printf '       %s\n' "$1"; }

error() { red "$1"; ERRORS=$((ERRORS + 1)); }
warn()  { yellow "$1"; WARNINGS=$((WARNINGS + 1)); }

# A command that fails outside an if or ||, including a python3 check inside $(...),
# ends the script: a check that couldn't run must never look like a pass.
trap 'red "a check failed to run (line $LINENO); the catalog was NOT validated"; exit 2' ERR

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
ROWS="$WORK/rows.json"

# ── 1. Parse catalog ────────────────────────────────────────────────

echo "═══ Validating OCT catalog ═══"
echo ""

if [[ ! -f "$CATALOG" ]]; then
  error "catalog/community.yaml not found at $CATALOG"
  exit 1
fi

# community.yaml is generated from catalog/tools/<id>.yaml; the checks below read it, so
# a stale one would validate something other than the source.
echo "── Generated catalog ──"
if ! python3 -c 'import yaml' 2>/dev/null; then
  red "python3 with PyYAML is required (pip install pyyaml); the catalog was NOT validated"
  exit 2
fi
if ! $GEN_CHECK; then
  warn "skipped: catalog/community.yaml vs catalog/tools/ (--skip-gen-check)"
elif ! python3 "$SCRIPT_DIR/gen-catalog.py" --check; then
  error "catalog/community.yaml is out of date with catalog/tools/ or a tool file is invalid (run scripts/gen-catalog.py)"
else
  green "catalog/community.yaml matches catalog/tools/"
fi
echo ""

# Use python3 to parse multi-doc YAML and extract structured data into $ROWS
python3 - "$CATALOG" "$DEPLOY_DIR" > "$ROWS" <<'PY'
import os, yaml, json, sys
deploy_dir = sys.argv[2]

def field(o, *keys):
    # A manifest field as the storefront reads it (parse-tools.ts trims every field, and
    # reads deployUrl/deploySha256 too): blank is none.
    for k in keys:
        value = str(o.get(k) or '').strip()
        if value:
            return value
    return ''

tools = []
with open(sys.argv[1]) as f:
    for doc in yaml.safe_load_all(f):
        if not doc or 'metadata' not in doc:
            continue
        name = doc['metadata'].get('name', '')
        spec = doc.get('spec', {})
        versions = spec.get('versions', [])
        # A file compiled into the storefront (BUNDLED_DEPLOY, by id or plugin; check 6 keeps
        # every file registered there), which rows without a manifest of their own install.
        bundled = any(os.path.isfile(os.path.join(deploy_dir, f'{key}.yaml')) for key in (name, spec.get('consolePlugin')) if key)
        for v in versions:
            openshift = v.get('openshift', [])
            url, sha, inline = field(v, 'deployURL', 'deployUrl'), field(v, 'deploySHA256', 'deploySha256'), field(v, 'deployYAML')
            tools.append({
                'tool': name,
                'version': v.get('version', ''),
                'openshift': [str(m) for m in (openshift if isinstance(openshift, list) else [openshift])],
                'image': v.get('image', ''),
                'channel': v.get('channel', 'stable'),
                # The row brings its own manifest (module-owned bundle, or inline).
                'ownManifest': bool(url or inline),
                'moduleOwned': bool(url and sha),
                # The manifest fields it sets; none: a plugin-only row (generated manifests, or a bundled file).
                'manifestFields': [k for k, value in (('deployURL', url), ('deploySHA256', sha), ('deployYAML', inline)) if value],
                # The tool's range of OpenShift minors, whether it is a packaged upstream project,
                # whether it sets a manifest for every row (spec.deployURL/deployYAML), and whether
                # the storefront has a bundled file for it.
                'minOpenShift': str(spec.get('minOpenShift') or ''),
                'maxOpenShift': str(spec.get('maxOpenShift') or ''),
                'upstream': spec.get('upstream') is not None,
                'toolManifest': bool(field(spec, 'deployURL', 'deployUrl') or field(spec, 'deployYAML')),
                'bundled': bundled,
                # The name storefronts give the ConsolePlugin: what its plugin manifest must say (check 11).
                'consolePlugin': str(spec.get('consolePlugin') or name),
            })
json.dump(tools, sys.stdout)
PY

# ── 2. Check OCP minor completeness ─────────────────────────────────

echo "── OCP minor completeness ──"

MINOR_ISSUES=$(ROLLING_MINORS="$ROLLING_MINORS" python3 - "$ROWS" "${OCP_MINORS[@]}" <<'PY'
import json, re, sys
rows = json.load(open(sys.argv[1]))
catalog_minors = sys.argv[2:]

def minor(v):
    m = re.match(r'^(\d+)\.(\d+)', str(v).strip())
    return (int(m.group(1)), int(m.group(2))) if m else None

# registry/repo:tag@sha256:<digest>, the registry named (as checkModuleBundle wants images pinned).
PINNED = re.compile(r'^[^/@\s]*[.:][^/@\s]*/[^@\s]+:[^@/:\s]+@sha256:[0-9a-f]{64}$')

groups = {}
for r in rows:
    key = (r['tool'], r['version'])
    groups.setdefault(key, []).append(r)

# Tools some of whose rows bring their own manifest (withoutOwnManifest in catalog-actions.ts).
with_manifests = {r['tool'] for r in rows if r['ownManifest']}

issues = []
bad_range = set()

import os
rolling = set(os.environ.get('ROLLING_MINORS', '').split())
def semkey(v):
    core, _, pre = str(v).partition('-')
    nums = [int(x) if x.isdigit() else 0 for x in core.split('.')]
    return (nums, pre == '', pre)
# A rolling minor is required from the tool's first version that lists it on.
first_with = {}
for (tool, ver), entries in groups.items():
    for e in entries:
        for m in e['openshift']:
            if m in rolling and ((tool, m) not in first_with or semkey(ver) < semkey(first_with[(tool, m)])):
                first_with[(tool, m)] = ver
for (tool, ver), entries in sorted(groups.items()):
    lo_text, hi_text = entries[0]['minOpenShift'], entries[0]['maxOpenShift']
    lo, hi = minor(lo_text) if lo_text else None, minor(hi_text) if hi_text else None
    if (lo_text and not lo) or (hi_text and not hi):
        if tool not in bad_range:
            issues.append(f'{tool}: spec.minOpenShift/maxOpenShift ({lo_text or "-"}..{hi_text or "-"}) is not <major>.<minor>')
            bad_range.add(tool)
        continue
    within = lambda m: (lo is None or minor(m) >= lo) and (hi is None or minor(m) <= hi)
    in_range = [m for m in catalog_minors if within(m)]
    if not in_range:
        if tool not in bad_range:
            issues.append(f'{tool}: spec.minOpenShift/maxOpenShift ({lo_text or "-"}..{hi_text or "-"}) leaves none of the catalog\'s OpenShift minors ({", ".join(catalog_minors)})')
            bad_range.add(tool)
        continue
    # A rolling minor is required only from the tool's first version that lists it on.
    wanted = [m for m in in_range
              if m not in rolling or (first_with.get((tool, m)) and semkey(ver) >= semkey(first_with[(tool, m)]))]

    minors = set()
    for e in entries:
        for m in e['openshift']:
            minors.add(m)

    for expected in wanted:
        if expected not in minors:
            issues.append(f'{tool} v{ver} has no openshift {expected} row')
    for m in sorted(minors):
        if minor(m) and not within(m):
            issues.append(f'{tool} v{ver} has an openshift {m} row, outside the tool\'s spec.minOpenShift/maxOpenShift ({lo_text or "-"}..{hi_text or "-"})')

    for e in entries:
        if e['upstream'] and e['moduleOwned']:
            # A packaged upstream project's release: the row names the plugin pinned, as its bundle has it.
            if e['image'] and not PINNED.match(e['image']):
                issues.append(f'{tool} v{ver} image={e["image"]}: a packaged upstream project\'s row names the plugin pinned as registry/repo:tag@sha256:<digest> (as the render script prints it)')
            continue
        if e['upstream'] and e['manifestFields']:
            issues.append(f'{tool} v{ver}: a row of a tool with spec.upstream is module-owned (deployURL and deploySHA256) or plugin-only (no deployURL, deploySHA256 or deployYAML), but this one sets only {", ".join(e["manifestFields"])}')
            continue
        plugin_only = not e['manifestFields'] and not e['toolManifest']
        # The storefront refuses a row without a manifest when the tool's other rows bring
        # theirs and it has no bundled file: generated plugin-only manifests would run this
        # version's plugin against the rest of the tool at another version.
        if plugin_only and tool != 'oct-storefront' and not e['bundled'] and tool in with_manifests:
            issues.append(f'{tool} v{ver}: has no manifest of its own while the tool\'s other rows bring theirs, and the storefront has no catalog/deploy file for it: the storefront refuses to install it from generated plugin-only manifests (give the row its own manifest, or remove it)')
            continue
        # A plugin-only row of a tool on generated manifests may name its image pinned: the
        # author's own release tag and its digest. imageForRow installs a pinned image exactly
        # as written (every storefront since 1.2.5), so no <version>-ocp<minor> tag is needed,
        # and one row may list every minor the build supports. The registry check fails when
        # the tag no longer names the digest; plugin-manifest-check (check 11) proves each
        # listed minor against the image's @console/pluginAPI range.
        if plugin_only and not e['bundled'] and e['image'] and '@sha256:' in e['image']:
            image = e['image']
            tag = image.split('@', 1)[0].rsplit(':', 1)[-1] if ':' in image.split('@', 1)[0].rsplit('/', 1)[-1] else ''
            if not PINNED.match(image):
                issues.append(f'{tool} v{ver} image={image}: a pinned plugin image is registry/repo:tag@sha256:<64 hex>, with the registry and the release tag named')
            elif tag == 'latest':
                issues.append(f'{tool} v{ver} image={image}: pin a release tag, not latest')
            continue
        # Every other row, plugin-only rows of a tool with spec.upstream included (credit only
        # there): the plugin is the row's combined tag for its minor.
        hint = (' (spec.upstream is credit only on a plugin-only row, whose image is the plugin\'s <version>-ocp<minor> tag;'
                ' a packaged upstream project\'s release is module-owned: set deployURL and deploySHA256)') if e['upstream'] else ''
        semver = str(e['version']).strip()
        semver = semver[1:] if semver.startswith('v') else semver
        for m in e['openshift']:
            expected_suffix = f'-ocp{m}'
            if not e['image']:
                continue
            if not e['image'].endswith(expected_suffix):
                issues.append(f'{tool} v{ver} ocp={m} image={e["image"]} should end with {expected_suffix}{hint}')
                continue
            # A plugin-only row installs <repo>:<version>-ocp<minor> (imageForRow rewrites the
            # tag): the tag listed, and checked in the registry, must be exactly that one.
            image = e['image']
            tag = image[image.rfind(':') + 1:] if image.rfind(':') > image.rfind('/') else ''
            if plugin_only and semver and tag != f'{semver}{expected_suffix}':
                issues.append(f'{tool} v{ver} ocp={m} image={image}: a plugin-only row names the plugin by the tag {semver}{expected_suffix} (the storefront installs <repo>:<version>-ocp<minor>){hint}')

for i in issues:
    print(i)
# Tools that list no rolling minor yet: not an error, a note (their tiles show no version on that minor).
tools = sorted({t for (t, _) in groups})
for m in sorted(rolling):
    missing = [t for t in tools if (t, m) not in first_with]
    if missing:
        print(f'NOTE: no OpenShift {m} rows yet: {", ".join(missing)}')
PY
)

if [[ -n "$MINOR_ISSUES" ]]; then
  while IFS= read -r msg; do
    if [[ "$msg" == NOTE:* ]]; then echo "note:  ${msg#NOTE: }"; else error "$msg"; fi
  done <<< "$MINOR_ISSUES"
fi
if [[ -n "$MINOR_ISSUES" ]] && grep -qv '^NOTE:' <<< "$MINOR_ISSUES"; then
  :
else
  green "Every (tool, version) has a row for each OpenShift minor it supports, with the right image"
fi

# ── 3. Collect all image references ──────────────────────────────────

echo ""
echo "── Image references ──"

# From catalog versions[]. A reference with a tag and a digest (a packaged upstream
# project's rows) is looked up by its digest: skopeo refuses references with both, and
# security-check checks that the tag still names that digest.
CATALOG_IMAGES=$(python3 - "$ROWS" <<'PY' | sort -u
import json, re, sys
rows = json.load(open(sys.argv[1]))
for r in rows:
    if r['image']:
        print(re.sub(r':[^@/:]+(@sha256:[0-9a-f]{64})$', r'\1', r['image']))
PY
)

# From deploy YAMLs
DEPLOY_IMAGES=""
if [[ -d "$DEPLOY_DIR" ]]; then
  DEPLOY_IMAGES=$(grep -rh '^[[:space:]]*image:' "$DEPLOY_DIR"/*.yaml 2>/dev/null \
    | sed 's/.*image:[[:space:]]*//' | tr -d '"' | tr -d "'" | sort -u || true)
fi

ALL_IMAGES=$(printf '%s\n%s\n' "$CATALOG_IMAGES" "$DEPLOY_IMAGES" | sort -u | grep -v '^$' || true)
IMAGE_COUNT=$(echo "$ALL_IMAGES" | wc -l)
info "Found $IMAGE_COUNT unique image references"

# ── 4. Registry check ────────────────────────────────────────────────

echo ""
echo "── Registry tag existence ──"

if $SKIP_REGISTRY; then
  yellow "Skipping registry checks (--skip-registry)"
else
  if ! command -v skopeo &>/dev/null; then
    warn "skopeo not found — cannot verify tags exist on registry"
  else
    CHECKED=0
    FAILED=0
    while IFS= read -r img; do
      [[ -z "$img" ]] && continue
      if skopeo inspect --raw --no-creds "docker://$img" &>/dev/null; then
        CHECKED=$((CHECKED + 1))
      else
        error "Tag does not exist or is not public: $img"
        FAILED=$((FAILED + 1))
      fi
    done <<< "$ALL_IMAGES"

    if (( FAILED == 0 )); then
      green "All $CHECKED image tags exist and are public"
    else
      info "$FAILED of $((CHECKED + FAILED)) tags missing"
    fi

    # A plugin-only row's pinned image (check 4): its tag must still name the pinned digest,
    # or the author moved a published tag and the row no longer says which build it is.
    PINNED_ROWS=$(python3 - "$ROWS" <<'PY' | sort -u
import json, sys
for r in json.load(open(sys.argv[1])):
    img = r.get('image') or ''
    if '@sha256:' in img and not r['ownManifest'] and not r['bundled'] and not r['toolManifest']:
        print(img)
PY
)
    MOVED=0
    while IFS= read -r img; do
      [[ -z "$img" ]] && continue
      ref="${img%@*}"; pinned="${img#*@}"
      now=$(skopeo inspect --no-creds --format '{{.Digest}}' "docker://$ref" 2>/dev/null || true)
      if [[ -z "$now" ]]; then
        error "Pinned plugin image's tag does not exist or is not public: $ref (pinned $pinned)"; MOVED=$((MOVED + 1))
      elif [[ "$now" != "$pinned" ]]; then
        error "$ref now resolves to $now, not the pinned $pinned (a published tag was overwritten; pin the new build in a new version)"; MOVED=$((MOVED + 1))
      fi
    done <<< "$PINNED_ROWS"
    if [[ -n "$PINNED_ROWS" ]] && (( MOVED == 0 )); then
      green "Every pinned plugin image's tag still names its digest ($(grep -c . <<< "$PINNED_ROWS"))"
    fi
  fi
fi

# ── 4b. Plugin manifests (what the console checks) ───────────────────

echo ""
echo "── Plugin manifests ──"

if $SKIP_REGISTRY; then
  yellow "Skipping plugin manifest checks (--skip-registry)"
else
  # Exit 2 (bad input) stops the script; registry trouble for one image is a WARN line.
  MANIFEST_RESULTS=$(python3 "$SCRIPT_DIR/plugin-manifest-check.py" "$ROWS")
  if [[ -z "$MANIFEST_RESULTS" ]]; then
    warn "no rows to check"
  else
    while read -r status tool rest; do
      case "$status" in
        OK) green "$tool: $rest" ;;
        WARN) warn "$tool: $rest" ;;
        *) error "$tool: $rest" ;;
      esac
    done <<< "$MANIFEST_RESULTS"
  fi
fi

# ── 5. Deploy YAML vs catalog cross-check ────────────────────────────

echo ""
echo "── Deploy YAML consistency ──"

if [[ -d "$DEPLOY_DIR" ]]; then
  for deploy_file in "$DEPLOY_DIR"/oct-*.yaml; do
    [[ ! -f "$deploy_file" ]] && continue
    tool_name=$(basename "$deploy_file" .yaml)

    # The 4.22 image of the newest row that installs from this bundled file (rows with
    # their own deployURL or deployYAML don't).
    CATALOG_IMAGE=$(python3 - "$ROWS" "$tool_name" <<'PY'
import json, sys
rows = json.load(open(sys.argv[1]))
tool_rows = [r for r in rows if r['tool'] == sys.argv[2] and '4.22' in r['openshift'] and not r['ownManifest']]
if tool_rows:
    key = lambda r: tuple(int(x) if x.isdigit() else 0 for x in str(r['version']).split('-')[0].split('.'))
    tool_rows.sort(key=key, reverse=True)
    print(tool_rows[0]['image'])
PY
)

    # Get the plugin image from the deploy YAML (first image matching the tool name)
    DEPLOY_PLUGIN_IMAGE=$(grep -h '^[[:space:]]*image:' "$deploy_file" 2>/dev/null \
      | sed 's/.*image:[[:space:]]*//' | tr -d '"' | tr -d "'" \
      | grep "$tool_name:" | head -1 || true)

    if [[ -n "$CATALOG_IMAGE" && -n "$DEPLOY_PLUGIN_IMAGE" ]]; then
      if [[ "$CATALOG_IMAGE" == "$DEPLOY_PLUGIN_IMAGE" ]]; then
        green "$tool_name: deploy plugin image matches the newest catalog row without its own manifest"
      else
        error "$tool_name: deploy=$DEPLOY_PLUGIN_IMAGE vs catalog=$CATALOG_IMAGE (newest row without its own manifest)"
      fi
    elif [[ -z "$CATALOG_IMAGE" ]]; then
      warn "$tool_name: no catalog row installs from this file (storefront-only tile, or every row has its own manifest)"
    fi
  done
else
  warn "No catalog/deploy/ directory found"
fi

# Rows with a manifest of their own (module-owned bundles, inline YAML) aren't compared with
# a bundled file; say so per tool, so a module-owned tool isn't missing from this section.
# The storefront's own rows are checked below.
OWN_ROWS=$(python3 - "$ROWS" <<'PY'
import json, sys
by_tool = {}
for r in json.load(open(sys.argv[1])):
    if r['ownManifest'] and r['tool'] != 'oct-storefront':
        by_tool.setdefault(r['tool'], set()).add(str(r['version']))
key = lambda v: tuple(int(x) if x.isdigit() else 0 for x in v.split('-')[0].split('.'))
for tool in sorted(by_tool):
    print(tool, max(by_tool[tool], key=key), len(by_tool[tool]))
PY
)
if [[ -n "$OWN_ROWS" ]]; then
  while read -r tool newest count; do
    green "$tool: $count version(s) up to $newest bring their own manifest (security-check checks module-owned bundles)"
  done <<< "$OWN_ROWS"
fi

# ── 6. BUNDLED_DEPLOY coverage ───────────────────────────────────────

echo ""
echo "── BUNDLED_DEPLOY coverage ──"

if [[ ! -f "$ACTIONS_TS" ]]; then
  warn "catalog-actions.ts not found at $ACTIONS_TS — skipping BUNDLED_DEPLOY check"
else
  if [[ -d "$DEPLOY_DIR" ]]; then
    for deploy_file in "$DEPLOY_DIR"/oct-*.yaml; do
      [[ ! -f "$deploy_file" ]] && continue
      tool_name=$(basename "$deploy_file" .yaml)
      if grep -q "'$tool_name'" "$ACTIONS_TS" 2>/dev/null; then
        green "$tool_name: found in BUNDLED_DEPLOY"
      else
        error "$tool_name: deploy YAML exists but NOT in BUNDLED_DEPLOY map"
      fi
    done
  fi
fi

# Clusters that sync the public catalog never see deployYAML (the API has no such field),
# so a row or tool with both would install the URL there: allow only one.
BOTH=$(python3 - "$CATALOG" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if not d or 'metadata' not in d:
        continue
    spec = d.get('spec') or {}
    for label, o in [('spec', spec)] + [(str(v.get('version')), v) for v in spec.get('versions') or []]:
        if str(o.get('deployYAML') or '').strip() and o.get('deployURL'):
            print(f"{d['metadata'].get('name')} {label}")
PY
)
if [[ -n "$BOTH" ]]; then
  while IFS= read -r row; do error "$row: sets both deployYAML and deployURL; set only one"; done <<<"$BOTH"
else
  green "no row sets both deployYAML and deployURL"
fi

# ── 7. Deploy YAML kinds the storefront can apply ───────────────────

echo ""
echo "── Deploy YAML kinds ──"

MODELS_TS="$REPO_DIR/src/utils/k8s-models.ts"
if [[ -d "$DEPLOY_DIR" && -f "$MODELS_TS" ]]; then
  KIND_ISSUES=$(python3 - "$DEPLOY_DIR" "$MODELS_TS" <<'PY'
import glob, os, re, sys, yaml
deploy_dir, models_ts = sys.argv[1], sys.argv[2]
src = open(models_ts).read()
block = src[src.index("KIND_MODELS"):]
block = block[:block.index("};")]
supported = set(re.findall(r"^\s*(\w+):", block, re.M))
for f in sorted(glob.glob(os.path.join(deploy_dir, "oct-*.yaml"))):
    kinds = {d.get("kind") for d in yaml.safe_load_all(open(f)) if isinstance(d, dict) and d.get("kind")}
    missing = sorted(kinds - supported)
    name = os.path.basename(f)[:-5]
    print(("MISSING " if missing else "OK ") + name + (" " + ",".join(missing) if missing else ""))
PY
)
  while read -r status tool kinds; do
    [[ -z "$status" ]] && continue
    if [[ "$status" == "OK" ]]; then
      green "$tool: every kind is in KIND_MODELS"
    else
      error "$tool: Add fails on unsupported kind(s) $kinds (add them to KIND_MODELS in k8s-models.ts)"
    fi
  done <<< "$KIND_ISSUES"
fi

# ── 7b. Packaged upstream projects (spec.upstream) ──────────────────

echo ""
echo "── Packaged upstream projects ──"

UPSTREAM_ISSUES=$(python3 - "$CATALOG" <<'PY'
import re, sys, yaml
from urllib.parse import urlsplit

def field(o, *keys):
    # As the storefront reads it: trimmed, blank is none.
    for k in keys:
        value = str(o.get(k) or '').strip()
        if value:
            return value
    return ''

def https(v):
    if not isinstance(v, str) or v != v.strip():
        return False
    try:
        u = urlsplit(v)
        return u.scheme == 'https' and bool(u.hostname) and u.username is None and u.password is None
    except ValueError:
        return False

for d in yaml.safe_load_all(open(sys.argv[1])):
    if not d or 'metadata' not in d:
        continue
    name = d['metadata'].get('name')
    up = (d.get('spec') or {}).get('upstream')
    if up is None:
        continue
    if not isinstance(up, dict):
        print(f'BAD {name} spec.upstream must be a mapping with git, author and issues')
        continue
    extra = sorted(set(up) - {'git', 'author', 'issues'})
    if extra:
        print(f'BAD {name} spec.upstream has unknown keys: {", ".join(map(str, extra))} (only git, author, issues)')
    for key in ('git', 'issues'):
        if not https(up.get(key)):
            print(f'BAD {name} spec.upstream.{key} must be an https URL (got {up.get(key)!r})')
    author = up.get('author')
    # Controls and invisible format characters (bidi overrides and isolates, zero-width...): HIDDEN_CHARS in parse-tools.ts.
    hidden = r'[\x00-\x1f\x7f-\x9f\xad\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\U000e0001\U000e0020-\U000e007f]'
    if not isinstance(author, str) or not author.strip() or len(author.strip()) > 100 or re.search(hidden, author):
        print(f'BAD {name} spec.upstream.author must be a non-empty name of at most 100 characters, without control or invisible formatting characters (got {author!r})')
    else:
        # Module-owned rows make it a packaged upstream project; on plugin-only rows it is credit only.
        rows = (d.get('spec') or {}).get('versions') or []
        kind = 'packaged upstream project' if any(field(v, 'deployURL', 'deployUrl') and field(v, 'deploySHA256', 'deploySha256') for v in rows) else 'plugin-only, upstream credit'
        print(f'OK {name} {kind}, by {author.strip()} ({up.get("git")})')
    # Every row's manifest decides what spec.upstream means for it (check 4), so a manifest for
    # every row at the tool level would make that unclear: none on such a tool.
    tool_level = [k for k, keys in (('deployURL', ('deployURL', 'deployUrl')), ('deployYAML', ('deployYAML',))) if field(d.get('spec') or {}, *keys)]
    if tool_level:
        print(f'BAD {name} a tool with spec.upstream sets its manifests on its rows (module-owned rows) or nowhere (plugin-only rows), not as spec.{" or spec.".join(tool_level)}')
PY
)
if [[ -z "$UPSTREAM_ISSUES" ]]; then
  green "no tool sets spec.upstream"
else
  while read -r status tool rest; do
    if [[ "$status" == "OK" ]]; then green "$tool: $rest"
    else error "$tool: $rest"; fi
  done <<< "$UPSTREAM_ISSUES"
fi

# ── 7c. Report an issue (spec.git or spec.upstream.issues) ──────────

echo ""
echo "── Report an issue ──"

ISSUE_LINKS=$(python3 - "$CATALOG" <<'PY'
import re, sys, yaml
# As src/utils/issue-link.ts reads them.
repo = re.compile(r'^https://github\.com/[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}?(?:\.git)?/?$')
for d in yaml.safe_load_all(open(sys.argv[1])):
    if not d or 'metadata' not in d:
        continue
    name, spec = d['metadata'].get('name'), d.get('spec') or {}
    up = spec.get('upstream') if isinstance(spec.get('upstream'), dict) else {}
    issues, git = str(up.get('issues') or ''), str(spec.get('git') or '').strip()
    if issues.startswith('https://'):
        print(f'OK {name} {issues} (spec.upstream.issues)')
    elif repo.match(git) and not git.rstrip('/').endswith(('/.', '/..')):
        print(f'OK {name} {git.rstrip("/")}/issues/new')
    else:
        print(f'BAD {name} has nowhere to report issues: spec.git must be its GitHub repository (https://github.com/<owner>/<repo>, got {git!r}), or set spec.upstream.issues')
PY
)
BAD_LINKS=$(grep -c '^BAD' <<< "$ISSUE_LINKS" || true)
while read -r status tool rest; do
  [[ "$status" == "BAD" ]] && error "$tool: $rest"
done <<< "$ISSUE_LINKS"
if (( BAD_LINKS == 0 )); then
  green "every tool's tile can open a new issue ($(grep -c '^OK' <<< "$ISSUE_LINKS") tools; their repositories must keep Issues turned on)"
fi

# ── 8. Storefront lists its own version ─────────────────────────────

echo ""
echo "── Storefront self-update row ──"

SF_VERSION=$(sed -n "s/.*STOREFRONT_VERSION = '\([^']*\)'.*/\1/p" "$REPO_DIR/src/utils/catalog-types.ts")
[[ -n "$SF_VERSION" ]] || { red "STOREFRONT_VERSION not found in src/utils/catalog-types.ts"; exit 2; }
SF_ROWS=$(python3 - "$CATALOG" "$SF_VERSION" <<'PY'
import sys, yaml
cat, ver = sys.argv[1], sys.argv[2]
minors = set()
for d in yaml.safe_load_all(open(cat)):
    if d and d.get("metadata", {}).get("name") == "oct-storefront":
        for v in d["spec"].get("versions", []):
            if str(v.get("version")) == ver:
                o = v.get("openshift")
                minors.update(o if isinstance(o, list) else [o])
print(" ".join(sorted(minors)))
PY
)
for minor in "${OCP_MINORS[@]}"; do
  if [[ " $SF_ROWS " == *" $minor "* ]]; then
    green "oct-storefront $SF_VERSION has an OpenShift $minor row"
  else
    error "oct-storefront $SF_VERSION (STOREFRONT_VERSION) has no OpenShift $minor row in community.yaml: installed storefronts will never be offered this release"
  fi
done

# A row may need a newer storefront (versions[].minStorefront), but never one newer
# than this storefront: it couldn't install its own catalog's row.
TOO_NEW=$(python3 - "$CATALOG" "$SF_VERSION" <<'PY'
import sys, yaml
cat, ver = sys.argv[1], sys.argv[2]
key = lambda v: tuple(int(x) if x.isdigit() else 0 for x in str(v).split("-")[0].split("."))
for d in yaml.safe_load_all(open(cat)):
    if not d:
        continue
    for v in d.get("spec", {}).get("versions", []) or []:
        m = v.get("minStorefront")
        if m and key(m) > key(ver):
            print(f'{d["metadata"]["name"]} {v.get("version")} (minStorefront {m})')
PY
)
if [ -n "$TOO_NEW" ]; then
  while IFS= read -r row; do error "$row needs a newer storefront than STOREFRONT_VERSION $SF_VERSION: bump STOREFRONT_VERSION first"; done <<<"$TOO_NEW"
else
  green "no catalog row needs a storefront newer than $SF_VERSION"
fi

# ── 9. Storefront self-update manifest ──────────────────────────────

echo ""
echo "── Storefront self-update manifest ──"

UPGRADE_YAML="$REPO_DIR/deploy/upgrade.yaml"
if [[ ! -f "$UPGRADE_YAML" ]]; then
  error "deploy/upgrade.yaml missing (run scripts/gen-upgrade-yaml.py)"
elif ! python3 "$SCRIPT_DIR/gen-upgrade-yaml.py" --check; then
  error "deploy/upgrade.yaml is out of date with deploy/install.yaml (run scripts/gen-upgrade-yaml.py)"
else
  green "deploy/upgrade.yaml matches deploy/install.yaml"
fi
# The storefront's ConfigMaps hold cluster state: oc apply puts back whatever install.yaml
# sets in them on every re-apply. A catalog there goes stale (the storefront seeds the cache
# from the catalog in its image, ensureCacheSeeded); a tools.yaml there empties the cluster's
# external tools. Both stay data: {}.
CM_KEYS=$(python3 - "$REPO_DIR/deploy/install.yaml" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if not isinstance(d, dict) or d.get("kind") != "ConfigMap":
        continue
    name = (d.get("metadata") or {}).get("name")
    keys = sorted(set(d.get("data") or {}) | set(d.get("binaryData") or {}))
    if name in ("community-tools-cache", "community-tools-external") and keys:
        print(name, " ".join(keys))
PY
)
if [[ -n "$CM_KEYS" ]]; then
  while read -r cm keys; do
    if [[ "$cm" == community-tools-cache ]]; then
      error "deploy/install.yaml's community-tools-cache ConfigMap sets $keys: leave its data empty (the storefront seeds it from its bundled catalog)"
    else
      error "deploy/install.yaml's community-tools-external ConfigMap sets $keys: leave its data empty (re-applying would empty the cluster's external tools)"
    fi
  done <<< "$CM_KEYS"
else
  green "deploy/install.yaml carries no catalog copy and no external tools list"
fi
UNSUPPORTED=$(python3 - "$UPGRADE_YAML" "$REPO_DIR/src/utils/k8s-models.ts" <<'PY'
import re, sys, yaml
src = open(sys.argv[2]).read()
block = src[src.index("KIND_MODELS"):]
block = block[:block.index("};")]
supported = set(re.findall(r"^\s*(\w+):", block, re.M))
kinds = {d.get("kind") for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)}
print(" ".join(sorted(kinds - supported)))
PY
)
if [[ -n "$UNSUPPORTED" ]]; then
  error "deploy/upgrade.yaml has kinds installed storefronts cannot apply: $UNSUPPORTED"
else
  green "deploy/upgrade.yaml uses only appliable kinds"
fi
# Older storefronts apply upgrade.yaml to update themselves, so it must not contain kinds
# they can't apply (checking against this storefront's own kinds would miss that).
NEWER=$(python3 - "$UPGRADE_YAML" "$REPO_DIR/src/utils/k8s-models.ts" <<'PY'
import re, sys, yaml
# KIND_SINCE: the kinds newer storefronts added, with the release that first applies them.
src = open(sys.argv[2]).read()
block = src[src.index("export const KIND_SINCE"):]
block = block[:block.index("};")]
newer = dict(re.findall(r"^\s*(\w+):\s*'([^']+)'", block, re.M))
if not newer:
    sys.exit("KIND_SINCE not found in k8s-models.ts")
kinds = {d.get("kind") for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)}
print(" ".join(f"{k} (storefront {newer[k]})" for k in sorted(kinds & set(newer))))
PY
)
if [[ -n "$NEWER" ]]; then
  error "deploy/upgrade.yaml has kinds older storefronts cannot apply when they update themselves: $NEWER"
else
  green "deploy/upgrade.yaml has no kinds older storefronts cannot apply"
fi
BAD_URLS=$(python3 - "$CATALOG" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("metadata", {}).get("name") == "oct-storefront":
        for v in d["spec"].get("versions", []):
            u = v.get("deployURL", "")
            if u and not u.endswith("/deploy/upgrade.yaml"):
                print(v.get("version"))
PY
)
if [[ -n "$BAD_URLS" ]]; then
  error "oct-storefront rows whose deployURL is not deploy/upgrade.yaml: $BAD_URLS"
else
  green "oct-storefront rows point deployURL at deploy/upgrade.yaml"
fi
# Each row must install the manifest of its own release: the URL ref is the row's
# gitRef (a release tag), never a branch whose content changes after review.
OFF_REF=$(python3 - "$CATALOG" <<'PY'
import sys, yaml
base = "https://raw.githubusercontent.com/openshift-community-tools/oct-storefront/"
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("metadata", {}).get("name") == "oct-storefront":
        for v in d["spec"].get("versions", []) or []:
            ref = str(v.get("gitRef") or "")
            if not ref or v.get("deployURL") != f"{base}{ref}/deploy/upgrade.yaml":
                print(v.get("version"))
PY
)
if [[ -z "$OFF_REF" ]]; then
  green "oct-storefront rows point deployURL at their own gitRef"
else
  msg="oct-storefront rows whose deployURL is not .../oct-storefront/<gitRef>/deploy/upgrade.yaml: $(sort -uV <<<"$OFF_REF" | tr '\n' ' ')"
  if $SELF_ROW_REF_CHECK; then
    error "$msg"
  else
    warn "$msg (not failing: --skip-self-row-ref-check)"
  fi
fi

# ── Summary ──────────────────────────────────────────────────────────

echo ""
echo "═══ Summary ═══"
if (( ERRORS > 0 )); then
  red "$ERRORS error(s), $WARNINGS warning(s)"
  exit 1
else
  green "All checks passed ($WARNINGS warning(s))"
  exit 0
fi
