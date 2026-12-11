#!/usr/bin/env bash
# What does it cost to reach "deep Chromium internals" from a free CI runner?
# Fetches a Chromium stable tree, generates the SPEC's dev build, counts build steps for content_shell,
# headless_shell and chrome, applies the //gadget overlay and its one patch, compiles for a fixed time box
# and extrapolates the full build from .ninja_log. A full build is NOT expected to finish: the job measures.
# Each stage has a timeout, appends to $OUT_DIR/progress.jsonl and rewrites $OUT_DIR/results.json.
#
# Knobs (environment variables):
#   CHROMIUM_VERSION   default 159.0.8154.58 (stable on 2026-12-11; patches/ is written against it)
#   CHROMIUM_SOURCE    tarball-lite (default) | tarball | gclient   (gclient falls back to tarball-lite if it fails)
#   TARGET             what the time-boxed sample builds, default content_shell
#   COUNT_TARGETS      targets whose steps are counted, default "content_shell headless_shell chrome"
#   BUILD_TOOL         ninja (default, what a tarball tree uses) | siso (fetched from CIPD, run with -offline)
#   BUILD_MINUTES      auto (default: everything left before the deadline) or a number of minutes
#   DEADLINE_MINUTES   the script stops itself this long after it started, default 315 (5 h 15 min)
#   JOBS               auto (default: cores + 2, ninja's own default) or a number
#   COMPILER_CACHE     none (default) | ccache | sccache   wraps C/C++ compiles and adds the rebuild hit-rate test
#   CACHE_REBUILD_OBJECTS  objects deleted and rebuilt for the hit rate, default 1500
#   MAX_WORK_GB        stop the sample when the work dir passes this size; default 25 off CI, unlimited on CI
#   WORK_DIR           default ./.work (source tree, downloads, caches, logs)   OUT_DIR default ./out
#   KEEP_DL=1          keep the source tarball after unpacking     CLEAN_WORK=1  delete src, dl and caches at the end
#   GN_EXTRA_ARGS      extra args.gn lines separated by ';'        ONLY  comma list of stages, for development:
#                      free_disk,source,toolchain,gen,counts,overlay,build,cache
# Exit 0 when the source stage produced numbers, whatever the later stages did.
set -uo pipefail
cd "$(dirname "$0")"; root=$(cd ../.. && pwd)
export OUT_DIR=${OUT_DIR:-$PWD/out} PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
mkdir -p "$OUT_DIR"
command -v python3 > /dev/null || { echo "python3 is required"; exit 2; }
deadline=${DEADLINE_MINUTES:-315}
# The driver enforces the deadline itself; timeout is the backstop (TERM lets it write results, KILL after 2 min).
timeout --signal=TERM --kill-after=120 "$(( ${deadline%.*} + 12 ))m" python3 lib/probe.py
status=$?
if [ -f "$OUT_DIR/results.json" ] && command -v node > /dev/null; then
  node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null || status=1
fi
# Small logs travel with the results; the tree, downloads and caches stay behind.
mkdir -p "$OUT_DIR/logs"
for f in "${WORK_DIR:-$PWD/.work}"/logs/*; do
  [ -f "$f" ] && [ "$(stat -c %s "$f")" -lt 20000000 ] && cp "$f" "$OUT_DIR/logs/" 2> /dev/null
done
exit "$status"
