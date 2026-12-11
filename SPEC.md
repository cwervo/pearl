# Pearl: a Gadget-native Chromium fork

As of 2026-12-11. The living copy of this spec is a Claude doc; this file is the snapshot the test suite is written against.

## Thesis

Pearl is a browser built as a small capability kernel on Chromium's content layer, and everything else is a Gadget: the tab strip, settings, extensions, device access, and each web page. A Gadget is one private app instance with its own code, its own storage, and an explicit list of the things it may touch. Because the instance is yours, you or your agent can rewrite it.

Two claims carry the pitch:

1. **The instance, not the origin, is the unit of isolation.** The web grants power to an origin through permission prompts. Pearl grants power to one instance by handing it an object: this folder, this serial port, this tab.
2. **Gadget-first is also the fast-compile strategy.** A Chromium clean build cannot be made fast. If the tab strip, extension APIs and device plumbing are Gadgets loaded at runtime, changing them needs no C++ build, and the compiled kernel stays small and rarely changes.

"Chrome" here means Chromium, since Chrome itself is closed. Web pages keep running in unmodified Blink, so site compatibility is inherited, not rebuilt.

The vocabulary (Gadget, Blueprint, Gatekeeper) and the client/server split come from [Cloudflare OS](https://github.com/cloudflare/cloudflare-os), which runs the same model on Workers. This spec moves that model from a cloud workspace into the browser itself.

## Object model

A Gadget instance is a code copy, a storage partition, a synthetic origin and a capability table, bound together by the kernel.

| Concept | In Cloudflare OS | In Pearl | Chromium piece to build on |
| --- | --- | --- | --- |
| Gadget | Client code in a sandboxed iframe, server code in a Dynamic Worker with no internet, state in a Durable Object | UI document, background worker and storage for one instance | One StoragePartition and one origin per instance, `gadget://<instance-id>` |
| Blueprint | A copy of a Gadget's code that others instantiate privately | A content-hashed source directory, copied on instantiation; the instance edits its own copy | Web Bundles, or a plain directory |
| Gatekeeper | A per-service Worker that scopes access, logs actions, and holds side effects for approval | The same, plus built-in ones for tabs, files, devices and network | Mojo interfaces, reached only through the broker |
| Kernel | `workshop-backend` | Instance manager, capability broker, view manager | A `//gadget` component on `//content` |
| Shell | `workshop-frontend` | The shell Gadget: tab strip, omnibox, windows | A privileged first instance |
| Web page | Not modeled | A legacy Gadget: client-only, origin-keyed, standard web powers | Stock tabs |
| Agent | Starts with no access; the user introduces each resource | The same; an outside program on the socket | None |

Five invariants define the model:

1. A new instance holds nothing: no network, no other instance, no storage but its own.
2. All authority arrives as an object reference, passed by the user (picker, drag, share) or by a parent Gadget.
3. The UI half and the worker half talk only over Cap'n Web RPC, so the worker's methods are also the automation and agent API.
4. The owner can edit any instance's code. A Blueprint update is a merge into that copy, never an overwrite.
5. Every capability can be narrowed, revoked and logged at the point it was granted.

## Architecture

The fork adds one compiled component, the kernel, between sandboxed Gadgets and everything they might reach.

```
+--------------------------------------------------------------------------+
| Gadgets: one sandboxed renderer each, nothing held by default            |
|   [Shell]        [App Gadget]        [Web page]        [Extension]       |
+--------------------------------------------------------------------------+
        ^  Cap'n Web RPC over message ports
        v
+------------------------------------------------------+   +---------------+
| Trusted core: C++ routing + signed TypeScript broker |<->| Outside       |
|  [Instance manager] [Capability broker] [View mgr]   |   | programs on a |
+------------------------------------------------------+   | local socket  |
        ^                         ^                         +---------------+
        v                         v
+------------------+   +---------------------------------------------------+
| Gadget workers   |   | Gatekeepers: every power is a handed-over object  |
| (workerd sidecar |   |  [tabs, pages] [files] [devices] [network]        |
|  at first)       |   |  external services and MCP servers plug in too    |
+------------------+   +---------------------------------------------------+
+--------------------------------------------------------------------------+
| Chromium content layer, patched as little as possible                    |
+--------------------------------------------------------------------------+
```

A Gadget reaches Gatekeepers and other Gadgets only through the broker, where each call is checked against the instance's capability table and logged. The two halves of one instance are the same principal, so they share a direct port with no broker in the path.

- **Instance creation.** The kernel allocates an id, copies the Blueprint, creates a StoragePartition, and registers `gadget://<instance-id>` as an origin that only this instance's processes may commit.
- **Transport.** The kernel hands each document a MessagePort at startup. The Cap'n Web library runs on it in page JavaScript. The kernel routes ports and does not parse application calls.
- **Worker half, first version.** A prebuilt workerd binary runs beside the browser. It is the runtime Cloudflare OS uses for local development, and it adds nothing to the Chromium build.
- **Worker half, later.** An in-tree worker type bound to the instance removes the second runtime. It costs Blink patches, so it waits until the model is proven.
- **Tabs Gatekeeper.** Built on the DevTools protocol in-process, with no remote debugging port. Each tab is a separate object.
- **Prior art inside Chromium.** Isolated Web Apps already give an app its own scheme and storage, and Controlled Frame embeds arbitrary content inside one. Pearl generalizes that from one identity per signed bundle to one per instance.

**Trusted core.** The trusted core is the C++ kernel plus the broker. The broker is a signed TypeScript system Gadget that no agent or user edit can reach, and it is the only thing a Gadget holds a port to besides its own other half. C++ enforces topology (who holds a port to whom) and never parses Cap'n Web, so the RPC layer can be upgraded or replaced without a rebuild.

**Trusted surface.** Approval prompts and "in use" indicators are drawn by the kernel on a surface the shell cannot draw over, resize or send input to. The shell's view object excludes that surface, and no tabs or input capability can target it. An edited shell can break the tab strip; it cannot fake or auto-accept an approval.

**Device and file delegates.** Choosers and permission storage for files, serial, USB and HID live in `//chrome`, not `//content`. The content layer exposes delegate interfaces for them, and the kernel implements those in `//gadget`. That is new kernel code, not patches, and each delegate is the hook for its Gatekeeper.

## Fast-compile strategy

Pearl is fast to compile because almost no change requires compiling Chromium. The budgets are targets, kept in `budgets.json`.

| Change | What rebuilds | Target |
| --- | --- | --- |
| A Gadget, a Gatekeeper, the shell, the extension shim (TypeScript) | Nothing; reload the instance | Under 1 second |
| Kernel C++ in `//gadget` | One component, then relink | Under 1 minute |
| Chromium pin bump | Full build, mostly remote-cache hits | Under 20 minutes with a warm cache |
| Cold clean build with no cache | Everything | Hours on a laptop; CI does this, people do not |

1. **Build on `//content`, not `//chrome`.**
2. **Fork as patches plus an overlay directory**, pinned to a Chromium milestone branch, with a hard cap of 25 patches outside `//gadget`.
3. **Keep policy out of C++.** The kernel binds an instance to its partition and origin, routes message ports, denies network by default per partition, and places views. Audit, approval and simulation logic is TypeScript in the broker.
4. **Freeze the kernel boundary** as a small set of Mojo interfaces.
5. **Use a component build for development**: `is_component_build=true`, `is_debug=false`, `dcheck_always_on=true`, `symbol_level=1`, `blink_symbol_level=0`, `v8_symbol_level=0`.
6. **Let CI feed a shared remote cache** through Siso.
7. **Start with zero compile.** Milestone 1 runs on Electron's prebuilt Chromium.

## Gatekeepers for browser powers

| Power | How Chromium grants it today | As a Gatekeeper | Approval and simulation |
| --- | --- | --- | --- |
| Files | A picker returns a handle; the grant belongs to the origin | The picker returns one directory object to one instance | Writes land in an overlay until approved |
| Serial, USB, HID, Bluetooth | A chooser, then an origin-wide device grant | The chooser returns the port object to one instance | Writes are logged; hardware is never simulated, so writes queue or pass per device |
| Tabs and pages | The remote debugging port is all-or-nothing; extensions get a broad `tabs` permission | Each tab is an object: read DOM, evaluate, send input, screenshot. It can be narrowed to read-only or to one site | Reads pass; input and navigation can require approval |
| Network | Ambient for every page | None by default; a `fetch` object per host | Requests logged per instance |
| External services | Cookies and OAuth per site | Cloudflare OS Gatekeepers and MCP servers, reused as they are | Simulate, then approve in a batch |

**WebExtensions** become Blueprints. Manifest permissions translate to capability requests at install. The `chrome.*` namespace is a TypeScript shim over the tabs, network and storage Gatekeepers. The first shim covers `tabs`, `scripting`, `storage`, `runtime`, `action` and `declarativeNetRequest`.

**TabFS** is an outside program holding the tabs object and mounting it with FUSE. **Automation** uses the same door: the kernel serves Cap'n Web on a local socket in place of the remote debugging port.

## A browser that is a Gadget, holding Gadgets

A parent can give a child only a narrowed copy of what the parent itself holds.

- **Inside.** The shell is a Gadget holding windows, views and navigation. A signed recovery shell, reachable by a key chord, is the way back from a broken edit.
- **Pages.** An ordinary tab is a legacy Gadget with the web's standard powers.
- **Nested.** A whole browser configuration is a Blueprint. A browser can run inside a tab of another, confined to that tab's rectangle and to the objects it was handed.
- **Outside.** The running browser exports itself as one Cap'n Web object on a local socket. An agent, a FUSE mount or a host system holds a view object and receives frames and input events directly.

## Milestones

1. **Prototype on Electron.** Gadgets as partitioned views, worker halves in a prebuilt workerd sidecar, one tabs Gatekeeper, a FUSE mount of tabs.
2. **Fork skeleton.** A `//content` embedder with the `gadget://` scheme, one partition per instance, message-port routing and deny-by-default network. Build budgets hold on CI and sidecar latency is measured.
3. **Shell as a Gadget.** Tab strip and omnibox move out of C++; the trusted surface and recovery shell work.
4. **Device and file Gatekeepers**, with approval and simulation.
5. **Extension shim.** One real Manifest V3 extension runs unmodified.
6. **Interop and nesting.** Import a Cloudflare OS Blueprint, export the browser over a local socket, run a browser inside a tab.
7. **Explainer and demo video.**

## Latency measurements

The broker hop, not workerd, is the main latency cost: a relay that parses each message roughly doubles the round trip on every runtime tested. A direct connection to workerd was as fast as a worker thread in the same process.

| Path for one Cap'n Web call | Median round trip (us) | 99th percentile (us) |
| --- | --- | --- |
| Same thread, no boundary (floor) | 17 to 18 | 89 to 157 |
| Own process, direct pipe | 36 | 429 to 674 |
| workerd, WebSocket on a unix socket | 38 to 60 | 238 to 265 |
| Worker thread in the same process | 53 to 56 | 490 to 899 |
| workerd dynamic worker, unix socket | 63 to 67 | 212 to 335 |
| workerd, WebSocket on TCP loopback | 76 | 411 to 438 |
| Own process, through a broker relay | 101 to 105 | 640 to 1,082 |
| workerd dynamic worker, through a broker relay | 114 to 143 | 1,002 to 1,175 |
| workerd, one HTTP batch request per call | 1,081 to 1,269 | 5,951 to 6,269 |

Cold start for a new dynamic worker had a median of 11 to 14 ms, against 1.5 to 1.8 ms to reconnect to one already loaded. Starting workerd itself took 36 to 39 ms.

Method: 3,000 sequential calls per path after 300 warm-up calls, two runs. Node 22 client and relay, capnweb, workerd 2026-12-09, shared 2-core Linux VM. Node stands in for a Chromium renderer and for Mojo pipes, so these numbers rank the options; they are not Pearl's real latencies. Scripts and raw results are in `bench/`.

## Decisions

- The project is Pearl.
- The name "Gadget" stays for now, for vocabulary and Blueprint compatibility with Cloudflare OS.
- Linux only through milestone 5.
- The agent is an outside program on the socket. An in-browser agent panel is an ordinary Gadget.
- Approvals and indicators for everyone; the full capability log lives in an inspector view.

## Risks

- **Security upkeep.** A fork that falls behind upstream security releases is unsafe to browse with.
- **Leaks from "no network" Gadgets.** Enforcement sits below the page: a network context per partition that serves only gadget:// URLs, speculative DNS, preconnect and prefetch off, WebRTC candidate gathering blocked. Outbound links are an exit too.
- **The server-half runtime is unsettled upstream.** Standalone workerd hosting for Cloudflare OS is marked as coming soon.
- **Cap'n Web is young.**
- **Simulation stops at hardware.**
- **Extension long tail.**
- **Delegate creep** and **sidecar cost**, both reviewed at milestone 2.
- **What forks do not get**: Widevine and Google account sync by default.
- **Standards path.** Isolated Web Apps ship only on ChromeOS and have no second implementer.

## Open question

- Worker half: stay on a workerd sidecar, or add an in-tree worker type bound to the instance?

## Requirements

Each row is tested by at least one test whose title starts with the id in brackets. The table is generated from `spec/requirements.json` by `npm run spec:index`.

<!-- requirements:start -->
| Id | Milestone | Requirement |
| --- | --- | --- |
| `INV-1` | 2 | A new instance holds nothing: no capabilities, no network, no other instance, no storage but its own. |
| `INV-2` | 2 | Authority arrives only as an object reference passed by the user or by a parent Gadget. |
| `INV-3` | 2 | The two halves of an instance talk over Cap'n Web RPC, and the worker's methods are the automation API. |
| `INV-4` | 2 | The owner can edit an instance's code; a Blueprint update merges into that copy and never overwrites it. |
| `INV-5` | 2 | Every capability can be narrowed, revoked and logged. |
| `INST-1` | 2 | Each instance has its own origin, gadget://<instance-id>. |
| `INST-2` | 2 | Each instance has its own storage partition; instances of one Blueprint share no storage. |
| `INST-3` | 2 | A Blueprint is content-hashed and copied on instantiation; editing an instance changes neither the Blueprint nor its siblings. |
| `INST-4` | 2 | Destroying an instance deletes its storage and revokes every grant it held. |
| `INST-5` | 2 | Only an instance's own processes can load its origin. |
| `RPC-1` | 2 | The halves of one instance share a direct port; the broker is not in that path. |
| `RPC-2` | 2 | Gatekeeper and cross-Gadget calls pass through the broker and are logged. |
| `RPC-3` | 2 | The kernel moves opaque messages and never parses the RPC protocol. |
| `RPC-4` | 2 | Local transports are unix sockets or pipes; the browser opens no listening TCP port. |
| `NET-1` | 2 | A no-network instance cannot fetch or use XMLHttpRequest. |
| `NET-2` | 2 | A no-network instance cannot open a WebSocket or WebTransport session. |
| `NET-3` | 2 | A no-network instance cannot load images, scripts, styles or fonts from the network. |
| `NET-4` | 2 | A no-network instance causes no DNS lookup, preconnect or prefetch. |
| `NET-5` | 2 | A no-network instance cannot gather WebRTC candidates or reach a STUN server. |
| `NET-6` | 2 | Opening an outbound link from an instance is a side effect that needs approval. |
| `NET-7` | 2 | A no-network instance cannot submit a form, send a beacon or ping a link target. |
| `NET-8` | 2 | The worker half of a no-network instance cannot fetch or open a socket. |
| `TRUST-1` | 3 | Approval prompts are drawn on a kernel surface that no shell or Gadget view can overlap. |
| `TRUST-2` | 3 | No capability can deliver input to the trusted surface. |
| `TRUST-3` | 3 | An edited shell cannot approve on the user's behalf. |
| `TRUST-4` | 4 | An in-use indicator shows while an instance holds a device and clears on revoke. |
| `TRUST-5` | 2 | The broker's code cannot be edited by a user or an agent. |
| `SHELL-1` | 3 | The shell is an instance; an edit to its code shows after reload. |
| `SHELL-2` | 3 | The recovery chord boots the signed default shell and keeps the edited copy. |
| `SHELL-3` | 3 | A web page is a legacy Gadget with unchanged web semantics. |
| `APPR-1` | 4 | An action that needs approval returns a simulated result and the caller keeps running. |
| `APPR-2` | 4 | Approving a batch applies queued actions in order; rejecting discards them. |
| `APPR-3` | 4 | Hardware writes are never simulated; they queue or pass according to the device's policy. |
| `GK-FILES-1` | 4 | A directory capability cannot reach outside its directory. |
| `GK-FILES-2` | 4 | File writes land in an overlay until approved. |
| `GK-FILES-3` | 4 | A directory capability can be narrowed to read-only. |
| `GK-DEV-1` | 4 | A serial port handed to one instance is invisible to every other instance. |
| `GK-DEV-2` | 4 | Device writes are logged, and revoking the grant closes the port. |
| `GK-TABS-1` | 1 | Each tab is a separate object; holding one gives no access to another. |
| `GK-TABS-2` | 1 | A tab capability can be narrowed to read-only. |
| `GK-TABS-3` | 4 | A tab capability can be narrowed to one site and stops working when the tab leaves it. |
| `GK-TABS-4` | 2 | The tabs Gatekeeper opens no remote debugging port. |
| `GK-NET-1` | 4 | A network capability reaches one host and no other. |
| `GK-NET-2` | 4 | Requests made through a network capability are logged per instance. |
| `EXT-1` | 5 | A Manifest V3 extension installs as a Blueprint, and its manifest permissions become capability requests. |
| `EXT-2` | 5 | The chrome.* shim provides tabs, scripting, storage, runtime, action and declarativeNetRequest. |
| `EXT-3` | 5 | Content scripts run only on pages that match and only with the injection capability. |
| `EXT-4` | 5 | A reference Manifest V3 extension runs unmodified. |
| `NEST-1` | 6 | A parent can give a child only a narrowed copy of what the parent holds. |
| `NEST-2` | 6 | Revoking a parent's capability revokes everything derived from it. |
| `NEST-3` | 6 | A nested browser is confined to its tab's rectangle. |
| `EXP-1` | 6 | The browser serves Cap'n Web on a local unix socket, and a client receives only the objects it was handed. |
| `EXP-2` | 6 | A view capability delivers frames and accepts input events. |
| `EXP-3` | 1 | The tabs object can be mounted as files. |
| `EXP-4` | 6 | A Cloudflare OS Blueprint imports without edits. |
| `AGENT-1` | 1 | An outside agent can edit an instance's code only when handed that instance's code capability. |
| `BUILD-1` | 2 | At most 25 patches touch Chromium outside //gadget. |
| `BUILD-2` | 2 | Build tiers meet their budgets: Gadget reload under 1 s, kernel rebuild under 1 min, pin bump under 20 min with a warm cache. |
| `PERF-1` | 2 | A call between the halves of one instance meets the intra-instance latency budget. |
| `PERF-2` | 2 | A brokered call meets the brokered latency budget. |
| `PERF-3` | 2 | Creating an instance's worker meets the cold-start budget. |
<!-- requirements:end -->
