# Ideas: Pearl as the place agents work

As of 2026-12-11. Proposals, not spec. Each idea names the requirements it would add or change, so it can move into SPEC.md and `spec/requirements.json` once it has a test.

## What tldraw learned

tldraw's write-up of their MCP server ([Building the tldraw MCP changed how we think about the browser](https://tldraw.dev/blog/building-the-tldraw-mcp-changed-how-we-think-about-the-browser), 2026-12-10) is a field report on the problem Pearl is built around. In six months they tried four places for the browser their editor needs:

1. An MCP Apps widget in the chat: ephemeral, and it could not reach the user's files.
2. A widget outside the thread: better, but the host still supplied the browser.
3. A server-side browser (Cloudflare Browser Run) as a "collaborator on the document": fine for reading and screenshots, but too slow for repeated edits.
4. The user's own open tab: low enough latency for read-write.

Option 4 needed two pieces of plumbing:

- A relay from the agent to the tab (their MCP server plus their sync server).
- A sync-server change so a background tab accepts edits, since edits had assumed focus and animation frames.

What they still want is an editor that measures text and renders images without a browser.

That is three points for Pearl:

- **The user's running browser is the best agent runtime.** It has the rendering, the live document and the user's context.
- **Every app currently builds its own bridge into its own tab.** That bridge is exactly what Pearl's kernel already is.
- **"Needs a browser" should be a capability, not a deployment decision.**

## 1. Every Gadget is an MCP server, with no vendor relay

INV-3 already says a Gadget's worker methods are its automation API, and EXP-1 serves objects on a local socket. Pearl could speak MCP on that socket and expose each handed object as tools: worker methods, tab methods, files.

- **No relay or token.** An agent reaches a live instance through a capability the user handed it, not through the app vendor's server or a sync service.
- **Grants become tool lists.** Narrowing and revoking (INV-5) change what the agent sees.
- **Any Gadget gets an MCP surface for free.** Writing `export class Api` is enough.

Proposed: `AGENT-2` the socket speaks MCP, and a client sees exactly the tools of the objects it was handed. `AGENT-3` a call through MCP is logged against the agent, as AGENT-1 does for code edits.

## 2. Remote agents reach the local browser through one revocable door

Hosted agents (Claude, ChatGPT, Codex) cannot dial a unix socket. A per-grant remote endpoint would let them in without a listening port (RPC-4 holds):

- The kernel holds an outbound tunnel, for example a Cloudflare Worker relaying Cap'n Web or MCP.
- The URL carries one grant; revoking the grant kills the URL.

This is tldraw's architecture as a generic browser feature: any app, any agent, the user's own tab, and no app-specific server.

Proposed: `EXP-5` a remote endpoint carries exactly one grant and stops working on revoke.

## 3. Background instances stay live for agents

tldraw's focus bug is a whole class: throttled timers, no `requestAnimationFrame`, frozen and discarded tabs. Pearl owns scheduling, so it can make "agent-live" a per-instance state:

- An instance holding an active agent grant is never throttled or discarded.
- It renders offscreen at a low rate, or only when someone holds a view object (EXP-2).
- The trusted surface shows an "agent working in this tab" indicator, next to the device indicators of TRUST-4.

Proposed: `AGENT-4` an instance with an active agent grant runs timers and animation frames at full rate while hidden. `TRUST-6` the kernel shows which instances an agent is acting in, and no Gadget can draw or suppress that indicator.

## 4. "A browser" as a capability for workers and agents

tldraw wants measurement and rendering without a browser. In Pearl the worker half has no DOM, and neither does an agent. A layout Gatekeeper fills that gap: `measureText(font, text)`, `layout(html, css)`, `render(html | view) -> image`, `snapshot(view)`. It is backed by a hidden, network-less renderer the kernel owns.

- The same Gadget code runs headless in the cloud and live on the desktop.
- "Needs a browser" stops deciding where an app can run.

Proposed: `GK-LAYOUT-1` a worker can measure text and render an HTML fragment to pixels with no network and no visible tab.

## 5. One instance, many surfaces

tldraw's route went from an in-chat widget, to a standalone home, to a user tab. In Pearl these are one instance shown three ways:

- A view object embedded in a chat Gadget (MCP Apps style).
- The same instance opened as a tab.
- The same instance served headless to an agent.

All three share state and history (NEST-3 confinement, EXP-2 views). An MCP App's HTML widget is a client half that has not met its worker half yet. Pearl could run MCP Apps unmodified as Gadgets, giving them persistence and the user's files through capabilities rather than ambient access.

Proposed: `EXP-6` an MCP Apps widget runs as a Gadget, and the same instance can be shown inside another Gadget and as a tab at once.

## 6. Agent edits are proposals by default

APPR already simulates side effects and queues them for approval. Applied to documents:

- An agent writing to a canvas, a file or a form produces an overlay the user sees in place: ghost shapes, a diff, a pending form fill.
- The user accepts or rejects in one batch on the trusted surface.

This is tldraw's "collaborator on the document" with an undo boundary the app does not have to build.

Proposed: `APPR-4` writes through an agent grant land in an overlay rendered in the instance, and apply only on approval.

## 7. The instance goes where the work is

The tldraw trade-off was latency (user's tab) against availability (server browser). Gadgets are Cloudflare OS-compatible Blueprints (EXP-4), so one instance could move:

- It runs locally while the user has it open.
- It hands off to a workerd or Browser Run copy in the cloud when the laptop sleeps.
- Its storage syncs back when the user returns.

The agent holds the same capability throughout; only the latency changes. This makes the open question in SPEC.md (workerd sidecar or in-tree worker) also a portability question.

Proposed: `INST-6` an instance can be suspended locally and resumed elsewhere with its storage and grants intact.

## 8. Presence the page cannot fake

The kernel draws agent cursors, selections and "typing" marks on the trusted surface from the capability log, not from page code. A Gadget can neither impersonate an agent nor hide one. Attribution per agent comes from AGENT-1's log.

## What to measure next

These fit the battery that is already running (see `spikes/`):

- **Background liveness.** Electron (`backgroundThrottling: false`, offscreen) and CEF offscreen: timer and animation-frame rates for a hidden instance, and edit latency into a hidden tab compared with a focused one. This is tldraw's bug, measured per host.
- **Hop costs.** One MCP tool call over the unix socket to a Gadget worker method, against the Cap'n Web numbers in `bench/`; and the same through a Cloudflare Worker relay.
- **Headless layout.** `measureText` and render-to-image latency from a worker through a hidden network-less renderer, on each host.
- **A real canvas Gadget as a fixture.** tldraw's SDK is a good candidate to check its licence first. It would exercise text measurement, background edits and agent proposals with a demanding real app.
