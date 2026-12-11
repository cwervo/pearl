export const meta = {
  name: 'pearl-host-spikes',
  description: 'Continue the Electron, gpui and CEF host spikes for Pearl, then have a sceptic check each for vacuous passes and CI readiness',
  phases: [
    { title: 'Spike', detail: 'one agent per spike, each writes spikes/<name>/ with run.sh, results and a CI matrix' },
    { title: 'Verify', detail: 'a sceptic re-runs each spike the way CI will, hunts vacuous passes and repairs probes' },
  ],
}

const COMMON = `
You are running ONE engineering spike for the Pearl project. The repo is at /home/user/pearl. Read README.md, SPEC.md,
spikes/README.md (the deliverable contract and results.json schema, READ IT FIRST), test/harness/driver.d.ts and the
conformance tests in test/spec/*.test.mjs before you start: those tests say what a host must make possible. Two finished spikes
show the house style: spikes/latency-variance and spikes/conformance (run.sh, run.mjs, ci-matrix.json).

Background. Pearl is a browser in which every app, every tab and the browser's own shell is a "Gadget": a web document (UI half)
plus a workerd worker (server half) plus a table of capabilities handed to that one instance. The long-term plan is a Chromium
fork on //content. The open decision is what the PROTOTYPE host should be:
  (E) Electron: prebuilt Chromium, host logic in JavaScript, or
  (G) gpui: Zed's Rust GPU UI framework. gpui has NO web engine, so it needs CEF (Chromium Embedded Framework, crate "cef") beside it.
The owner will choose from evidence gathered by a battery of spikes, yours among them, and the same spikes then run as a matrix
on GitHub Actions overnight. So your job is MEASURED, REPRODUCIBLE EVIDENCE, not opinion. A negative result with the exact blocker
(error text, API that is missing, version) is as valuable as a success. Do not make a result look better than it is.

RESUMING. An earlier attempt at this spike may have been cut off after about ten minutes. If your directory already has files
(source, .work/ downloads and notes, target/ build products), inspect them first and CONTINUE from them: do not download or build
again what is already there.

ECONOMY. You have a limited budget, and it is spent mostly by large tool outputs. Send build and run output to a log file and
read only its tail (| tail -n 40) or grep it. Never cat a lock file, a generated file, a minified bundle or a long log. Read
crate and package sources with grep and line ranges, not whole files. Do the probes in priority order as listed, write results
as you go, and stop when the list is done: no polish, no extra features.

Hard rules.
- Work ONLY inside your spike directory (given below). Do not edit anything else in the repo. apt-get installs are fine (root).
- Do NOT run git add, commit, push, checkout, stash, reset or clean. Other agents are working in sibling directories right now.
- Downloads, caches and build products go under .work/, target/ or node_modules/ inside your directory (git-ignored). Keep
  everything else small: no file over 1 MB outside those directories.
- Deliverables, exactly as spikes/README.md describes: run.sh (single entry point, idempotent, non-interactive, env-var knobs
  documented at the top, writes $OUT_DIR/results.json and $OUT_DIR/summary.md), results/local.json (copy of results.json from your
  final local run), REPORT.md (at most 120 lines), and ci-matrix.json in the format ci/battery/plan.mjs reads (see its header
  comment): the variants worth running overnight on CI (versions, strategies, repeats where variance matters; each entry needs a
  realistic timeoutMinutes; CI minutes are free, so be generous with variants that answer a real question).
  results.json must pass: node spikes/validate-results.mjs <file> (use --md for summary.md). Check the matrix with
  node ci/battery/plan.mjs --only <spike>, and run a variant the way CI will with
  OUT_DIR=<dir under your .work/> /home/user/pearl/ci/battery/run-spike.sh <spike> '<env json>'.
- run.sh must work in BOTH places: (1) this box: Ubuntu 24.04, root, 4 cores, 15 GB RAM, no GPU, no display server, outbound
  HTTPS only through a proxy; (2) a stock GitHub Actions ubuntu-24.04 runner: non-root with passwordless sudo, 4 cores, 15 GB,
  88 GB free disk, no GPU, no display server, no proxy, Xvfb and fusermount3 preinstalled, Node 22 set up by the workflow, Rust
  stable preinstalled, /dev/fuse and /dev/kvm present. Use sudo only when not root. Set env.ci from the CI environment variable.
  No hardcoded /root or /home/user paths. Write partial results as you go so a timed-out job still uploads data.
- Every probe that claims something is blocked, denied, isolated or absent needs a POSITIVE CONTROL: the same attempt succeeding
  where it should. A broken probe looks exactly like a pass otherwise. If the control cannot be made to work the outcome is
  "unverifiable". Network probes use the sinks in test/harness/sinks.mjs (import startSinks); see test/meta/sinks.test.mjs.
- Outcomes in results.json come from the code that ran. Never hand-write or hardcode an outcome.
- Where a probe corresponds to a Pearl requirement, set "requirement" to its id (spec/requirements.json) and lift the in-page
  snippet from the matching test in test/spec verbatim where you can, so the probe measures what the suite will measure.
- The machine is shared with other builds. Use at most 3 parallel build jobs (CARGO_BUILD_JOBS=3, -j3). Record timings anyway and
  note that local timings are noisy; CI numbers will be the authoritative ones.
- Network here: crates.io (index and downloads), registry.npmjs.org, Electron release downloads, cef-builds.spotifycdn.com,
  archive.ubuntu.com, static.rust-lang.org and raw.githubusercontent.com are reachable. github.com git clones and archive
  downloads of other repositories are NOT (403): do not retry a 403 and never disable TLS verification or unset HTTPS_PROXY. If a
  tool fails TLS verification read /root/.ccr/README.md (CARGO_HTTP_CAINFO, NODE_EXTRA_CA_CERTS and friends point at
  /root/.ccr/ca-bundle.crt). CI has no such limits: a variant that needs GitHub is a matrix entry that run.sh skips here.
- Time-box each sub-question: after three genuinely different failed attempts, record the exact error as a blocker
  (outcome "error" or "fail" with the evidence) and move on. Finish the whole list rather than perfecting one item.
- Stop every background process you started (Xvfb, servers, browsers) by PID before you finish. Never killall/pkill by name
  (other agents run Xvfb, electron, cargo, node too). Pick a free X display number (try :90 to :140), never a fixed one.
- Playwright with Chromium is preinstalled: require('playwright') works from any directory, chromium.launch() needs no options,
  and the binary is under /opt/pw-browsers. Do not run "playwright install".
- Today is 2026-12-11. Your training data may predate the versions involved: check the actual crate sources under
  ~/.cargo/registry/src and the actual node_modules typings rather than trusting memory of an API.
`

