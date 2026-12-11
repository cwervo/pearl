export const meta = {
  name: 'pearl-sidecar-spikes',
  description: 'Host-independent spikes for Pearl: workerd as the worker half at scale, and mounting tabs with FUSE; each verified by a sceptic',
  phases: [
    { title: 'Spike', detail: 'workerd-sidecar and fuse-mount' },
    { title: 'Verify', detail: 'a sceptic re-runs each spike and repairs probes' },
  ],
}

const COMMON = `
You are running ONE engineering spike for the Pearl project. The repo is at /home/user/pearl. Read README.md, SPEC.md,
spikes/README.md (the deliverable contract and results.json schema, READ IT FIRST), test/harness/driver.d.ts and the
conformance tests in test/spec/*.test.mjs before you start. Two finished spikes show the house style and are worth one look:
spikes/latency-variance and spikes/conformance (run.sh, run.mjs, ci-matrix.json).

Background. Pearl is a browser in which every app, every tab and the browser's own shell is a "Gadget": a web document (UI half)
plus a workerd worker (server half) plus a table of capabilities handed to that one instance. The owner is choosing the prototype
host (Electron, or a Rust host with gpui and CEF). Your spike is about a part that is the SAME under either host, so its results
feed the plan whichever is chosen. The same spike will run as a matrix on GitHub Actions overnight. Your job is MEASURED,
REPRODUCIBLE EVIDENCE. A negative result with the exact blocker is as valuable as a success. Do not make a result look better
than it is.

Hard rules.
- Work ONLY inside your spike directory (given below). Do not edit anything else in the repo. apt-get installs are fine (root).
- Do NOT run git add, commit, push, checkout, stash, reset or clean. Other agents are working in sibling directories right now.
- Downloads, caches and build products go under .work/, target/ or node_modules/ inside your directory (git-ignored). The repo's
  own node_modules (capnweb, workerd, ws) is already installed at /home/user/pearl/node_modules and may be used read-only;
  run.sh should run "npm install" at the repo root when it is missing, as spikes/latency-variance/run.sh does.
- Deliverables, exactly as spikes/README.md describes: run.sh (single entry point, idempotent, non-interactive, env-var knobs
  documented at the top, writes $OUT_DIR/results.json and $OUT_DIR/summary.md), results/local.json (copy of results.json from your
  final local run), REPORT.md (at most 120 lines), and ci-matrix.json in the format ci/battery/plan.mjs reads (see its header
  comment): the set of variants worth running overnight on CI, with repeats where variance matters. results.json must pass
  node spikes/validate-results.mjs <file>; use --md for summary.md. Check your matrix with: node ci/battery/plan.mjs --only <spike>
  and a full variant with: ci/battery/run-spike.sh <spike> '<env json>' (set OUT_DIR to a directory under your .work/).
- run.sh must work in BOTH places: this box (Ubuntu 24.04, root, 4 cores, 15 GB, outbound HTTPS only through a proxy) and a stock
  GitHub Actions ubuntu-24.04 or ubuntu-22.04 runner (non-root with passwordless sudo, 4 cores, 15 GB, no proxy, fusermount3
  preinstalled, /dev/fuse present, Node 22 set up by the workflow, Rust stable preinstalled). Use sudo only when not root. Set
  env.ci from the CI environment variable.
- Every probe that claims something is blocked, denied, isolated or absent needs a POSITIVE CONTROL: the same attempt succeeding
  where it should. If the control cannot be made to work the outcome is "unverifiable". Network probes use test/harness/sinks.mjs.
- Outcomes come from the code that ran. Never hand-write an outcome.
- Tag probes with requirement ids from spec/requirements.json where they correspond, and lift snippets from test/spec verbatim.
- The machine is shared with heavy builds: at most 2 parallel build jobs; note that local timings are noisy.
- Network here: crates.io, registry.npmjs.org, archive.ubuntu.com and raw.githubusercontent.com are reachable; github.com clones
  and archives of other repositories are NOT (403; do not retry). Never disable TLS verification; see /root/.ccr/README.md.
- Time-box: after three genuinely different failed attempts at one sub-question, record the exact error and move on.
- Stop every process you started, by PID. Never killall/pkill by name (other agents run node, cargo, workerd, Xvfb too). Use
  unique socket and temp paths (include your PID), not fixed ones such as /tmp/pearl.
- Today is 2026-12-11. Read the installed package sources and typings rather than trusting memory of an API.
`

