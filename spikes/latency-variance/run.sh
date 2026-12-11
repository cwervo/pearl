#!/usr/bin/env bash
# How stable are the transport latencies behind PERF-1..3 on a given machine?
# Runs bench/bench.mjs RUNS times and reports the spread of each path and the share of runs inside budgets.json.
# Knobs: RUNS (default 8), BENCH_N (calls per path per run, default 3000).
set -euo pipefail
cd "$(dirname "$0")"; root=$(cd ../.. && pwd)
export OUT_DIR=${OUT_DIR:-$PWD/out} RUNS=${RUNS:-8} BENCH_N=${BENCH_N:-3000}
mkdir -p "$OUT_DIR"
[ -x "$root/node_modules/.bin/workerd" ] || ( cd "$root" && npm install --no-audit --no-fund )
node run.mjs
node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null