const SPIKES = {
  'gpui-headless': {
    dir: 'spikes/gpui-headless',
    prompt: `
SPIKE: gpui-headless. Directory: /home/user/pearl/spikes/gpui-headless
Question: can gpui serve as Pearl's kernel host UI on Linux in a way that is fully testable on CI with no GPU and no display server?
In Pearl the kernel draws a "trusted surface" (approval prompts, in-use indicators) that no Gadget may overlap or send input to,
places Gadget views in rectangles, and (with CEF offscreen rendering) would composite web frames itself.

Use the gpui crate from crates.io: 0.3.0, published 2026-12-09, now split into gpui, gpui_platform, gpui_platform_linux,
gpui_renderer_wgpu, gpui_macros and others. Record what a standalone app actually has to depend on, which features, and the apt
packages needed. (The earlier attempt got a first window on screen under Xvfb: see app/ and .work/ notes.)

Probes, in priority order:
1. render/xvfb-software-vulkan: a window under Xvfb with software Vulkan (lavapipe from mesa-vulkan-drivers) or whatever software
   path the wgpu renderer accepts. Prove it with a screenshot whose pixels are checked by code (solid rectangles of known colours
   at known coordinates). Save the PNG into $OUT_DIR.
2. render/no-display: is there any way to lay out and paint with NO display server at all (a headless platform, an offscreen
   target, a test platform, a render-to-image API)? Say exactly what works: layout only, hit-testing, real pixels?
3. test/simulated-input: inside gpui's test harness (#[gpui::test], TestAppContext, VisualTestContext or whatever 0.3.0 has),
   simulate a click and key presses on a view and assert on state. Does this need a display? Run it as cargo test.
4. test/bounds: can test or host code read the on-screen bounds of an element, and ask "what is topmost at (x, y)"? Pearl's driver
   needs trusted.rect(), views.rectOf(instance) and views.topmostAt(x, y).
5. overlay/topmost (TRUST-1, TRUST-2): a "trusted surface" element that always paints above, and hit-tests above, other content
   whatever that content asks for (try to defeat it from the lower layer: deferred draw, overlays, popups, a second window).
   Which gpui mechanism gives the guarantee, and can anything in-process defeat it?
6. input/os-level-click (TRUST-3): a real OS-level click injected with XTEST (xdotool) into the Xvfb window reaches a gpui button.
7. frame/external-upload: display an externally produced 1280x800 BGRA frame that changes every frame (this simulates CEF
   offscreen frames). Measure per-frame upload cost and the frame rate reached under software rendering. Is there a public
   zero-copy or external-texture path on Linux (dmabuf, wgpu texture import), or only a CPU copy into an image?
8. build: cold debug, cold release and incremental debug build times (change one line in a view and rebuild; Pearl's budget for a
   kernel rebuild is 60 s), binary size, crate count. Put numbers in "timings" and "sizes". On CI the cold build is real; locally
   reuse target/ and report what you can.
9. Optional if cheap: the same window on Wayland with a headless compositor (weston --backend=headless); two windows at once.
`,
  },
  'gpui-web-hotreload': {
    dir: 'spikes/gpui-web-hotreload',
    prompt: `
SPIKE: gpui-web-hotreload. Directory: /home/user/pearl/spikes/gpui-web-hotreload
Question: Pearl's shell (tab strip, omnibox) must be a Gadget whose code the owner edits at runtime and reloads in under
1 second (SHELL-1, SHELL-2, budget gadgetReloadSeconds in budgets.json). gpui views are compiled Rust. Can gpui still fit that?
Probe three avenues with gpui 0.3.0 from crates.io (published 2026-12-09), in this order:
1. wasm: there is a gpui_platform_web crate. Build a minimal gpui app for the web (wasm32) and load it in headless Chromium through
   Playwright. Does it render (WebGPU or WebGL in headless? try the flags that enable software WebGPU/SwiftShader), how big is the
   bundle, how long from navigation to first frame, how long is an edit-rebuild-reload cycle? If this works, a gpui shell could
   itself be a web Gadget. Screenshot with pixel checks as proof.
2. hot-reload: gpui 0.3.0 has a "hot-reload" cargo feature (dependencies subsecond, dioxus-devtools-types, dioxus-cli-config,
   async-tungstenite). Find out how it is meant to be driven (dx serve --hot-patch? another tool?), whether it works on Linux,
   and measure the time from saving an edit in a view to the change being live without restarting the process. Does state
   survive? What kinds of edit does it NOT cover (new structs, changed signatures, dependencies)?
3. runtime-defined UI: is there any maintained way to define gpui UI from data or script at runtime with no recompile (search the
   crates.io index: curl https://index.crates.io/<prefix>/<name>, for example gpui-component, gpui-rhai; several lookalike gpui
   forks exist: gpui-ce, rgpui, open-gpui, gpui-pre: say which are official)? A small working demo of the most promising one if
   it builds, otherwise the reason it does not.
Also record cold and incremental build times for each avenue, what the "inspector" feature gives, and for every avenue an honest
statement of whether a non-Rust user or an AI agent editing TypeScript-sized snippets could plausibly use it.
`,
  },
  'electron-host': {
    dir: 'spikes/electron-host',
    prompt: `
SPIKE: electron-host. Directory: /home/user/pearl/spikes/electron-host
Question: how much of what Pearl's conformance suite demands can Electron's public API deliver, with no Chromium rebuild?
Use the latest stable Electron from npm (knob ELECTRON_VERSION; the matrix should cover the last three majors and the newest
beta), run under Xvfb (or --ozone-platform=headless if that works: probe it), one main-process probe runner that writes
results.json. "Mine the tests": for each probe lift the in-page snippet from the matching test in test/spec.

Probes, each tagged with its requirement id, in priority order:
1. INST-1: a gadget://<instance-id> standard, secure scheme per instance (protocol.registerSchemesAsPrivileged, protocol.handle on a
   per-instance session); location.origin must equal gadget://<id>.
2. INST-2: two instances of the same files share no localStorage / IndexedDB (session partitions).
3. INV-1 and INST-5: instance A cannot fetch, frame or navigate to instance B's origin. Control: A can fetch its own files.
4. NET-1 to NET-7: the whole exfiltration battery of test/spec/30-network-hardening.test.mjs against real sinks, as a MATRIX of
   deny strategy x vector (knob DENY_STRATEGY, default runs all). Strategies to try separately and combined: webRequest.onBeforeRequest
   cancel; session.setProxy to a dead proxy with no bypass; --host-resolver-rules="MAP * ~NOTFOUND"; protocol.handle over
   http/https/ws/wss; session.enableNetworkEmulation offline; a CSP response header on gadget:// documents;
   webContents.setWebRTCIPHandlingPolicy and related switches for NET-5; setWindowOpenHandler and will-navigate for NET-6.
   Vectors: fetch, XHR, WebSocket, WebTransport, img/script/style/font/background, prefetch/preconnect/dns-prefetch/preload/
   modulepreload, a bare DNS lookup of a made-up name, WebRTC STUN to the UDP sink, window.open and location.href, sendBeacon,
   <a ping>, form POST into an iframe. Every vector needs a positive control in a session that IS allowed network. A vector whose
   control cannot hit a sink (WebTransport without an HTTP/3 server, perhaps) is "unverifiable": say why. For DNS, observe lookups
   without a listening port: a net log (--log-net-log or the netLog module) searched for the hostname is one way.
5. RPC-1, RPC-3: hand a MessagePort from the main process to the document (MessageChannelMain) and round-trip the junk string from
   the RPC-3 test unchanged; measure round-trip latency (p50, p99 over 3000 calls after 300 warm-up, as bench/ does).
6. RPC-4 and GK-TABS-4: after all of that, no process in the Electron tree listens on any TCP port (walk the process tree and
   /proc/net/tcp or ss) and no process has a --remote-debugging* argument.
7. GK-TABS-1, GK-TABS-2: a tab object built on webContents.debugger (in-process DevTools protocol): evaluate, a DOM snapshot,
   input dispatch, navigate. Can the session attached to tab one learn anything about tab two (Target.getTargets,
   Target.attachToTarget, Browser.* ...)? That leak matters for GK-TABS-1.
8. EXP-2: offscreen rendering (webPreferences.offscreen): frames from the paint event (size, frames per second for an animating
   page), and sendInputEvent click reaching the page (lift the EXP-2 snippet).
9. TRUST-1, TRUST-2: view layering with WebContentsView/BaseWindow. Can the host keep one view (the trusted surface) above all
   others, can any renderer raise itself or draw over it, and can sendInputEvent or the DevTools Input domain of another view
   deliver a click to it?
10. EXT-1 to EXT-4: session.extensions.loadExtension (or session.loadExtension) of test/fixtures/extensions/hello-mv3: does the
   content script run on http://127.0.0.1 pages (the EXT-4 snippet), does the service worker start, and which of chrome.tabs,
   scripting, storage, runtime, action, declarativeNetRequest exist?
11. GK-DEV-1: Web Serial through the session's select-serial-port handler and setDevicePermissionHandler: can a port be offered to
   exactly one session while navigator.serial.getPorts() is empty in every other? A pty pair can stand in for a device if Chromium
   will enumerate it; otherwise say what blocks it.
12. Cost: cold start to first document, RSS and process count for 1, 5 and 20 instances, installed size on disk.
`,
  },
  'electron-ext': {
    dir: 'spikes/electron-ext',
    prompt: `
SPIKE: electron-ext. Directory: /home/user/pearl/spikes/electron-ext
Question: how far can Electron be EXTENDED toward ideas Pearl wants later, and how much of that can be done by runtime-loaded
Gadget code (JavaScript loaded and replaced while the browser runs, no compile)? Reuse what the electron-host spike learned
(summary below; its code is in spikes/electron-host, read its REPORT.md, but write your own code in your own directory).

Topics in priority order, each ending in probes with measured outcomes:
1. Custom DNS resolver. Goal: a JavaScript function supplied at runtime decides the IP address for EVERY hostname a page causes
   to be resolved, and the browser still opens no listening TCP port (requirement RPC-4). Try each mechanism and say what it covers
   and what bypasses it (navigations, subresources, fetch, WebSocket, WebRTC, workers and service workers, prefetch, HTTP/3):
   app.configureHostResolver / secure DNS (needs a DoH server: does that force a TCP listener?), --host-resolver-rules (static),
   session.setProxy with a PAC script (data: URL) where FindProxyForURL runs logic, protocol.handle('http'/'https') that performs the
   request itself with a custom lookup (net.fetch, Node https with lookup, undici), session.resolveHost, a proxy on a unix socket
   if Chromium accepts one. Measure per-request overhead (p50 and p99 against a no-hook baseline, local sink server) and list what
   breaks (cookies, cache, streaming bodies, CORS, HTTP/2, WebSocket, certificate handling). Then swap the resolver function for a
   different one at runtime and measure how long the swap takes to be in effect.
2. Custom DOM manipulators. Goal: runtime-loaded code that rewrites any page's DOM before first paint and before page scripts run,
   and observes later mutations. Mechanisms: preload scripts and isolated worlds, webContents.executeJavaScriptInIsolatedWorld,
   DevTools protocol through webContents.debugger (Page.addScriptToEvaluateOnNewDocument, DOM.*, CSS.*, Overlay.*, Fetch.* to rewrite
   the HTML response before the parser sees it), extension content scripts (document_start), webFrameMain for iframes. For each:
   does it run before page scripts, before first paint, in cross-origin iframes, in workers; latency per operation; can it be
   replaced at runtime without reloading the page or restarting.
3. Rendering and processing internals. Produce an "internals reachability table" (in REPORT.md, and one probe per row): for each
   internal (layer tree, paint/raster, compositor frames, style and layout, HTML parser, JS engine flags, network stack, cache,
   cookies, storage, service workers, input pipeline, GPU process, process model, Mojo interfaces, feature flags) say what can be
   reached and HOW: runtime JS in a Gadget, host code, command-line flag, or only by rebuilding Chromium, with a working probe for
   each reachable one (DevTools LayerTree, Tracing, Emulation, Animation, CSS Houdini worklets, --enable-blink-features,
   --enable-features, --js-flags, offscreen frames with post-processing, shared-texture offscreen mode, per-scheme protocol
   handlers and so on). Be explicit about what is NOT reachable without a rebuild and what a rebuild would involve for Electron.
4. Host logic as Gadgets. On Electron the kernel itself would be JavaScript. Demonstrate hot-swapping a kernel policy module (the
   network deny policy or the resolver) at runtime without restarting the app or reloading pages, measure the swap time against
   Pearl's 1 s Gadget reload budget, and say what in the host can NOT be swapped at runtime (things fixed at app start such as
   registered privileged schemes, command-line switches, sandbox settings).
`,
  },
  'cef-host': {
    dir: 'spikes/cef-host',
    prompt: `
SPIKE: cef-host. Directory: /home/user/pearl/spikes/cef-host
Question: if Pearl's host is a Rust process (so that gpui can draw the kernel UI), can CEF through the "cef" crate (tauri-apps
cef-rs, 158.1.0+158.0.7 on crates.io, features accelerated_osr, linux-x11, sandbox; sys crate cef-dll-sys; helper tools such as
export-cef-dir / download-cef: grep the crate sources under ~/.cargo/registry/src, including examples) deliver what the
conformance suite demands? CEF binary distributions are at https://cef-builds.spotifycdn.com/index.json (linux64, "minimal" is
about 340 MB; the earlier attempt already downloaded and unpacked one under .work/). This is the riskiest spike: getting a
windowless (offscreen) CEF browser running from Rust with its helper subprocess, headless, is itself the first result. Report
cold build time, the binding's ergonomics (lines of code, count of unsafe blocks you needed) and every sharp edge.

Run it with no display if possible (--ozone-platform=headless with windowless rendering) and under Xvfb otherwise; record which
works. Then, in priority order, each tagged with its requirement id and with the in-page snippets lifted from test/spec:
1. INST-1: gadget://<instance-id> as a standard, secure custom scheme (on_register_custom_schemes in every process, scheme handler
   factory per request context); location.origin must equal gadget://<id>.
2. INST-2: one CefRequestContext per instance: no shared localStorage. INV-1 / INST-5: A cannot fetch or frame B.
3. EXP-2: offscreen frames from on_paint (size, frames per second on an animating page; does accelerated_osr / shared texture
   mode work with software GL?) and send_mouse_click_event reaching the page.
4. NET-1 to NET-7 as a matrix of deny strategy x vector against the real sinks in test/harness/sinks.mjs (run the sinks from a
   small Node helper): strategies CefResourceRequestHandler on_before_resource_load cancel / CefRequestContextHandler,
   request-context preferences (proxy settings to a dead proxy, webrtc.ip_handling_policy, dns prefetching and network prediction
   prefs), --host-resolver-rules, and combinations. Vectors as in the test file: fetch, XHR, WebSocket, WebTransport,
   subresources, link hints, bare DNS lookup, WebRTC STUN, window.open/location.href, beacon, ping, form POST. Does the resource
   request handler even SEE WebSocket handshakes? Positive controls throughout.
5. RPC-1 / RPC-3: a message channel between host and document that carries opaque bytes unchanged: process messages with a render
   process handler in the helper, a V8 function bound in on_context_created, or whatever cef-rs exposes. Round-trip the RPC-3
   junk string and measure latency (p50, p99 over 3000 calls after 300 warm-up).
6. GK-TABS-1 / GK-TABS-2: in-process DevTools protocol (BrowserHost execute_dev_tools_method / send_dev_tools_message with a
   message observer): evaluate, DOM snapshot, input dispatch; can one browser's DevTools session see other browsers (Target.*)?
7. RPC-4 / GK-TABS-4: no listening TCP port anywhere in the process tree, no --remote-debugging* argument.
8. EXT-*: does CEF 158 still load an unpacked Manifest V3 extension (test/fixtures/extensions/hello-mv3), and how?
9. GK-DEV-1: Web Serial: does CEF expose a chooser/permission delegate at all, or is navigator.serial absent or unusable?
10. Cost: cold start to first frame, RSS and process count for 1, 5 and 20 browsers, size of the distribution on disk, cargo
   build cold and incremental times.
Leave a short "how to embed" section in REPORT.md: two later spikes (cef-ext, gpui-cef-composite) build on yours.
`,
  },
  'cef-ext': {
    dir: 'spikes/cef-ext',
    prompt: `
SPIKE: cef-ext. Directory: /home/user/pearl/spikes/cef-ext
Question: how far can a Rust + CEF host be EXTENDED toward ideas Pearl wants later, and how much of that can be done by
runtime-loaded Gadget code with no recompile? Build on the cef-host spike (summary below; its code is in spikes/cef-host: read its
REPORT.md and copy what you need into your own directory, do not edit theirs; point at its CEF download and reuse its target
directory through CARGO_TARGET_DIR if that saves a rebuild, but run.sh must also work from nothing on CI).

Topics in priority order, each ending in probes with measured outcomes:
1. Custom DNS resolver. Goal: code supplied at runtime decides the IP for EVERY hostname a page causes to be resolved, with no
   listening TCP port (RPC-4). Mechanisms: --host-resolver-rules (static); a CefResourceHandler that performs the request itself in
   Rust with a custom resolver and streams the response back; proxy preferences; anything in CEF's API that reaches the host
   resolver. For each: what it covers and what bypasses it (navigations, subresources, fetch, WebSocket, WebRTC, workers,
   prefetch), per-request overhead against a baseline (p50, p99), what breaks (cookies, cache, streaming, CORS, HTTP/2). To let
   RUNTIME code decide, the Rust host has to call out to JavaScript (a privileged CEF browser, workerd, or an embedded JS engine):
   build the cheapest such bridge and measure the hop.
2. Custom DOM manipulators. Mechanisms: render-process hooks in Rust (on_context_created, V8 bindings), frame execute_java_script,
   DevTools protocol in-process (Page.addScriptToEvaluateOnNewDocument, DOM.*, CSS.*, Fetch.*), CefResponseFilter rewriting HTML
   before the parser sees it. For each: before page scripts? before first paint? cross-origin iframes? workers? latency per
   operation? replaceable at runtime?
3. Rendering and processing internals. The same "internals reachability table" as the Electron extensibility spike (in REPORT.md,
   one probe per row): for layer tree, paint/raster, compositor frames, style/layout, HTML parser, JS engine flags, network stack,
   cache, cookies, storage, service workers, input pipeline, GPU process, process model, Mojo, feature flags: what is reachable
   and how (runtime JS, host Rust code, flag, Chromium rebuild), with a working probe per reachable item. CEF offscreen mode hands
   the host every frame: demonstrate one host-side post-process on frames. Be explicit about what needs a rebuild, and what a CEF
   rebuild with a patched Chromium involves compared with a plain //content embedder.
4. Host logic as Gadgets. Here the kernel is compiled Rust. Measure the cost of changing a kernel policy: incremental cargo build
   and restart time; and the alternative of the Rust host being a thin router that delegates every policy decision to
   runtime-loaded JavaScript, with the per-decision hop cost measured.
`,
  },
  'gpui-cef-composite': {
    dir: 'spikes/gpui-cef-composite',
    prompt: `
SPIKE: gpui-cef-composite. Directory: /home/user/pearl/spikes/gpui-cef-composite
Question: the integration risk of option (G): one Rust process in which gpui owns the window and CEF renders web content offscreen.
Build on the gpui-headless and cef-host spikes (summaries below; code in spikes/gpui-headless and spikes/cef-host: read both
REPORT.md files, copy what you need into your own directory, do not edit theirs; reuse their downloads, but run.sh must also work
from nothing on CI).

Build one binary that, under Xvfb with software rendering:
- runs gpui's event loop and CEF's together (external message pump / on_schedule_message_pump_work, multi-threaded message loop,
  or a CEF thread: find what actually works and say what does not);
- shows a CEF offscreen browser's frames inside a gpui element at a given rectangle, resizing with it;
- forwards mouse and keyboard input from gpui to CEF with correct coordinates;
- draws a gpui "trusted surface" overlay above the web content.
Probes in priority order: composite/pixels (a screenshot with code-checked pixels: page colour inside the view rectangle, overlay
colour on top, host colour outside), composite/input (a click in the gpui window becomes a DOM click at the right coordinates),
TRUST-2 (input the host forwards to CEF can never land on the overlay's rectangle; a page asking for a huge or offset view is
clipped to its rectangle, as NEST-3 needs), composite/fps and per-frame copy cost on an animating page at 1280x800,
composite/input-latency (click to DOM event to next presented frame), composite/cpu (idle page and animating page), multi-view
(two browsers in two rectangles, each with its own request context), teardown (clean exit, no zombie helpers), and the build
facts: cold build time, binary and distribution size.
If the cef-host spike was blocked and no CEF browser can be created, do the same integration with a synthetic frame source on
another thread standing in for CEF and say clearly that the CEF half is untested.
`,
  },
}

