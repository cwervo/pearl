#!/usr/bin/env bash
# cef-host: if Pearl's host is a Rust process, can CEF through the "cef" crate (tauri-apps/cef-rs 158.1.0, CEF 158.0.7)
# run windowless and give the conformance suite what it needs? Downloads the CEF binary distribution, builds host/
# (one Rust binary that is both browser process and helper), runs every probe group in run.mjs and writes
# $OUT_DIR/results.json and $OUT_DIR/summary.md. Exits 0 when the probes ran, 1 when the host could not be built.
# Knobs:
#   PLATFORM        headless (default: --ozone-platform=headless, no display server) | x11 (Xvfb on a free display)
#   GPU             default | swiftshader | disabled     GL switches added to every launch
#   SANDBOX         0 (default, --no-sandbox) | 1 (Chromium sandbox on; needs a non-root user; on Ubuntu 24.04 run.sh
#                   lifts the AppArmor restriction on unprivileged user namespaces with sudo sysctl)
#   CEF_FEATURES    extra features of the cef crate, comma separated: "" (default) | linux-x11 | accelerated_osr
#   CLEAN_BUILD     1 removes target/ first so that the cold build is timed (a CI runner is always cold)
#   ONLY            probe groups to run, comma separated: build,boot,instances,osr,net,rpc,devtools,ports,ext,serial,cost
#   RPC_N / RPC_WARMUP   measured / warm-up calls of the raw host<->document channel (3000 / 300)
#   BROWSER_COUNTS  browser counts for the memory probe (1,5,20)
#   EXTRA_SWITCHES  extra Chromium switches for every launch, space separated
#   CARGO_BUILD_JOBS  parallel build jobs (3)
#   WORK_DIR        downloads, CEF distribution and scratch (default ./.work); cargo builds into ./target
#   REPEAT_INDEX    set by the CI matrix, recorded only
set -euo pipefail
cd "$(dirname "$0")"; here=$PWD; root=$(cd ../.. && pwd)
export OUT_DIR=${OUT_DIR:-$here/out} WORK_DIR=${WORK_DIR:-$here/.work}
export PLATFORM=${PLATFORM:-headless} GPU=${GPU:-default} SANDBOX=${SANDBOX:-0} CEF_FEATURES=${CEF_FEATURES:-}
export CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-3}
mkdir -p "$OUT_DIR" "$WORK_DIR/dl" "$WORK_DIR/cef"
SUDO=; [ "$(id -u)" -eq 0 ] || SUDO=sudo
log() { echo "[cef-host] $*"; }
now() { date +%s.%N; }
since() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }
apt_install() {
  log "apt-get install $*"
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" >> "$OUT_DIR/apt.log" 2>&1 && return 0
  $SUDO apt-get update >> "$OUT_DIR/apt.log" 2>&1 || true
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" >> "$OUT_DIR/apt.log" 2>&1
}
missing=()
command -v cmake > /dev/null || missing+=(cmake)
command -v c++ > /dev/null || missing+=(g++)
command -v make > /dev/null || missing+=(make)
command -v curl > /dev/null || missing+=(curl)
command -v bzip2 > /dev/null || missing+=(bzip2)
[ ${#missing[@]} -eq 0 ] || apt_install "${missing[@]}"
command -v cargo > /dev/null || { log "cargo not found (Rust stable is required)"; exit 1; }

# ---- CEF binary distribution, laid out the way the cef-dll-sys build script expects under $CEF_PATH/<version>/<os_arch>
CEF_VERSION=158.0.7
CEF_ARCHIVE='cef_binary_158.0.7+g8900448+chromium-158.0.8127.108_linux64_minimal.tar.bz2'
CEF_SHA1=8254a68ce46a6eff19c76ad964dcab5f5d50b02d
export CEF_PATH=$WORK_DIR/cef CEF_DIST_DIR=$WORK_DIR/cef/$CEF_VERSION/cef_linux_x86_64
dl_s=; ex_s=; archive_bytes=
if [ "$(uname -m)" = x86_64 ] && [ ! -f "$CEF_DIST_DIR/archive.json" ]; then
  tarball=$WORK_DIR/dl/$CEF_ARCHIVE
  if [ ! -f "$tarball" ]; then
    log "downloading $CEF_ARCHIVE"; t=$(now)
    curl -fsSL --retry 3 -o "$tarball.part" "https://cef-builds.spotifycdn.com/${CEF_ARCHIVE//+/%2B}" && mv "$tarball.part" "$tarball"
    dl_s=$(since "$t")
  fi
  echo "$CEF_SHA1  $tarball" | sha1sum -c - > /dev/null || { log "sha1 mismatch for $tarball"; rm -f "$tarball"; exit 1; }
  log "extracting"; t=$(now); stage=$WORK_DIR/cef/$CEF_VERSION; rm -rf "$stage"; mkdir -p "$stage"
  tar -xjf "$tarball" -C "$stage"; x=$stage/${CEF_ARCHIVE%.tar.bz2}
  mv "$x/Release" "$CEF_DIST_DIR"; mv "$x"/Resources/* "$CEF_DIST_DIR/"
  for f in CMakeLists.txt cmake include libcef_dll CREDITS.html; do mv "$x/$f" "$CEF_DIST_DIR/"; done
  rm -rf "$x"; printf '{"type":"minimal","name":"%s","sha1":"%s"}\n' "$CEF_ARCHIVE" "$CEF_SHA1" > "$CEF_DIST_DIR/archive.json"
  ex_s=$(since "$t")
fi
[ -f "$WORK_DIR/dl/$CEF_ARCHIVE" ] && archive_bytes=$(stat -c %s "$WORK_DIR/dl/$CEF_ARCHIVE")

# ---- build (cold when target/ is empty), then an incremental rebuild after touching the host source
[ "${CLEAN_BUILD:-0}" = 1 ] && rm -rf "$here/target"
cold=false; [ -d "$here/target/release/deps" ] || cold=true
registry_warm=false; ls "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/cef-158.* > /dev/null 2>&1 && registry_warm=true
features=(); [ -n "$CEF_FEATURES" ] && features=(--features "$CEF_FEATURES")
build() { ( cd host && cargo build --release --target-dir ../target "${features[@]}" ) >> "$OUT_DIR/build.log" 2>&1; }
: > "$OUT_DIR/build.log"
log "cargo build --release (cold=$cold, jobs=$CARGO_BUILD_JOBS, features=${CEF_FEATURES:-none})"; t=$(now)
if ! build; then
  log "build failed:"; tail -n 30 "$OUT_DIR/build.log"
  BUILD_FAILED=1 node run.mjs || true
  node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null || true
  exit 1
fi
build_s=$(since "$t")
touch host/src/main.rs; t=$(now); build; incr_s=$(since "$t")
export HOST_BIN=$here/target/release/pearl-cef-host RUSTC_VERSION=$(rustc --version | cut -d' ' -f2)
printf '{"cold":%s,"registryWarm":%s,"buildSeconds":%s,"incrementalBuildSeconds":%s,"jobs":%s%s%s%s}\n' "$cold" "$registry_warm" "$build_s" "$incr_s" "$CARGO_BUILD_JOBS" \
  "${dl_s:+,\"cefDownloadSeconds\":$dl_s}" "${ex_s:+,\"cefExtractSeconds\":$ex_s}" "${archive_bytes:+,\"archiveBytes\":$archive_bytes}" > "$WORK_DIR/build-timings.json"
log "built in ${build_s}s (cold=$cold), incremental ${incr_s}s"

# ---- shared libraries libcef.so needs (a stock GitHub runner has them; a bare container may not)
if ldd "$here/target/release/libcef.so" | grep -q 'not found'; then
  apt_install libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libdbus-1-3 libglib2.0-0t64 libx11-6 libxcb1 libxext6
fi
if [ "$SANDBOX" = 1 ] && [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then $SUDO sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 > /dev/null || true; fi

# ---- Xvfb on a free display, for the x11 boot probe and PLATFORM=x11; stopped by PID on exit
xvfb_pid=
cleanup() { [ -n "$xvfb_pid" ] && kill "$xvfb_pid" 2> /dev/null || true; }
trap cleanup EXIT
command -v Xvfb > /dev/null || { [ "$PLATFORM" = x11 ] && apt_install xvfb; } || true
if command -v Xvfb > /dev/null; then
  for n in $(seq 90 140); do
    [ -e "/tmp/.X11-unix/X$n" ] || [ -e "/tmp/.X$n-lock" ] && continue
    Xvfb ":$n" -screen 0 1280x800x24 -nolisten tcp > "$OUT_DIR/xvfb.log" 2>&1 & xvfb_pid=$!
    for _ in $(seq 20); do [ -e "/tmp/.X11-unix/X$n" ] && break; sleep 0.1; done
    if kill -0 "$xvfb_pid" 2> /dev/null && [ -e "/tmp/.X11-unix/X$n" ]; then export PEARL_X_DISPLAY=":$n"; break; fi
    xvfb_pid=
  done
fi
[ "$PLATFORM" = x11 ] && [ -z "${PEARL_X_DISPLAY:-}" ] && { log "PLATFORM=x11 but Xvfb could not be started"; exit 1; }
log "probes: PLATFORM=$PLATFORM GPU=$GPU SANDBOX=$SANDBOX Xvfb=${PEARL_X_DISPLAY:-none}"

: > "$OUT_DIR/host.stderr.log"
node run.mjs
node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null
log "wrote $OUT_DIR/results.json and summary.md"
