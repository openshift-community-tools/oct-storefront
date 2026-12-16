#!/usr/bin/env bash
# render-module-bundle.sh — the digest-pinned deploy/bundle.yaml of a module-owned release
# (docs/extension-standard.md "Release", AGENTS.md "Module-owned bundles").
#
# Run it from the module's checkout, after the release images for every OpenShift minor the
# release serves (every catalog minor, unless --minors) are public:
#   <storefront>/scripts/render-module-bundle.sh --tool oct-storage-bench --version 0.2.1 \
#     deploy/namespace.yaml deploy/rbac.yaml deploy/service.yaml deploy/deployment.yaml \
#     deploy/consoleplugin.yaml deploy/networkpolicy.yaml
#
# It joins the manifests in the order given under a one-line "generated" header, pins every
# container image to tag@sha256 with an anonymous registry lookup (which also proves the
# image is public), writes the bundle (default deploy/bundle.yaml) and prints its sha256. It
# copies the bundle to this storefront checkout's .cache/oct-bundles/<sha256>.yaml, for
# `yarn security-check --local-bundles` (not a --preview bundle, which CI refuses anyway).
#
# Catalog rows point at the commit that holds the bundle, so: commit deploy/bundle.yaml
# alone and run the same command again. When HEAD's deploy/bundle.yaml is exactly what it
# renders, it prints a row for each OpenShift minor it serves, with deployURL at that commit.
# Then tag v<version> on that commit.
#
# It refuses (exit 1):
#   - an image that isn't registry/repo:tag (no tag, :latest, or already pinned: manifests
#     keep tags), doesn't exist or isn't public;
#   - an -ocp<minor> tag whose counterpart for another minor it serves is missing or another
#     build: one bundle serves every minor;
#   - no plugin image .../<tool>:<semver>-ocp<minor> (with --upstream: no container named
#     plugin in the plugin Deployment);
#   - release mistakes: a plugin image of another version than --version, a tag v<version>
#     (here or on origin) that isn't on the commit holding this bundle, a branch named
#     v<version> on origin, manifests that aren't committed. --preview only warns about
#     these, to look at the output before the release images exist; its bundle starts with
#     a PREVIEW line, which CI refuses, and it prints no rows.
# It never builds, pushes, commits or tags, and needs no credentials.
#
# Requires: bash, git, python3 with PyYAML, skopeo.
#
# Options:
#   --tool <id>        catalog id, also the plugin image's repository name
#   --version <x.y.z>  the release
#   --repo <name>      repository under github.com/openshift-community-tools (default: --tool)
#   --out <file>       where to write the bundle, relative to the repository root (default:
#                      deploy/bundle.yaml); the rows always point at deploy/bundle.yaml
#   --minors "<m> ..." the OpenShift minors the release serves, separated by spaces or commas
#                      (default: every minor the catalog supports, 4.21, 4.22 and 5.0); match the
#                      tool's spec.minOpenShift and spec.maxOpenShift
#   --upstream         a packaged upstream project (spec.upstream): the plugin image is the
#                      container named plugin in the Deployment named --plugin, from any
#                      registry, with any release tag (not checked against <semver>-ocp<minor>
#                      or --version); the rows' image is that image pinned (tag@sha256)
#   --plugin <name>    with --upstream: the plugin Deployment, named after spec.consolePlugin
#                      (default: --tool)
#   --preview          see above

set -euo pipefail
# python3 -c runs with the module checkout as its directory: never import from it (a
# planted re.py). Not -I, which would also drop the user site-packages PyYAML may be in.
export PYTHONSAFEPATH=1

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
STOREFRONT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SUPPORTED=("4.21" "4.22" "5.0")   # OCP_MINORS in validate-catalog.sh, CATALOG_MINORS in scripts/module-bundle.ts
MIN_STOREFRONT="1.7.0"   # MODULE_MIN_STOREFRONT in scripts/module-bundle.ts; newer when a kind needs it (KIND_SINCE)
BUNDLE_PATH="deploy/bundle.yaml"

