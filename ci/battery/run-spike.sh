#!/usr/bin/env bash
# Runs one spike variant the way the battery workflow does, locally or on CI.
#   ci/battery/run-spike.sh <spike> [env-json]     e.g. ci/battery/run-spike.sh latency-variance '{"RUNS":"2"}'
# Output lands in $OUT_DIR (default ./battery-out/<spike>). Exit status is run.sh's, or 1 if results.json is missing or malformed.
set -uo pipefail
spike=${1:?spike name}; env_json=${2:-{\}}
root=$(cd "$(dirname "$0")/../.." && pwd)
export OUT_DIR=${OUT_DIR:-$root/battery-out/$spike}
mkdir -p "$OUT_DIR"
# Export each knob. Values are passed through a file so that nothing in them is evaluated by the shell.
node -e '
  const env = JSON.parse(process.argv[1]);
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error("bad env name " + k);
    process.stdout.write(k + "\0" + String(v) + "\0");
  }' "$env_json" > "$OUT_DIR/.env0" || exit 1
while IFS= read -r -d '' k && IFS= read -r -d '' v; do export "$k=$v"; done < "$OUT_DIR/.env0"
rm -f "$OUT_DIR/.env0"
{ echo "spike=$spike"; echo "env=$env_json"; echo "started=$(date -u +%FT%TZ)"; uname -a; nproc; grep -m1 'model name' /proc/cpuinfo; free -m | sed -n 2p; df -BG --output=avail / | tail -1; } > "$OUT_DIR/job-info.txt" 2>&1
start=$(date +%s)
( cd "$root/spikes/$spike" && bash ./run.sh ) 2>&1 | tee "$OUT_DIR/run.log"
status=${PIPESTATUS[0]}
echo "exit=$status seconds=$(( $(date +%s) - start ))" >> "$OUT_DIR/job-info.txt"
if [ -f "$OUT_DIR/results.json" ] && node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null 2> "$OUT_DIR/validate.err"; then
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && head -c 60000 "$OUT_DIR/summary.md" >> "$GITHUB_STEP_SUMMARY"
else
  echo "results.json missing or malformed:"; cat "$OUT_DIR/validate.err" 2>/dev/null
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && { echo "### $spike: no valid results.json (run.sh exit $status)"; echo '```'; tail -n 40 "$OUT_DIR/run.log"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
  [ "$status" -eq 0 ] && status=1
fi
exit "$status"