const COUNTS = { type: 'object', properties: { pass: { type: 'integer' }, fail: { type: 'integer' }, partial: { type: 'integer' }, unverifiable: { type: 'integer' }, skipped: { type: 'integer' }, error: { type: 'integer' } }, required: ['pass', 'fail'] }

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    spike: { type: 'string' },
    status: { type: 'string', enum: ['completed', 'partial', 'blocked'] },
    headline: { type: 'string', description: 'Two or three sentences: the answer to the spike question, with the key numbers.' },
    run_sh_works_locally: { type: 'boolean' },
    probe_counts: COUNTS,
    key_findings: { type: 'array', items: { type: 'string' }, description: 'The findings a decision maker needs, most important first, each with its evidence or number.' },
    blockers: { type: 'array', items: { type: 'string' }, description: 'Exact blockers hit: error text, missing API, version.' },
    surprises: { type: 'array', items: { type: 'string' } },
    how_to_build_on_this: { type: 'string', description: 'What a follow-up spike needs to know to reuse this work: entry points, versions, env vars, pitfalls.' },
    not_done: { type: 'array', items: { type: 'string' }, description: 'Probes from the list that were not attempted or not finished.' },
    ci_notes: { type: 'string', description: 'What run.sh needs on a GitHub runner and how long each matrix entry should take.' },
  },
  required: ['spike', 'status', 'headline', 'run_sh_works_locally', 'probe_counts', 'key_findings', 'blockers', 'how_to_build_on_this', 'not_done', 'ci_notes'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    spike: { type: 'string' },
    run_sh_exit_code: { type: 'integer' },
    results_valid: { type: 'boolean' },
    ci_matrix_valid: { type: 'boolean' },
    claims: { type: 'array', items: { type: 'object', properties: {
      claim: { type: 'string' },
      verdict: { type: 'string', enum: ['confirmed', 'refuted', 'weakened', 'unverifiable', 'fixed'] },
      note: { type: 'string' } }, required: ['claim', 'verdict', 'note'] } },
    vacuous_or_broken_probes: { type: 'array', items: { type: 'string' } },
    fixes_made: { type: 'array', items: { type: 'string' } },
    remaining_issues: { type: 'array', items: { type: 'string' } },
    ci_readiness: { type: 'string', description: 'Would run.sh work on a stock GitHub ubuntu-24.04 runner as a non-root sudo user with no proxy? What would break?' },
    trust: { type: 'string', enum: ['high', 'medium', 'low'] },
    corrected_headline: { type: 'string', description: 'The headline you would stand behind after verification.' },
    final_probe_counts: COUNTS,
  },
  required: ['spike', 'run_sh_exit_code', 'results_valid', 'ci_matrix_valid', 'claims', 'vacuous_or_broken_probes', 'fixes_made', 'remaining_issues', 'ci_readiness', 'trust', 'corrected_headline', 'final_probe_counts'],
}

