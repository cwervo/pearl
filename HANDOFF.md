# Handoff: choosing Pearl's prototype host

State as of 2026-12-11 17:00 UTC, on branch `ac/dazzling-ride-3w2zdm`. Read this first, then `spikes/README.md`.

## The task

The owner asked for three things:

1. Replace the plan's Electron prototype with gpui (Zed's Rust UI framework) if the evidence supports it.
2. Decide between Electron and gpui by running local spikes that measure:
   - headless rendering and testability;
   - how far each host extends toward later ideas: custom DNS resolvers, custom DOM manipulators, Gadget forks that change Pearl's internals, and deep Chromium rendering internals.
3. Set up a big battery of tests on GitHub Actions (the repo is public, so minutes are free) to gather data for decisions made together.

gpui has no web engine, so the gpui option means a Rust host with CEF (Chromium Embedded Framework, the `cef` crate) rendering offscreen beside gpui.

`IDEAS.md` extends the product direction after tldraw's MCP write-up: Gadgets as MCP servers, agent-live background instances, layout as a capability, and more. It proposes requirements but none of them have tests yet.

## What exists

| Piece | Where | State |
| --- | --- | --- |
| Spike contract and results validator | `spikes/README.md`, `spikes/validate-results.mjs` | Done |
| Battery workflow: every `spikes/*/ci-matrix.json` becomes CI jobs | `.github/workflows/battery.yml`, `ci/battery/plan.mjs`, `ci/battery/run-spike.sh` | Done, green on CI |
| Six-hour Chromium build job, in its own workflow | `.github/workflows/battery-chromium.yml` | Done, not yet triggered |
| Collect every artifact into one report | `ci/battery/scrape.sh`, which runs `aggregate.mjs` and writes `battery-data/REPORT.md` and `matrix.json` | Done |
| latency-variance spike | `spikes/latency-variance` | Done; ran on 11 runners, all inside the PERF budgets |
| conformance scorecard | `spikes/conformance` | Done; backend `none` passes 4 of 61 requirements, as expected |
| gpui-headless spike | `spikes/gpui-headless` | Ran, not verified |
| cef-host spike | `spikes/cef-host` | Partial: 141 probes in `results/local.json`, no REPORT.md, not verified |
| chromium-build-probe | `spikes/chromium-build-probe` | Has `run.sh` and `ci-matrix.json`, never run end to end and not reviewed |
| electron-host, electron-ext, cef-ext, gpui-cef-composite, gpui-web-hotreload | not started | Prompts are in `ci/battery/agent-prompts/host-spikes.workflow.js` |
| workerd-sidecar, fuse-mount | not started | Prompts are in `ci/battery/agent-prompts/sidecar-spikes.workflow.js` |

All CI pushes since the first battery run used `[skip ci]`, so neither cef-host, gpui-headless nor the Chromium probe has run on CI yet.

## Findings so far, all unverified

**gpui 0.3.0** (`spikes/gpui-headless/REPORT.md`)
- Very testable:
  - It renders correctly under Xvfb with software Vulkan, and real XTEST clicks reach it.
  - It paints real pixels with no display server inside `cargo test` (test-support feature).
  - A rebuild after a one-line change takes 3 to 4 s.
- Weak for compositing a web engine:
  - There is no zero-copy or external-texture path on Linux; each 1280x800 frame is a CPU copy and upload costing 2.65 ms.
  - Software rendering presents at about 21 fps.
  - The trusted-surface guarantee holds only inside one window, and only in the window's prompt slot.

**CEF through the `cef` crate 158** (`spikes/cef-host/results/local.json`)
- Works headless:
  - It initialises in 71 ms, and offscreen frames arrive at 60 fps.
  - `gadget://<id>` origins and per-instance request contexts work.
  - The suite's isolation snippets pass, and so does a click sent to the page.
  - The cold cargo build took 51 s, and the distribution is 394 MB.
- Gaps:
  - The resource request handler does not stop WebSocket, WebRTC/STUN or WebTransport (NET-2, NET-5 fail with that strategy alone).
  - Shared-texture offscreen rendering delivered no frames without a GPU.

**Electron:** no data yet. That is the biggest gap for the decision.

## Plan for the next session

1. **electron-host.** Without it there is no comparison.
2. **Verify cef-host and gpui-headless** with the verifier prompt in `host-spikes.workflow.js`. Write cef-host's REPORT.md.
3. **electron-ext and cef-ext:** the extensibility questions.
4. **gpui-cef-composite:** the integration risk of the gpui option.
5. **Pick the host** from the verified results. Write the choice and its evidence into SPEC.md and README.md, replacing "Electron" where the evidence says so.
6. **Push without `[skip ci]`** to start the battery. Trigger `battery-chromium` once the build probe has had its review: it costs three six-hour runner jobs. Collect the data with `ci/battery/scrape.sh` and summarise it for the owner.
7. **Then** gpui-web-hotreload, workerd-sidecar and fuse-mount.

## Running here

- **Dependencies:** `npm install` at the repo root (capnweb, workerd, ws). Rust stable, Node 22, and Xvfb for the display probes.
- **One variant locally:** `OUT_DIR=/tmp/x ci/battery/run-spike.sh <spike> '{"KNOB":"value"}'`
- **Matrix check:** `node ci/battery/plan.mjs --only <spike>`
- **Rebuilds:** build products and downloads under `spikes/*/.work` and `target/` are git-ignored and were not carried over. The first cef-host run downloads CEF (about 340 MB), and gpui-headless rebuilds about 440 crates (about 4 minutes cold).
- **Usage limits:** the first session hit its 5-hour usage limit twice with two spike agents running in parallel. Run one at a time.
