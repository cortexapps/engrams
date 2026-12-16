#!/usr/bin/env bash
# Package only the charts. The release planner verifies the image builds.
set -euo pipefail
version=${1:?RC version required}
plan=${2:?image plan required}
out=${3:?output directory required}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-rc\.[0-9]+$ ]] || exit 1
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R deploy/helm/engram deploy/helm/engram-host-fleet "$work/"

pin() {
  local chart=$1 path=$2 name=$3 sha
  sha=$(awk -v image="$name" '$1 == image { print $2 }' "$plan")
  if [[ ! $sha =~ ^[a-f0-9]{40}$ ]]; then
    echo "Expected one full build SHA for $name" >&2
    exit 1
  fi
  yq -i "$path.image.tag = \"$sha\"" "$work/$chart/values.yaml"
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
render engram --set web.enabled=true,orchestrator.enabled=true
render engram-host-fleet --set operator.enabled=true,operator.coordinatorUrl=http://example.test
while IFS=$'\t' read -r name sha; do
  if ! grep -Fq "ghcr.io/cortexapps/engrams/$name:$sha\"" "$work/rendered"; then
    echo "No rendered image for $name at $sha" >&2
    exit 1
  fi
done < "$plan"