TOOL="" VERSION="" REPO="" OUT="$BUNDLE_PATH" PREVIEW=false WARNED=false
MINORS_ARG="" UPSTREAM=false PLUGIN_NAME=""
SOURCES=()

die()  { printf 'render-module-bundle: %s\n' "$1" >&2; exit 1; }
warn() { printf 'render-module-bundle: WARNING: %s\n' "$1" >&2; WARNED=true; }
# A release mistake: refused, or only a warning with --preview.
release_check() { if $PREVIEW; then warn "$1 (--preview)"; else die "$1"; fi; }

while (($#)); do
  case "$1" in
    --tool|--version|--repo|--out|--minors|--plugin)
      (($# >= 2)) || die "$1 needs a value"
      case "$1" in
        --tool) TOOL=$2 ;; --version) VERSION=$2 ;; --repo) REPO=$2 ;; --out) OUT=$2 ;;
        --minors) MINORS_ARG=$2 ;; --plugin) PLUGIN_NAME=$2 ;;
      esac
      shift 2 ;;
    --preview) PREVIEW=true; shift ;;
    --upstream) UPSTREAM=true; shift ;;
    -h|--help) sed -n '2,/^$/s/^# \{0,1\}//p' "$0"; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) SOURCES+=("$1"); shift ;;
  esac
done

