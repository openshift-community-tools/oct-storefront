#!/bin/bash
# OCT Uninstall — Remove OpenShift Community Tools from the cluster
#
# Usage:
#   oc login ...
#   ./deploy/uninstall.sh          # dry run: lists what would be deleted, changes nothing
#   ./deploy/uninstall.sh --yes    # delete it
#
# Or without a checkout:
#   bash <(curl -s https://raw.githubusercontent.com/openshift-community-tools/oct-storefront/main/deploy/uninstall.sh) [--yes]
#
# An object is OCT's when it has a label OCT sets (communitytools.io/extension, or
# app.kubernetes.io/part-of=oct-<tool>). Also, by name: a Namespace OCT creates (the exact
# names in OCT_NAMESPACES below; a namespace can hold your data, so a name that merely
# starts with "oct-" is not enough), and ConsolePlugins, ClusterRoles and
# ClusterRoleBindings whose name starts with "oct-" or is a legacy name
# (openshift-baremetal-dashboard, community-network-bond). Nothing else is touched.
# This removes:
#   - OCT ConsolePlugins and their entries in the console's spec.plugins
#   - OCT admission policies (deploy/policy/vap) and their bindings
#   - OCT Roles and RoleBindings in other namespaces (for example openshift-storage)
#   - OCT namespaces, with everything in them
#   - OCT ClusterRoles and ClusterRoleBindings
#   - OCT CustomResourceDefinitions that have no objects left (delete those objects first,
#     following the tool's own uninstall steps)
#
# Requires: oc, python3.

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

YES=false
for arg in "$@"; do
  case "$arg" in
    --yes | -y) YES=true ;;
    -h | --help) sed -n '2,27p' "$0" 2>/dev/null || true; exit 0 ;;
    *) echo "unknown argument: $arg (use --yes to delete)" >&2; exit 2 ;;
  esac
done

echo -e "${YELLOW}=== OCT Uninstall ===${NC}"
echo ""

if ! oc whoami &>/dev/null; then
  echo -e "${RED}Error: Not logged in to OpenShift. Run 'oc login' first.${NC}"
  exit 1
fi
echo -e "Cluster: $(oc whoami --show-server)"
echo -e "User: $(oc whoami)"
$YES || echo -e "${YELLOW}Dry run: nothing is deleted. Run again with --yes to delete.${NC}"
echo ""

# Namespaces OCT creates: deploy/install.yaml and the bundles in catalog/deploy/ (a test
# keeps this list in sync), plus legacy ones.
OCT_NAMESPACES="oct-storefront oct-banner oct-baremetal oct-hello-world oct-must-gather oct-network-bond oct-network-bridge oct-network-dhcp oct-network-vlan oct-odf-macvlans oct-shift-on-shift-virt oct-storage-bench oct-windows-builder openshift-baremetal-dashboard community-network-bond"

# oct_objects <by-prefix|by-exact-name|labels-only> <oc get args...>: the OCT objects
# among them, one per line, as "<name>" or "<namespace>/<name>". Besides the labels,
# by-prefix matches names starting with oct- and the legacy names (only for objects that
# can't hold user data: ConsolePlugins, ClusterRoles, ClusterRoleBindings), and
# by-exact-name the names in OCT_NAMESPACES.
oct_objects() {
  local rule="$1"
  shift
  oc get "$@" -o json | python3 -c '
import json, sys
rule, known = sys.argv[1], set(sys.argv[2].split())
legacy = {"openshift-baremetal-dashboard", "community-network-bond"}
for o in json.load(sys.stdin).get("items", []):
    m = o["metadata"]
    labels = m.get("labels") or {}
    if ("communitytools.io/extension" in labels
            or labels.get("app.kubernetes.io/part-of", "").startswith("oct-")
            or (rule == "by-prefix" and (m["name"].startswith("oct-") or m["name"] in legacy))
            or (rule == "by-exact-name" and m["name"] in known)):
        print(m["namespace"] + "/" + m["name"] if m.get("namespace") else m["name"])
' "$rule" "$OCT_NAMESPACES"
}

PLUGINS=$(oct_objects by-prefix consoleplugins.console.openshift.io)
NAMESPACES=$(oct_objects by-exact-name namespaces)
VAP_BINDINGS=$(oct_objects labels-only validatingadmissionpolicybindings.admissionregistration.k8s.io 2>/dev/null || true)
VAPS=$(oct_objects labels-only validatingadmissionpolicies.admissionregistration.k8s.io 2>/dev/null || true)
CRBS=$(oct_objects by-prefix clusterrolebindings.rbac.authorization.k8s.io)
CRS=$(oct_objects by-prefix clusterroles.rbac.authorization.k8s.io)
CRDS=$(oct_objects labels-only customresourcedefinitions.apiextensions.k8s.io)
# Roles and RoleBindings by label only, and only outside the namespaces deleted anyway.
outside_oct_namespaces() { NS="$NAMESPACES" awk -F/ 'BEGIN { n = split(ENVIRON["NS"], a, "\n"); for (i = 1; i <= n; i++) skip[a[i]] = 1 } !skip[$1]'; }
ROLEBINDINGS=$(oct_objects labels-only rolebindings.rbac.authorization.k8s.io -A | outside_oct_namespaces)
ROLES=$(oct_objects labels-only roles.rbac.authorization.k8s.io -A | outside_oct_namespaces)