const brief = r => r ? JSON.stringify({ status: r.status, headline: r.headline, key_findings: r.key_findings, blockers: r.blockers, how_to_build_on_this: r.how_to_build_on_this }, null, 1) : 'That spike produced no result; treat it as blocked.'

const verifyPrompt = (key, r) => `
You are the sceptical verifier of one spike for the Pearl project (repo /home/user/pearl). Read spikes/README.md first (the
contract), then the tests in test/spec that the probes cite. The spike is in /home/user/pearl/${SPIKES[key].dir}. Its author reported:

${JSON.stringify(r, null, 1)}

A decision between Electron and gpui+CEF, and an overnight CI run, will rest on these results, so ASSUME THEY ARE WRONG until you
have reproduced them. You have a limited budget, spent mostly by large tool outputs: send build and run output to log files and
read tails or grep; never cat lock files, generated files or long logs.
1. Read run.sh, the probe code, REPORT.md, ci-matrix.json and results/local.json. Run the default variant the way CI will:
   OUT_DIR=<fresh dir under ${SPIKES[key].dir}/.work/> /home/user/pearl/ci/battery/run-spike.sh ${key} '{}' (reuse existing build
   products and downloads) and compare outcomes with results/local.json. Check: node ci/battery/plan.mjs --only ${key}
2. Hunt for: probes that pass vacuously (the attempt never ran, threw early, timed out, or the snippet differs from the test it
   claims to mirror); missing or fake positive controls; outcomes hardcoded or inferred rather than measured; "blocked" that is
   really "the probe is broken"; timings that measure the wrong thing; claims in REPORT.md or the headline that results.json does
   not support; processes left running; fixed paths or display numbers that concurrent runs would fight over.
3. For the two or three claims that matter most to the host decision, test them independently in a different way from the author
   (a different snippet or observation point: strace, /proc, ss, a net log, a screenshot) and give a verdict each.
4. REPAIR what you find: fix broken or vacuous probes, add missing controls, correct outcomes by re-running, correct REPORT.md,
   refresh results/local.json from a final run, and list every fix. Do not delete an inconvenient probe: fix it or mark it
   unverifiable with the reason. Do not expand the spike's scope.
5. CI readiness: read run.sh as a non-root user with passwordless sudo on a stock GitHub Actions ubuntu-24.04 runner with no
   proxy, no display and no GPU. Fix what would break (missing sudo, hardcoded /root or /home/user paths, reliance on the local
   proxy or on files only present here such as an existing .work/ or target/, missing apt packages, a fixed X display number,
   results written only at the very end). Every matrix entry must be able to finish inside its timeoutMinutes from a cold start.
Rules: work only inside ${SPIKES[key].dir} (plus apt installs). Do NOT run git add/commit/push/checkout/stash/reset/clean: other
agents are working in sibling directories. At most 3 parallel build jobs. Kill only processes you started, by PID. github.com
clones of other repositories return 403 here: do not retry; never disable TLS verification (see /root/.ccr/README.md).
"trust" is your confidence that results/local.json now tells the truth.
`

