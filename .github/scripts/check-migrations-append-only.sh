#!/usr/bin/env bash
# Fails when BASE..HEAD deletes, renames or modifies a file under
# deploy/migrations/. A deployed database records each applied migration's
# version and checksum, so only a new file is a safe change.
#
# Usage: check-migrations-append-only.sh BASE [HEAD]
set -euo pipefail

base="$1"
head="${2:-HEAD}"

# --no-renames shows a rename as a delete plus an add, so D covers it.
changed="$(git diff --no-renames --name-status --diff-filter=DMT "$base" "$head" -- deploy/migrations/)"
if [ -n "$changed" ]; then
  echo "::error::An existing migration was deleted, renamed or modified. Add a new migration instead." >&2
  echo "$changed" >&2
  exit 1
fi
echo "deploy/migrations/: only new files in $base..$head"
