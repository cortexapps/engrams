#!/usr/bin/env bash
# Package only the charts. The release planner verifies the image builds.
set -euo pipefail
version=${1:?RC version required}
plan=${2:?image plan required}
out=${3:?output directory required}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-rc\.[0-9]+$ ]] || {
  echo "Expected an RC version, got $version" >&2
  exit 1
}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R deploy/helm/engram deploy/helm/engram-host-fleet "$work/"

awk -F '\t' 'NF != 3 || seen[$1]++ { exit 1 } END { if (NR != 6) exit 1 }' "$plan" || {
  echo "Expected six distinct image rows with name, SHA and digest" >&2
  exit 1
}

pin() {
  local chart=$1 path=$2 name=$3 ref
  ref=$(awk -F '\t' -v image="$name" '$1 == image { print $2 "@" $3 }' "$plan")
  if [[ ! $ref =~ ^[a-f0-9]{40}@sha256:[a-f0-9]{64}$ ]]; then
    echo "Missing or invalid build for $name" >&2
    exit 1
  fi
  echo "ghcr.io/cortexapps/engrams/$name:$ref" >> "$work/expected"
  REF="$ref" yq -i "$path.image.tag = strenv(REF)" "$work/$chart/values.yaml"
}

pin engram '' coordinator
pin engram .orchestrator orchestrator
pin engram .web web
pin engram-host-fleet '' host-agent
pin engram-host-fleet .operator host-operator
pin engram-host-fleet .nodeAssets node-assets

# Render the packages with optional workloads enabled. A renamed value or
# a template that ignores its tag must stop publication.
render() {
  local chart=$1
  shift
  helm package "$work/$chart" --destination "$out" --version "$version" --app-version "$version"
  helm template test-release "$out/$chart-$version.tgz" -f "$work/$chart/ci/render-values.yaml" "$@" >> "$work/rendered"
}
render engram --set web.enabled=true
render engram-host-fleet --set operator.enabled=true,operator.coordinatorUrl=http://example.test
helm template test-release "$out/engram-host-fleet-$version.tgz" \
  -f "$work/engram-host-fleet/ci/render-values.yaml" --set operator.enabled=false >> "$work/rendered"

yq -N -r '.. | select(tag == "!!map") | (.image, .nodeAssetsImage) |
  select(tag == "!!str") | select(test("^ghcr[.]io/cortexapps/engrams/"))' "$work/rendered" |
  sort -u > "$work/actual"
sort "$work/expected" | diff -u - "$work/actual"