const runSpike = (key, deps) => Promise.all(deps || []).then(async depResults => {
  let extra = ''
  if (depResults.length) extra = '\n\nSummaries of the spikes you build on:\n' + depResults.map(d => `--- ${d.key} ---\n${brief(d.result)}\nVerifier's corrected headline: ${d.verdict ? d.verdict.corrected_headline : 'not verified'}\nVerifier's remaining issues: ${d.verdict ? JSON.stringify(d.verdict.remaining_issues) : 'n/a'}`).join('\n\n')
  let result = null, verdict = null, error = null
  try {
    result = await agent(COMMON + SPIKES[key].prompt + extra, { label: `spike:${key}`, phase: 'Spike', schema: RESULT_SCHEMA })
  } catch (e) { error = 'spike agent failed: ' + String(e && e.message || e) }
  if (result) {
    try {
      verdict = await agent(verifyPrompt(key, result), { label: `verify:${key}`, phase: 'Verify', schema: VERDICT_SCHEMA })
    } catch (e) { error = 'verifier failed: ' + String(e && e.message || e) }
  } else if (!error) { error = 'spike agent returned nothing (skipped, or stopped by a usage limit)' }
  log(`${key}: ${result ? result.status : 'no result'}${verdict ? ', trust ' + verdict.trust : ''}${error ? ' (' + error + ')' : ''}`)
  return { key, result, verdict, error }
})

phase('Spike')
// Start order matters under the 2-agent cap: CEF gates two later spikes, gpui gates one.
const cef = runSpike('cef-host')
const gpui = runSpike('gpui-headless')
const electron = runSpike('electron-host')
const electronExt = runSpike('electron-ext', [electron])
const cefExt = runSpike('cef-ext', [cef])
const composite = runSpike('gpui-cef-composite', [gpui, cef])
const gpuiWeb = runSpike('gpui-web-hotreload')
return await Promise.all([cef, gpui, electron, electronExt, cefExt, composite, gpuiWeb])