const SPIKES = {
  'workerd-sidecar': {
    dir: 'spikes/workerd-sidecar',
    prompt: `
SPIKE: workerd-sidecar. Directory: /home/user/pearl/spikes/workerd-sidecar
Question: SPEC.md makes a prebuilt workerd process the first runtime for every Gadget's worker half, and lists "sidecar cost" and
"the server-half runtime is unsettled upstream" as risks to review. Measure them. bench/ (config.capnp, wd-main.js, wd-gadget.js,
bench.mjs) already loads dynamic workers through a workerLoader binding with globalOutbound null: start from it (copy, do not
edit). workerd is at node_modules/.bin/workerd (version 2026-12-09); its config schema is node_modules/workerd/workerd.capnp.

Probes:
- NET-8 (lift both snippets from test/spec/30-network-hardening.test.mjs): a dynamic worker with no network cannot fetch() a sink
  and cannot open a raw socket (cloudflare:sockets connect) to the TCP sink. Positive controls: the same code in a worker that IS
  given an outbound reaches both sinks. Also try the other exits a worker has: fetch to a service binding it was not given,
  WebSocket client, DNS-over-HTTPS style requests, dynamic import of a URL, a nested loader.
- GK-NET-1 shape: can the host hand one worker an outbound that reaches exactly one host:port and nothing else (a Fetcher or
  service binding wrapping a filter), including refusing redirects and absolute URLs to other hosts? Control included.
- INST-2 (worker storage): what storage can a dynamic worker have that is private to one instance and survives a reload of its
  code: Durable Object storage or facets through the loader, a KV or disk binding per instance, or only what the host proxies in?
  Demonstrate the probe Gadget's bump() counter (test/fixtures/blueprints/probe/worker.js) per instance, isolated between two
  instances of the same code, and deleted when the instance is destroyed (INST-4). Say what happens across a workerd restart.
- INV-4 and the Gadget reload budget (budgets.json gadgetReloadSeconds = 1): time from "new source text for instance X" to "next
  call answered by the new code", with storage intact. p50 and p99 over many reloads.
- Half.run feasibility: the test driver runs a serialized function inside the worker half (driver.d.ts Half.run). Can a dynamic
  worker evaluate source text at run time (eval, new Function, the unsafeEval binding, or loading a fresh one-shot module through
  the loader)? Which works, and what is the per-call cost?
- RPC-4: with only a unix socket configured, does workerd listen on any TCP port (check /proc/net/tcp and the process's sockets)?
- Scale (the sidecar cost): load N = 1, 10, 100, 300, 1000 distinct dynamic workers (knob MAX_WORKERS) each running the probe
  Gadget's worker, and at each N record workerd RSS and PSS, cold start p50/p99 of the next new worker, call latency p50/p99 on a
  warm one, and CPU when idle. Does workerd evict idle isolates, and if so what does a call to an evicted one cost? Report bytes
  per idle instance and the N at which a 15 GB machine would run out.
- Crash containment: a worker that throws, loops forever (CPU limit?), or allocates without bound (memory limit?): does it take
  down the workerd process, that is every other Gadget, or only itself? What limits does the loader API offer per worker?
- One process per instance instead: start a separate workerd per Gadget (knob), and compare RSS and cold start with the shared one.
- Upstream status: from the installed package (README, changelog, typings, capnp schema comments) record what is marked
  experimental or unstable among the features used (workerLoader needs --experimental?), since the plan depends on them.
`,
  },
  'fuse-mount': {
    dir: 'spikes/fuse-mount',
    prompt: `
SPIKE: fuse-mount. Directory: /home/user/pearl/spikes/fuse-mount
Question: requirement EXP-3 (milestone 1) says the tabs object can be mounted as files: the test in
test/spec/80-nesting-export-agent.test.mjs opens a tab titled "mounted", mounts tabs at a temp directory and reads
<dir>/<tab>/title.txt. SPEC.md calls this TabFS: an OUTSIDE program holding the tabs object and mounting it with FUSE. Which
stack can do this today, on a developer machine and on a free CI runner, and what does it cost? /dev/fuse exists on this box and
on GitHub runners; fusermount3 is preinstalled on runners and not here (apt-get install fuse3).

Build the smallest tabs filesystem (a fixed in-memory list of tabs, each a directory with title.txt, url.txt and a writable
eval.js whose write is recorded) in each stack that is plausible, as separate variants behind a knob (FUSE_STACK):
- Rust with the "fuser" crate (check the current version and whether it needs libfuse headers or is pure Rust);
- Node: whatever FUSE binding is maintained and installs on Node 22 today (fuse-native, @cocalc/fuse-native, node-fuse-bindings,
  fusejs, a WASI or N-API one: find out from the npm registry which still build), or record that none does;
- no FUSE at all as a fallback: a 9p or NFS-loopback or a plain synchronised directory, only if cheap, to say what the alternative is.
Probes per stack: does it build and install (time, native toolchain needed), does a mount by a non-root user work (fusermount3,
user_allow_other, inside a container, on the runner), EXP-3 itself (readdir lists the tabs and title.txt reads "mounted", lifted
from the test), a write to eval.js reaches the handler, latency of stat/read/readdir (p50, p99 over a few thousand calls), a
directory listing staying correct while tabs are added and removed, clean unmount, and what happens to the mount when the serving
process is killed (stale mount? does a later run recover?). Also answer: must the mount be served from the host process, or can an
outside program do it over the unix socket as the SPEC intends, and does either host choice (Electron main process in Node, or a
Rust host) change the answer?
`,
  },
}

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    spike: { type: 'string' },
    status: { type: 'string', enum: ['completed', 'partial', 'blocked'] },
    headline: { type: 'string' },
    run_sh_works_locally: { type: 'boolean' },
    probe_counts: { type: 'object', properties: { pass: { type: 'integer' }, fail: { type: 'integer' }, partial: { type: 'integer' }, unverifiable: { type: 'integer' }, skipped: { type: 'integer' }, error: { type: 'integer' } }, required: ['pass', 'fail'] },
    key_findings: { type: 'array', items: { type: 'string' } },
    blockers: { type: 'array', items: { type: 'string' } },
    surprises: { type: 'array', items: { type: 'string' } },
    ci_notes: { type: 'string' },
  },
  required: ['spike', 'status', 'headline', 'run_sh_works_locally', 'probe_counts', 'key_findings', 'blockers', 'ci_notes'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    spike: { type: 'string' },
    run_sh_exit_code: { type: 'integer' },
    results_valid: { type: 'boolean' },
    ci_matrix_valid: { type: 'boolean' },
    claims: { type: 'array', items: { type: 'object', properties: { claim: { type: 'string' }, verdict: { type: 'string', enum: ['confirmed', 'refuted', 'weakened', 'unverifiable', 'fixed'] }, note: { type: 'string' } }, required: ['claim', 'verdict', 'note'] } },
    vacuous_or_broken_probes: { type: 'array', items: { type: 'string' } },
    fixes_made: { type: 'array', items: { type: 'string' } },
    remaining_issues: { type: 'array', items: { type: 'string' } },
    ci_readiness: { type: 'string' },
    trust: { type: 'string', enum: ['high', 'medium', 'low'] },
    corrected_headline: { type: 'string' },
    final_probe_counts: { type: 'object', properties: { pass: { type: 'integer' }, fail: { type: 'integer' }, partial: { type: 'integer' }, unverifiable: { type: 'integer' }, skipped: { type: 'integer' }, error: { type: 'integer' } }, required: ['pass', 'fail'] },
  },
  required: ['spike', 'run_sh_exit_code', 'results_valid', 'ci_matrix_valid', 'claims', 'vacuous_or_broken_probes', 'fixes_made', 'remaining_issues', 'ci_readiness', 'trust', 'corrected_headline', 'final_probe_counts'],
}

