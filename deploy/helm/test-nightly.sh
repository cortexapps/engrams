#!/usr/bin/env bash
# Exercise the release planner and both packaged charts without registry access.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
version=1.2.3-rc.4
sha=$(git rev-parse HEAD)
python3 - "$work" "$sha" <<'PY'
import hashlib
import json
import sys
from pathlib import Path

root, sha = Path(sys.argv[1]), sys.argv[2]
names = "coordinator host-agent host-operator web orchestrator node-assets".split()
builds = {name: {sha: "sha256:" + hashlib.sha256(name.encode()).hexdigest()} for name in names}
(root / "tags").write_text(json.dumps(builds))
(root / "stable").write_text(json.dumps({name: [sha] for name in names + ["cli-tools"]}))
PY
planner=(python3 .github/scripts/release-plan.py --repo example/test --sha "$sha")
"${planner[@]}" --tags-json "$work/stable" --out "$work/stable.tsv"
awk -F '\t' 'NF != 2 { exit 1 } $1 == "cli-tools" { cli++ } END { if (NR != 7 || cli != 1) exit 1 }' "$work/stable.tsv"
echo '{}' > "$work/empty"
rc=0
"${planner[@]}" --images-only --tags-json "$work/empty" --out "$work/absent" || rc=$?
[[ $rc == 75 && ! -e $work/absent ]]
plan=$work/images.tsv
"${planner[@]}" --images-only --tags-json "$work/tags" --out "$plan"
package=(bash deploy/helm/package-nightly.sh)
"${package[@]}" "$version" "$plan" "$work"
for chart in engram engram-host-fleet; do
  helm show chart "$work/$chart-$version.tgz" |
    VERSION="$version" yq -e '.version == strenv(VERSION) and .appVersion == strenv(VERSION)'
done

reject() {
  if "${package[@]}" "$1" "$2" "$work" > "$work/log" 2>&1; then
    echo "Unexpected package success for $1 $2" >&2
    exit 1
  fi
}
reject 1.2.3 "$plan"
tail -n +2 "$plan" > "$work/missing"
reject "$version" "$work/missing"
{ head -1 "$plan"; head -5 "$plan"; } > "$work/duplicate"
reject "$version" "$work/duplicate"
sed 's/sha256:/invalid:/' "$plan" > "$work/invalid"
reject "$version" "$work/invalid"

# The deployment still matches. A stale migration job must fail the release.
mkdir "$work/deploy"
cp -R deploy/helm "$work/deploy/"
(
  cd "$work"
  job=deploy/helm/engram/templates/orchestrator-migrate-job.yaml
  sed 's/{{ .Values.orchestrator.image.tag | default .Chart.AppVersion }}/stale/' "$job" > changed
  mv changed "$job"
  reject "$version" "$plan"
  grep -q 'orchestrator:stale' "$work/log"
)