# spec.plugins entries to drop: OCT plugins, plus oct-/legacy entries whose ConsolePlugin is already gone.
CURRENT_PLUGINS=$(oc get console.operator.openshift.io cluster -o json | python3 -c 'import json, sys; print(json.dumps(json.load(sys.stdin).get("spec", {}).get("plugins") or []))')
NEW_PLUGINS=$(python3 -c '
import json, sys
current, oct = json.loads(sys.argv[1]), set(sys.argv[2].split())
legacy = {"openshift-baremetal-dashboard", "community-network-bond"}
print(json.dumps([p for p in current if p not in oct and not p.startswith("oct-") and p not in legacy]))
' "$CURRENT_PLUGINS" "$PLUGINS")

# CRDs that still have objects are kept: deleting them would delete those objects
# without their tool's cleanup.
DELETE_CRDS=""
KEEP_CRDS=""
for crd in $CRDS; do
  if [ -n "$(oc get "$crd" -A -o name 2>/dev/null | head -1)" ]; then
    KEEP_CRDS+="$crd"$'\n'
  else
    DELETE_CRDS+="$crd"$'\n'
  fi
done

show() {
  echo -e "${YELLOW}$1${NC}"
  if [ -n "$2" ]; then printf '%s\n' "$2" | sed '/^$/d; s/^/    /'; else echo "    (none)"; fi
}
# kinded <kind> <names>: each name prefixed with its kind.
kinded() { printf '%s\n' "$2" | sed "/^\$/d; s/^/$1 /"; }
show "ConsolePlugins:" "$(kinded consoleplugin "$PLUGINS")"
if [ "$CURRENT_PLUGINS" != "$NEW_PLUGINS" ]; then
  show "Console spec.plugins:" "$CURRENT_PLUGINS -> $NEW_PLUGINS"
else
  show "Console spec.plugins:" ""
fi
show "Admission policies and bindings:" "$(kinded validatingadmissionpolicybinding "$VAP_BINDINGS"; kinded validatingadmissionpolicy "$VAPS")"
show "Roles and RoleBindings in other namespaces:" "$(kinded rolebinding "$ROLEBINDINGS"; kinded role "$ROLES")"
show "Namespaces (with everything in them):" "$(kinded namespace "$NAMESPACES")"
show "ClusterRoleBindings and ClusterRoles:" "$(kinded clusterrolebinding "$CRBS"; kinded clusterrole "$CRS")"
show "CustomResourceDefinitions:" "$(kinded customresourcedefinition "$DELETE_CRDS")"
[ -n "$KEEP_CRDS" ] && show "CustomResourceDefinitions kept (objects remain; delete them with the tool's uninstall steps, then rerun):" "$(kinded customresourcedefinition "$KEEP_CRDS")"
echo ""

if ! $YES; then
  echo "Dry run complete. To delete the objects above, run this script again with --yes."
  exit 0
fi

delete() {
  local kind="$1" item args
  for item in $2; do
    args=("$kind" "${item#*/}")
    [[ "$item" == */* ]] && args+=(-n "${item%%/*}")
    if oc delete "${args[@]}" --ignore-not-found --wait=false >/dev/null; then
      echo -e "  ${GREEN}Deleted $kind $item${NC}"
    else
      echo -e "  ${YELLOW}Warning: Could not delete $kind $item${NC}"
    fi
  done
}

if [ "$CURRENT_PLUGINS" != "$NEW_PLUGINS" ]; then
  oc patch console.operator.openshift.io cluster --type=merge -p "{\"spec\":{\"plugins\":$NEW_PLUGINS}}" >/dev/null &&
    echo -e "  ${GREEN}Patched spec.plugins${NC}" ||
    echo -e "  ${YELLOW}Warning: Could not patch spec.plugins${NC}"
fi
delete consoleplugin "$PLUGINS"
delete validatingadmissionpolicybinding "$VAP_BINDINGS"
delete validatingadmissionpolicy "$VAPS"
delete rolebinding "$ROLEBINDINGS"
delete role "$ROLES"
delete namespace "$NAMESPACES"
delete clusterrolebinding "$CRBS"
delete clusterrole "$CRS"
delete customresourcedefinition "$DELETE_CRDS"

echo ""
echo -e "${GREEN}=== OCT Uninstall Complete ===${NC} (namespaces may take a moment to finish terminating)"
echo "You can reinstall OCT with:"
echo "  oc apply -f https://raw.githubusercontent.com/openshift-community-tools/oct-storefront/main/deploy/install.yaml"
