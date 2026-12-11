# Pearl

Pearl is a browser built as a small capability kernel on Chromium's content layer, where the tab strip, extensions, device access and every web page are Gadgets: private, editable app instances that hold only the objects they were handed. [SPEC.md](SPEC.md) is the design.

This repo holds the spec, the test suite the browser is built against, and the benchmarks behind the transport decisions. There is no browser here yet, so the conformance suite is red on purpose.

## Run

```
npm install
npm test             # self-checks and the patch cap: pass today
npm run test:spec    # conformance suite: fails until a backend exists
npm run test:perf    # latency budgets against the stand-in benchmark
npm run bench        # full benchmark, prints JSON
```

Needs Node 22 or later and Linux. `test:perf` and `bench` start workerd from `node_modules`.

## How the suite is built

Requirements live in `spec/requirements.json`, each with an id and a milestone. Every test title starts with the id it proves, like `[NET-5]`, and `test/meta/traceability.test.mjs` fails if a requirement has no test, a test cites an unknown id, or SPEC.md and the list drift apart.

| Tier | Where | State today |
| --- | --- | --- |
| Self-checks | `test/meta` | Pass. Traceability, and the network sinks tested against real traffic |
| Budgets | `test/budgets` | Patch cap passes; latency passes against the stand-in; build timings fail until CI records them |
| Conformance | `test/spec` | Fail with `PearlNotImplemented` |

The conformance tests talk only to the driver interface in `test/harness/driver.d.ts`. A backend is a module in `test/harness/backends/` that exports `launch()` and returns that interface:

```
PEARL_BACKEND=electron npm run test:spec
```

The same tests then run against the Electron prototype and later against the fork. Work test-first: pick the next milestone's requirements, implement the driver methods they need, and make them pass.

| Milestone | Requirement groups |
| --- | --- |
| 1 Electron prototype | `GK-TABS-1`, `GK-TABS-2`, `EXP-3`, `AGENT-1` |
| 2 Fork skeleton | `INV`, `INST`, `RPC`, `NET`, `TRUST-5`, `GK-TABS-4`, `BUILD`, `PERF` |
| 3 Shell as a Gadget | `TRUST-1` to `TRUST-3`, `SHELL` |
| 4 Device and file Gatekeepers | `GK-FILES`, `GK-DEV`, `GK-NET`, `GK-TABS-3`, `APPR`, `TRUST-4` |
| 5 Extension shim | `EXT` |
| 6 Interop and nesting | `NEST`, `EXP-1`, `EXP-2`, `EXP-4` |

## What is provisional

The driver interface and the probe Gadget's file layout (`gadget.json`, `client.html`, `worker.js`) were chosen by the tests. They are the first proposal for those shapes, not settled design. `EXP-4` needs a sample Blueprint vendored from cloudflare/cloudflare-os before it can pass.

## Layout

```
SPEC.md                  the design, with the requirements index
spec/requirements.json   requirement ids, milestones, text
budgets.json             patch cap, build and latency budgets
test/harness/            driver interface, backend loader, network sinks
test/spec/               conformance tests
test/budgets/            patch cap, build timings, latency
test/meta/               the suite's checks on itself
bench/                   Cap'n Web transport benchmark and results from 2026-12-11
patches/                 Chromium patches outside //gadget (none yet)
```
