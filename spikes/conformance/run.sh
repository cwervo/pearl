#!/usr/bin/env bash
# Runs the conformance and budget suites against one backend and records the outcome per requirement.
# The latency budget tests run the stand-in benchmark, which takes about a minute (BENCH_N, default 1500).
# Knobs: PEARL_BACKEND (default none: there is no Pearl yet, so every conformance test fails with PearlNotImplemented;
# that run is the baseline scorecard every future backend is compared with).
set -euo pipefail
cd "$(dirname "$0")"; root=$(cd ../.. && pwd)
export OUT_DIR=${OUT_DIR:-$PWD/out} PEARL_BACKEND=${PEARL_BACKEND:-none}
mkdir -p "$OUT_DIR"; rm -f "$OUT_DIR/tests.jsonl"
[ -d "$root/node_modules/capnweb" ] || ( cd "$root" && npm install --no-audit --no-fund )
start=$(date +%s)
( cd "$root" && node --test --test-reporter="$PWD/spikes/conformance/req-reporter.mjs" --test-reporter-destination="$OUT_DIR/tests.jsonl" \
    "test/spec/*.test.mjs" "test/budgets/*.test.mjs" ) > "$OUT_DIR/node-test.log" 2>&1 || true
SUITE_SECONDS=$(( $(date +%s) - start )) node run.mjs
node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null
