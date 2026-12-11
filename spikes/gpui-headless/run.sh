#!/usr/bin/env bash
# Can gpui 0.3.0 (crates.io) be Pearl's kernel host UI on Linux, fully testable with no GPU and no display server?
# Builds app/ (a stand-in kernel UI: Gadget view rectangles, a trusted surface, external BGRA frames), runs its
# no-display probes under `cargo test`, then drives the real binary under Xvfb with software Vulkan (lavapipe),
# XTEST clicks (xdotool) and screenshots read from Xvfb's framebuffer file. Everything lands in $OUT_DIR.
#
# Knobs (all optional):
#   RUST_TOOLCHAIN   rustup toolchain to build with (default 1.100.1; installed under .work/rustup if absent)
#   APP_FEATURES     display backends compiled in: "x11,wayland" (default) | "x11" | "wayland"
#   PROFILE          binary the Xvfb probes drive: release (default) | debug
#   BUILDS           builds to time: "debug,incremental,release" (default); "debug,incremental" skips the release
#                    build (then PROFILE falls back to debug)
#   COLD             1 = build into a fresh target dir so the timings are cold. Default: 1 on CI, 0 locally
#   DEV_DEBUG        debuginfo of the dev profile (CARGO_PROFILE_DEV_DEBUG): unset = cargo's default (full) |
#                    line-tables-only | none. Changes link time and binary size of the incremental build
#   FRAMES           frames shown by frame/external-upload (default 300)
#   WAYLAND          1 = also open the window on Wayland under two headless compositors, weston and sway, with a grim
#                    screenshot (default 1; each is skipped if it is missing and cannot be installed)
#   SKIP_APT         1 = do not apt-get install anything
#   CARGO_BUILD_JOBS parallel rustc jobs (default: all cores on CI, 3 locally because the box is shared)
#   REPEAT_INDEX     set by the CI matrix; recorded only
set -euo pipefail
cd "$(dirname "$0")"; here=$PWD; root=$(cd ../.. && pwd)
export OUT_DIR=${OUT_DIR:-$here/out} WORK=$here/.work
export RUST_TOOLCHAIN=${RUST_TOOLCHAIN:-1.100.1} APP_FEATURES=${APP_FEATURES:-x11,wayland} PROFILE=${PROFILE:-release}
export BUILDS=${BUILDS:-debug,incremental,release} FRAMES=${FRAMES:-300} WAYLAND=${WAYLAND:-1}
[ "${CI:-}" = true ] && export COLD=${COLD:-1} CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-$(nproc)}
export COLD=${COLD:-0} CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-3}
mkdir -p "$OUT_DIR" "$WORK"

# System packages. Build: the three link-time libraries of the binary (ldd) plus a C toolchain.
# Run: a Vulkan loader with Mesa's software driver (lavapipe), Xvfb, xdotool; the rest only for the Wayland probes.
APT_BUILD="build-essential pkg-config libxcb1-dev libxkbcommon-dev libxkbcommon-x11-dev"
APT_RUN="libvulkan1 mesa-vulkan-drivers xvfb xdotool"
APT_OPTIONAL=""; [ "$WAYLAND" = 1 ] && APT_OPTIONAL="weston sway grim wlrctl"
export APT_BUILD APT_RUN="$APT_RUN${APT_OPTIONAL:+ $APT_OPTIONAL}"
installed() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed"; }
missing=""; for p in $APT_BUILD $APT_RUN; do installed "$p" || missing="$missing $p"; done
if [ -n "$missing" ] && [ "${SKIP_APT:-0}" != 1 ]; then
  sudo=""; [ "$(id -u)" = 0 ] || sudo="sudo"
  echo "apt-get install:$missing"
  $sudo apt-get update -qq > "$OUT_DIR/apt.log" 2>&1 || true
  # Required packages in one transaction; the optional Wayland tools one by one, so that a package an image
  # does not carry cannot keep the required ones from installing.
  required=""; for p in $missing; do case " $APT_OPTIONAL " in *" $p "*) ;; *) required="$required $p" ;; esac; done
  [ -z "$required" ] || DEBIAN_FRONTEND=noninteractive $sudo apt-get install -y --no-install-recommends $required >> "$OUT_DIR/apt.log" 2>&1 \
    || echo "apt-get failed for:$required (see $OUT_DIR/apt.log); continuing with what is installed"
  for p in $APT_OPTIONAL; do installed "$p" || DEBIAN_FRONTEND=noninteractive $sudo apt-get install -y --no-install-recommends "$p" >> "$OUT_DIR/apt.log" 2>&1 \
    || echo "optional package $p did not install; its probe will be skipped"; done
fi
export APT_INSTALLED_NOW="$missing"

# Toolchain. A toolchain rustup already has is used as is; otherwise it is installed under .work/rustup.
command -v rustup > /dev/null || { echo "rustup is required" >&2; exit 2; }
if ! rustup run "$RUST_TOOLCHAIN" rustc --version > /dev/null 2>&1; then
  export RUSTUP_HOME=$WORK/rustup
  rustup run "$RUST_TOOLCHAIN" rustc --version > /dev/null 2>&1 \
    || rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --no-self-update > "$OUT_DIR/rustup.log" 2>&1
fi
export RUSTUP_TOOLCHAIN=$RUST_TOOLCHAIN
rustc --version

node run.mjs
node "$root/spikes/validate-results.mjs" "$OUT_DIR/results.json" --md "$OUT_DIR/summary.md" > /dev/null