const verifyPrompt = (key, r) => `
You are the sceptical verifier of one spike for the Pearl project (repo /home/user/pearl). Read spikes/README.md first (the
contract), then SPEC.md and the tests in test/spec that the probes cite. The spike is in /home/user/pearl/${SPIKES[key].dir}.
Its author reported this:

${JSON.stringify(r, null, 1)}

Project decisions and an overnight CI run will rest on these results, so ASSUME THEY ARE WRONG until you have reproduced them.
1. Read run.sh, every probe's code, REPORT.md, ci-matrix.json and results/local.json. Run the default variant yourself the way CI
   will: OUT_DIR=<fresh dir under ${SPIKES[key].dir}/.work/> /home/user/pearl/ci/battery/run-spike.sh ${key} '{}' (reuse existing
   build products), and compare with results/local.json. Check the matrix with: node ci/battery/plan.mjs --only ${key}
2. Hunt for: probes that pass vacuously (the attempt never ran, threw early, timed out, or differs from the test it claims to
   mirror); missing or fake positive controls; outcomes hardcoded or inferred rather than measured; timings that measure the wrong
   thing; claims in REPORT.md that results.json does not support; processes or mounts left behind; fixed paths that two
   concurrent runs would fight over; anything written outside the spike directory.
3. For the three to six claims that matter most, test them independently in a different way from the author (a different snippet
   or observation point: strace, /proc, ss, a second client) and give a verdict each.
4. REPAIR what you find: fix broken or vacuous probes, add missing controls, correct outcomes by re-running, correct REPORT.md,
   refresh results/local.json from a final clean run, and list every fix. Do not delete an inconvenient probe.
5. CI readiness: read run.sh as a non-root user with passwordless sudo on a stock GitHub Actions ubuntu-24.04 runner (and
   ubuntu-22.04 if the matrix uses it) with no proxy. Fix what would break (missing sudo, hardcoded /root or /home/user paths,
   reliance on the local proxy, missing apt packages). Every matrix entry must finish inside its timeoutMinutes; an entry that
   varies nothing useful should go, and where run-to-run variance matters there should be repeats.
Rules: work only inside ${SPIKES[key].dir} (plus apt installs). Do NOT run git add/commit/push/checkout/stash/reset/clean. At most 2
parallel build jobs. Kill only processes you started, by PID. Never disable TLS verification.
"trust" is your confidence that results/local.json now tells the truth.
`

phase('Spike')
const results = await pipeline(
  Object.keys(SPIKES),
  key => agent(COMMON + SPIKES[key].prompt, { label: `spike:${key}`, phase: 'Spike', schema: RESULT_SCHEMA }),
  (r, key) => agent(verifyPrompt(key, r), { label: `verify:${key}`, phase: 'Verify', schema: VERDICT_SCHEMA })
    .then(v => ({ key, result: r, verdict: v }), e => ({ key, result: r, verdict: null, error: String(e && e.message || e) })),
)
return results