[[ "$TOOL" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "--tool <id> is required (lowercase letters, digits and dashes)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version <x.y.z> is required"
REPO=${REPO:-$TOOL}
[[ "$REPO" =~ ^[A-Za-z0-9._-]+$ ]] || die "--repo must be a repository name"
# The minors this release serves, in the catalog's order.
MINORS=()
if [[ -n "$MINORS_ARG" ]]; then
  read -ra WANTED <<<"${MINORS_ARG//,/ }"
  ((${#WANTED[@]})) || die "--minors needs at least one OpenShift minor (${SUPPORTED[*]})"
  for w in "${WANTED[@]}"; do
    [[ " ${SUPPORTED[*]} " == *" $w "* ]] || die "--minors: $w is not an OpenShift minor the catalog supports (${SUPPORTED[*]})"
  done
  for m in "${SUPPORTED[@]}"; do [[ " ${WANTED[*]} " != *" $m "* ]] || MINORS+=("$m"); done
else
  MINORS=("${SUPPORTED[@]}")
fi
if $UPSTREAM; then
  PLUGIN_NAME=${PLUGIN_NAME:-$TOOL}
  [[ "$PLUGIN_NAME" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || die "--plugin must be a Deployment name"
else
  [[ -z "$PLUGIN_NAME" ]] || die "--plugin only applies with --upstream (otherwise the plugin image is .../$TOOL:<semver>-ocp<minor>)"
fi
((${#SOURCES[@]})) || die "no manifests given (deploy/*.yaml, in apply order)"
for f in "${SOURCES[@]}"; do [[ -f "$f" ]] || die "no such manifest: $f"; done
command -v skopeo >/dev/null || die "skopeo not found"

trap 'printf "render-module-bundle: failed at line %s\n" "$LINENO" >&2; exit 2' ERR
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

TOP=$(git rev-parse --show-toplevel 2>/dev/null) || die "run it from the module's git checkout"
[[ "$OUT" = /* ]] || OUT="$TOP/$OUT"

# Every manifest is tracked (not new, not ignored) and committed as it is.
git ls-files --error-unmatch -- "${SOURCES[@]}" >/dev/null 2>&1 || release_check "manifests that aren't committed: add them to the module's git first"
dirty=$(GIT_OPTIONAL_LOCKS=0 git status --porcelain -- "${SOURCES[@]}" 2>&1) || die "git status failed: $dirty"
[[ -z "$dirty" ]] || release_check "manifests with uncommitted changes: $(tr '\n' ' ' <<<"$dirty")"

# ── Join, check and pin (Python: YAML-aware; data only through files and arguments) ──

read -r -d '' PY <<'PY' || true
import hashlib, os, re, sys, yaml

def fail(msg):
    sys.exit("render-module-bundle: " + msg)

def get(node, key):
    if isinstance(node, yaml.MappingNode):
        for k, v in node.value:
            if isinstance(k, yaml.ScalarNode) and k.value == key:
                return v
    return None

def image_nodes(text):
    """The image scalar of every container and init container of a pod template, in order."""
    out, seen = [], set()
    for doc in yaml.compose_all(text):
        kind = get(doc, "kind")
        kind = kind.value if isinstance(kind, yaml.ScalarNode) else None
        spec = get(doc, "spec")
        if kind == "CronJob":
            spec = get(get(spec, "jobTemplate"), "spec")
        pod = spec if kind == "Pod" else get(get(spec, "template"), "spec")
        for key in ("initContainers", "containers"):
            seq = get(pod, key)
            for c in seq.value if isinstance(seq, yaml.SequenceNode) else []:
                image = get(c, "image")
                if not isinstance(image, yaml.ScalarNode) or not image.value:
                    fail(f"{kind}: a container has no image")
                if image.style in ("|", ">"):
                    fail(f"{image.value}: write the image as a plain or quoted string")
                if image.start_mark.index not in seen:  # an alias is the same node
                    seen.add(image.start_mark.index)
                    out.append(image)
    return out

mode, args = sys.argv[1], sys.argv[2:]
if mode == "join":
    out, tool, version, top, preview, joined_path, images_path, *sources = args
    if os.path.realpath(out) in {os.path.realpath(s) for s in sources}:
        fail(f"{out} is the output: never render the bundle from itself")
    # The header names the manifests relative to the module repository, however they were
    # typed, so the bytes (and the sha256) don't depend on the shell's directory.
    names = []
    for src in sources:
        rel = os.path.relpath(os.path.realpath(src), os.path.realpath(top))
        if rel == ".." or rel.startswith(".." + os.sep):
            fail(f"{src} is outside the module repository")
        names.append(rel.replace(os.sep, "/"))
    parts = []
    for src in sources:
        try:
            text = open(src, "rb").read().decode("utf-8")
        except UnicodeDecodeError as e:
            fail(f"{src} is not UTF-8 ({e})")
        lines = text.lstrip("\ufeff").replace("\r\n", "\n").split("\n")
        # The bundle puts one document separator between files.
        while lines and lines[0].strip() in ("", "---"):
            lines.pop(0)
        while lines and lines[-1].strip() in ("", "---"):
            lines.pop()
        if not lines:
            fail(f"{src} is empty")
        parts.append("\n".join(lines))
    head = "# PREVIEW, not a release bundle: generated" if preview == "true" else "# Generated"
    joined = (f"{head} by oct-storefront scripts/render-module-bundle.sh for {tool} {version} from "
              f"{', '.join(names)}. Do not edit: images are pinned by digest.\n" + "\n---\n".join(parts) + "\n")
    try:
        docs = [d for d in yaml.safe_load_all(joined) if d is not None]
    except yaml.YAMLError as e:
        fail(f"the manifests are not valid YAML: {e}")
    if not docs or any(not (isinstance(d, dict) and d.get("kind")) for d in docs):
        fail("every document must be a Kubernetes object with a kind")
    images = list(dict.fromkeys(n.value for n in image_nodes(joined)))
    errors = []
    for image in images:
        name = image.split("@")[0]
        first = name.split("/")[0]
        if "@" in image:
            errors.append(f"{image}: already pinned; keep repo:tag in the manifests and let the script pin it")
        elif name.rfind(":") <= name.rfind("/"):
            errors.append(f"{image}: no tag")
        elif name.endswith(":latest"):
            errors.append(f"{image}: :latest is not a release")
        elif "/" not in name or not ("." in first or ":" in first or first == "localhost"):
            errors.append(f"{image}: name the registry (quay.io/..., docker.io/...)")
    if errors:
        fail("\nrender-module-bundle: ".join(errors))
    open(joined_path, "w", encoding="utf-8").write(joined)
    open(images_path, "w").write("".join(i + "\n" for i in images))
elif mode == "pin":
    # Edits exactly the container image scalars (found by parsing), so comments, other
    # fields and other documents keep their bytes.
    joined_path, pins_path, bundle_path = args
    pins = dict(line.split(" ", 1) for line in open(pins_path).read().splitlines() if line)
    for image, pin in pins.items():
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", pin):
            fail(f"bad digest for {image}: {pin!r}")
    text = open(joined_path, encoding="utf-8").read()
    for node in sorted(image_nodes(text), key=lambda n: n.start_mark.index, reverse=True):
        quote = node.style if node.style in ("'", '"') else ""
        pinned = f"{quote}{node.value}@{pins[node.value]}{quote}"
        text = text[: node.start_mark.index] + pinned + text[node.end_mark.index :]
    for node in image_nodes(text):
        name = node.value.split("@")[0]
        if node.value != f"{name}@{pins.get(name)}":
            fail(f"couldn't pin {node.value}")
    open(bundle_path, "w", encoding="utf-8", newline="\n").write(text)
elif mode == "plugin":
    # --upstream: the image of the container named plugin in the Deployment named after the plugin.
    joined_path, name = args
    found = []
    for doc in yaml.safe_load_all(open(joined_path, encoding="utf-8")):
        if not (isinstance(doc, dict) and doc.get("kind") == "Deployment" and (doc.get("metadata") or {}).get("name") == name):
            continue
        pod = ((doc.get("spec") or {}).get("template") or {}).get("spec") or {}
        found += [c.get("image") for c in pod.get("containers") or [] if isinstance(c, dict) and c.get("name") == "plugin"]
    if len(found) != 1 or not isinstance(found[0], str):
        fail(f"no plugin image: --upstream needs one Deployment {name} with a container named plugin")
    print(found[0])
elif mode == "minstorefront":
    # The rows' minStorefront: the default, or the release that first applies a newer kind the
    # bundle has (KIND_SINCE in this storefront's src/utils/k8s-models.ts; bundleMinStorefront).
    # Fails closed: without the map the rows could name a storefront too old for the bundle.
    joined_path, models_ts, minimum = args
    key = lambda v: tuple(int(x) for x in v.split("."))
    try:
        src = open(models_ts, encoding="utf-8").read()
        block = src[src.index("export const KIND_SINCE"):]
        since = dict(re.findall(r"^\s*(\w+):\s*'(\d+\.\d+\.\d+)'", block[: block.index("};")], re.M))
    except (OSError, ValueError) as e:
        fail(f"can't read KIND_SINCE from {models_ts} ({e}); run the script from an oct-storefront checkout")
    if not since:
        fail(f"no KIND_SINCE entries in {models_ts}; run the script from an oct-storefront checkout")
    kinds = {d.get("kind") for d in yaml.safe_load_all(open(joined_path, encoding="utf-8")) if isinstance(d, dict)}
    print(max([minimum] + [since[k] for k in kinds if k in since], key=key))
elif mode == "sha256":
    print(hashlib.sha256(open(args[0], "rb").read()).hexdigest())
PY

# A refusal from Python has printed why; nothing is written.
python3 -c "$PY" join "$OUT" "$TOOL" "$VERSION" "$TOP" "$PREVIEW" "$WORK/joined.yaml" "$WORK/images" "${SOURCES[@]}" || exit 1

# The registry's digest of a reference: the sha256 of its raw manifest, read without
# credentials (for a multi-arch image, the list's digest; any architecture works).
digest() {
  local h
  skopeo inspect --raw --no-creds "docker://$1" >"$WORK/manifest" 2>"$WORK/err" || return 1
  h=$(python3 -c "$PY" sha256 "$WORK/manifest" 2>"$WORK/err") || return 1
  [[ "$h" =~ ^[0-9a-f]{64}$ ]] || { echo "bad digest: $h" >"$WORK/err"; return 1; }
  printf 'sha256:%s\n' "$h"
}

PLUGIN="" PLUGIN_DIGEST=""
# A packaged upstream project's plugin is the container named plugin, whatever its image's name.
if $UPSTREAM; then PLUGIN=$(python3 -c "$PY" plugin "$WORK/joined.yaml" "$PLUGIN_NAME") || exit 1; fi
: >"$WORK/pins"
while IFS= read -r image; do
  d=$(digest "$image") || die "$image does not exist or is not public: $(head -1 "$WORK/err")"
  if [[ "$image" =~ -ocp[0-9]+\.[0-9]+$ ]]; then
    for minor in "${MINORS[@]}"; do
      other="${image%-ocp*}-ocp$minor"
      [[ "$other" == "$image" ]] && continue
      o=$(digest "$other") || die "$image: $other does not exist or is not public (publish every minor the release serves: ${MINORS[*]})"
      [[ "$o" == "$d" ]] || die "$image and $other are different builds ($d, $o): one bundle serves every minor, so tag one build for each"
    done
  fi
  printf '%s %s\n' "$image" "$d" >>"$WORK/pins"
  if $UPSTREAM; then
    [[ "$image" != "$PLUGIN" ]] || PLUGIN_DIGEST=$d
    continue
  fi
  repo=${image%:*}
  if [[ "${repo##*/}" == "$TOOL" ]]; then
    [[ -z "$PLUGIN" ]] || die "two plugin images: $PLUGIN and $image"
    PLUGIN=$image
  fi
done <"$WORK/images"

if $UPSTREAM; then
  [[ -n "$PLUGIN_DIGEST" ]] || die "couldn't pin the plugin image $PLUGIN"
else
  [[ -n "$PLUGIN" ]] || die "no plugin image .../$TOOL:<semver>-ocp<minor> in the manifests"
  PLUGIN_REPO=${PLUGIN%:*}
  PLUGIN_TAG=${PLUGIN##*:}
  [[ "$PLUGIN_TAG" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+-ocp[0-9]+\.[0-9]+$ ]] || die "plugin image $PLUGIN: the tag must be <semver>-ocp<minor>"
  [[ "${PLUGIN_TAG%-ocp*}" == "$VERSION" ]] || release_check "plugin image $PLUGIN is not version $VERSION (point deploy/ at the release's images)"
fi

python3 -c "$PY" pin "$WORK/joined.yaml" "$WORK/pins" "$WORK/bundle.yaml" || exit 1
MIN_STOREFRONT=$(python3 -c "$PY" minstorefront "$WORK/joined.yaml" "$STOREFRONT_DIR/src/utils/k8s-models.ts" "$MIN_STOREFRONT") || exit 1
SHA=$(python3 -c "$PY" sha256 "$WORK/bundle.yaml")

# ── The commit the rows point at, and the tag ────────────────────────

COMMIT=""
if git show "HEAD:$BUNDLE_PATH" >"$WORK/committed" 2>/dev/null && cmp -s "$WORK/committed" "$WORK/bundle.yaml"; then
  COMMIT=$(git rev-parse HEAD)
fi
local_tag=$(git rev-parse -q --verify "refs/tags/v$VERSION^{commit}" 2>/dev/null || true)
remote_tag=
[[ -z "$local_tag" || "$local_tag" == "$COMMIT" ]] || release_check "tag v$VERSION is on $local_tag, which doesn't hold this bundle as $BUNDLE_PATH: the tag must be on the bundle's commit"
if git remote get-url origin >/dev/null 2>&1; then
  if remote=$(GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -oBatchMode=yes' git ls-remote origin "refs/tags/v$VERSION" "refs/tags/v$VERSION^{}" "refs/heads/v$VERSION" 2>&1); then
    remote_tag=$(awk -v t="refs/tags/v$VERSION" '$2 == t "^{}" {p = $1} $2 == t {d = $1} END {print (p != "" ? p : d)}' <<<"$remote")
    [[ -z "$remote_tag" || "$remote_tag" == "$COMMIT" ]] || release_check "tag v$VERSION on origin is on $remote_tag, which doesn't hold this bundle: the tag must be on the bundle's commit"
    ! cut -f2 <<<"$remote" | grep -qxF "refs/heads/v$VERSION" || release_check "origin has a branch named v$VERSION; delete it (CI refuses a release tag whose name is also a branch)"
  else
    warn "couldn't list origin's tags ($(head -1 <<<"$remote")); checked local tags only"
  fi
fi

mkdir -p "$(dirname "$OUT")"
cp "$WORK/bundle.yaml" "$OUT"
if ! $PREVIEW; then
  mkdir -p "$STOREFRONT_DIR/.cache/oct-bundles"
  cp "$WORK/bundle.yaml" "$STOREFRONT_DIR/.cache/oct-bundles/$SHA.yaml"
fi

if $PREVIEW; then
  if $WARNED; then printf 'PREVIEW: not a release bundle (see the warnings above); CI refuses it.\n\n'
  else printf 'PREVIEW: not a release bundle; CI refuses it.\n\n'; fi
fi
printf 'Wrote %s\nsha256: %s\n' "$OUT" "$SHA"
if $PREVIEW || [[ -z "$COMMIT" ]]; then
  $PREVIEW || printf '\nCommit it as %s, alone, and run this again: the catalog rows point at that commit.\n' "$BUNDLE_PATH"
  exit 0
fi

URL="https://raw.githubusercontent.com/openshift-community-tools/$REPO/$COMMIT/$BUNDLE_PATH"
printf '\nCatalog rows: add them at the top of spec.versions in catalog/tools/%s.yaml and run scripts/gen-catalog.py.\n\n' "$TOOL"
for minor in "${MINORS[@]}"; do
  # A packaged upstream project's rows name the plugin as the bundle pins it (storefront 1.7
  # runs the row's image; a digest reference is kept as it is).
  if $UPSTREAM; then row_image="$PLUGIN@$PLUGIN_DIGEST"; else row_image="$PLUGIN_REPO:$VERSION-ocp$minor"; fi
  cat <<ROW
    - version: "$VERSION"
      channel: stable
      openshift: ["$minor"]
      image: $row_image
      gitRef: v$VERSION
      deployURL: $URL
      deploySHA256: "$SHA"
      minStorefront: "$MIN_STOREFRONT"
ROW
done
# The order after this is the guide's (docs/extension-standard.md, 3.7 steps 6 and 7).
PR_STEP="Push the tag, then open"
if [[ -n "$COMMIT" && "$remote_tag" == "$COMMIT" ]]; then
  TAG_STEP="Tag v$VERSION is on $COMMIT, and on origin."
  PR_STEP="Open"
elif [[ -n "$COMMIT" && "$local_tag" == "$COMMIT" ]]; then
  TAG_STEP="Tag v$VERSION is on $COMMIT; push it: git push origin v$VERSION"
else
  TAG_STEP="Tag v$VERSION on $COMMIT (annotated) and push the tag: git tag -a v$VERSION -m \"$TOOL $VERSION\" $COMMIT && git push origin v$VERSION"
fi
cat <<NEXT

Next:
  1. $TAG_STEP
     curl -fsSL $URL | sha256sum   must print $SHA   (once the commit is on GitHub)
  2. On a branch of this storefront checkout (its .cache/oct-bundles has this bundle), add the rows at the top of
     spec.versions in catalog/tools/$TOOL.yaml, then:
       python3 scripts/gen-catalog.py
       yarn security-check --strict --local-bundles
       yarn security-check --local-bundles --mark-reviewed $TOOL   (only on declaration drift, after checking
                                                                    spec.security; then run the line above again)
       scripts/validate-catalog.sh
       yarn verify
  3. $PR_STEP the storefront pull request with the tool file and the regenerated community.yaml.
     CI checks the tag names that commit and the file's sha256.
NEXT
