#!/usr/bin/env bash
# Downloads every artifact of the battery workflows for a branch and writes one report.
#   ci/battery/scrape.sh [branch] [dir]     defaults: current branch, ./battery-data
# Needs gh with access to the repository. Re-running only fetches artifacts that are not on disk yet.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
repo=${GH_REPO:-cwervo/pearl}; branch=${1:-$(git -C "$root" branch --show-current)}; dir=${2:-$root/battery-data}
mkdir -p "$dir"
for page in 1 2 3; do
  gh api "repos/$repo/actions/runs?branch=$branch&per_page=100&page=$page" \
    --jq '.workflow_runs[] | select(.name | startswith("battery")) | [.id, .name, .status, (.conclusion // "-"), .run_started_at, .head_sha[0:7]] | @tsv'
done > "$dir/runs.tsv"
while IFS=$'\t' read -r run name status conclusion started sha; do
  mkdir -p "$dir/$run"
  printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$status" "$conclusion" "$started" "$sha" > "$dir/$run/run.tsv"
  gh api "repos/$repo/actions/runs/$run/jobs?per_page=100" --jq '.jobs[] | [.name, .status, (.conclusion // "-"), .started_at, (.completed_at // "-")] | @tsv' > "$dir/$run/jobs.tsv" || true
  for page in 1 2 3; do
    gh api "repos/$repo/actions/runs/$run/artifacts?per_page=100&page=$page" --jq '.artifacts[] | select(.expired | not) | [.id, .name] | @tsv'
  done | while IFS=$'\t' read -r id art; do
    [ -d "$dir/$run/$art" ] && continue
    zip="$dir/$run/$art.zip"
    if gh api "repos/$repo/actions/artifacts/$id/zip" > "$zip" 2>/dev/null; then
      mkdir -p "$dir/$run/$art.tmp" && unzip -q -o "$zip" -d "$dir/$run/$art.tmp" && mv "$dir/$run/$art.tmp" "$dir/$run/$art"
    else echo "could not download $art from run $run" >&2; fi
    : > "$zip"   # the zip is no longer needed; leave an empty marker rather than deleting by a computed path
  done
done < "$dir/runs.tsv"
find "$dir" -name '*.zip' -size 0 -delete
node "$root/ci/battery/aggregate.mjs" "$dir" > "$dir/REPORT.md"
echo "wrote $dir/REPORT.md and $dir/matrix.json ($(find "$dir" -name results.json | wc -l) result files from $(wc -l < "$dir/runs.tsv") runs)"
