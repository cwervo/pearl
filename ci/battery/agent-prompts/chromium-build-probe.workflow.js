export const meta = {
  name: 'pearl-chromium-build-probe',
  description: 'Continue the CI job that measures what a Chromium //content source build costs on a free runner, dry-run it locally, then review it',
  phases: [
    { title: 'Author', detail: 'finish spikes/chromium-build-probe (run.sh, ci-matrix.json) and dry-run the early stages locally' },
    { title: 'Review', detail: 'a sceptic checks the script survives a 6 hour runner and always uploads data' },
  ],
}

const AUTHOR = `
You are building ONE measurement spike for the Pearl project. The repo is at /home/user/pearl. Read README.md, SPEC.md (especially
"Fast-compile strategy", the BUILD requirements and "Milestones") and spikes/README.md (the deliverable contract and results.json
schema: READ IT FIRST). Two finished spikes show the house style: spikes/latency-variance and spikes/conformance.

Background. Pearl's long-term plan is a Chromium fork: a //content embedder (like content_shell) plus one overlay component,
//gadget, and at most 25 patches. The owner is deciding whether the prototype host should be Electron or gpui+CEF, and one input
is: what does it actually cost to reach "deep Chromium internals", which only a source build can reach? Nobody has measured that
for this project. Tonight a GitHub Actions job can run for up to 6 hours on a free runner (ubuntu-24.04, 4 cores, 15 GB RAM, about
88 GB free disk, more after deleting preinstalled toolchains, non-root with passwordless sudo, no proxy, no GPU). A full Chromium
build will NOT finish in that time on 4 cores. The job's purpose is to MEASURE and EXTRAPOLATE, and to always upload its data.

SPIKE: chromium-build-probe. Directory: /home/user/pearl/spikes/chromium-build-probe. Work only inside it.

RESUMING. An earlier attempt was cut off after about ten minutes. It left: overlay/ and patches/ (the //gadget overlay and the
patch), .work/dl/chromium-159.0.8154.58-lite.tar.xz (937 MB), .work/src (the tarball unpacked, 12 GB), .work/gitprobe (1.4 GB, a
shallow git experiment) and .work/logs/explore-*.{json,log} (what it learned about source methods). Inspect these first and
CONTINUE from them; do not download or unpack again. Delete .work/gitprobe once you have its numbers.

ECONOMY. You have a limited budget, spent mostly by large tool outputs. Send every command's output to a log file under
.work/logs and read only tails (| tail -n 40) or grep. Never cat a long log, a DEPS file or a generated file. Chromium's tree is
huge: never run find or grep -r over all of .work/src without a tight path and a head limit.

Write run.sh (plus helper scripts if useful) that on a runner does the following, recording wall time, disk use and peak RSS for
every stage into $OUT_DIR/results.json (schema in spikes/README.md; numbers in probes[].metrics, timings and sizes), appending a
line to $OUT_DIR/progress.jsonl after each stage and REWRITING results.json after each stage, so a killed job still leaves data:
 1. Free disk on the runner if needed (remove /usr/share/dotnet, /opt/ghc, /usr/local/lib/android, /opt/hostedtoolcache/CodeQL,
    docker images) and record what was gained. Skip when not on CI.
 2. Get Chromium source for a current stable milestone the cheapest way: knob CHROMIUM_SOURCE=tarball-lite|tarball|gclient, default
    the one most likely to work on a runner (the -lite tarball at commondatastorage.googleapis.com/chromium-browser-official/
    looks like it). Record bytes downloaded, bytes on disk and seconds.
 3. Toolchain and hooks (clang, sysroot, rust toolchain, node, gn: whatever the tarball lacks and how to fetch each), then gn gen
    with the SPEC's dev args (is_component_build=true, is_debug=false, dcheck_always_on=true, symbol_level=1, blink_symbol_level=0,
    v8_symbol_level=0) plus whatever is needed to build without Google-internal pieces. Record gn gen time.
 4. Step counts with no compiling: for the targets content_shell, headless_shell and chrome, the number of build steps (ninja -n,
    a siso dry run, or ninja -t commands | wc -l) and a breakdown by tool (cxx, rust, link, action). This says how much smaller a
    //content embedder is than //chrome.
 5. The overlay flow Pearl plans: copy overlay/gadget into the tree as //gadget, apply the patch in patches/ that makes
    content_shell depend on it, confirm gn gen accepts it and how many steps it adds (BUILD-1 counts patches outside //gadget).
 6. Time-boxed compile sample: build content_shell with all cores for BUILD_MINUTES (default chosen so the whole job ends by
    5 h 15 min including everything before it), logging steps completed against time every minute, then compute steps per minute,
    the extrapolated full-build wall time for content_shell on this runner, and how you corrected for early steps being cheaper
    than late ones (for example by weighting with .ninja_log durations). If the build happens to finish, measure the
    kernel-rebuild budget for real: touch the //gadget .cc, rebuild, time it (BUILD-2: budget 60 s), then a //content file.
 7. Cache viability: with a compiler cache (sccache or ccache; say which works with Chromium's clang flags), the cache size after
    the sample and the hit rate when the same objects are built again (knob COMPILER_CACHE). Note what the SPEC's Siso remote
    cache would need (a REAPI backend) without building one.
 8. Always finish cleanly: every stage has a timeout, the script traps errors, results.json exists from stage 2 onward, and the
    script exits 0 if at least stage 2 produced numbers.
Also write ci-matrix.json in the format ci/battery/plan.mjs reads (see its header comment; check with
node ci/battery/plan.mjs --only chromium-build-probe): two or three entries at most, each up to a 6 hour job (timeoutMinutes 345
is the maximum the runner step allows; your script must stop itself before that): the default, and the one or two variants you
judge most informative (a compiler cache, a different target, a different source method). The job will be run as
OUT_DIR=... ci/battery/run-spike.sh chromium-build-probe '<env json>' and its OUT_DIR uploaded whatever happens.

LOCAL DRY RUN. On this box (Ubuntu 24.04, root, 4 cores, 15 GB RAM, about 38 GB free disk SHARED with other agents who are
building Rust and running browsers right now, outbound HTTPS only through a proxy: chromium.googlesource.com,
commondatastorage.googleapis.com and storage.googleapis.com are worth trying; github.com clones of other repos are NOT reachable
(403; do not retry); never disable TLS verification, see /root/.ccr/README.md for CA settings) run the stages as far as you can
to prove the script works: toolchain and hooks, gn gen, the step counts, the overlay check, and a 10 minute compile sample with
-j2. HARD LIMITS locally: never let .work/ exceed 25 GB (check with du before and during; abort the stage and record it if it
would), at most 2 build jobs, and when you have your numbers DELETE the big directories from .work/ (src, out, dl) keeping only
small logs, because other agents need the disk. If a stage cannot run locally, record why; CI will be its first real run, so make
the script defensive: log loudly, never prompt, time out, keep going.

Deliverables as spikes/README.md says: run.sh, results/local.json (from the local dry run, stages that did not run marked
skipped), REPORT.md (at most 120 lines: what the dry run measured, what is unproven until CI runs it, and the numbers you expect
CI to produce), ci-matrix.json. results.json must pass: node spikes/validate-results.mjs <file>.
Do NOT run git add, commit, push, checkout, stash, reset or clean. Kill only processes you started, by PID. Today is 2026-12-11;
your memory of Chromium's build tooling may be out of date (siso has been replacing ninja/autoninja; check what the tree uses).
`

const RESULT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'partial', 'blocked'] },
    headline: { type: 'string' },
    source_method: { type: 'string' },
    measured_locally: { type: 'array', items: { type: 'string' }, description: 'Each stage that really ran locally, with its numbers.' },
    unproven_until_ci: { type: 'array', items: { type: 'string' } },
    expected_ci_duration_minutes: { type: 'integer' },
    blockers: { type: 'array', items: { type: 'string' } },
    work_dir_bytes_left_behind: { type: 'integer' },
  },
  required: ['status', 'headline', 'source_method', 'measured_locally', 'unproven_until_ci', 'expected_ci_duration_minutes', 'blockers', 'work_dir_bytes_left_behind'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    will_it_survive_ci: { type: 'string', enum: ['likely', 'uncertain', 'unlikely'] },
    defects_found: { type: 'array', items: { type: 'object', properties: { what: { type: 'string' }, severity: { type: 'string', enum: ['fatal', 'data-loss', 'wrong-number', 'minor'] }, fixed: { type: 'boolean' } }, required: ['what', 'severity', 'fixed'] } },
    fixes_made: { type: 'array', items: { type: 'string' } },
    remaining_risks: { type: 'array', items: { type: 'string' } },
    ci_matrix_valid: { type: 'boolean' },
    summary: { type: 'string' },
  },
  required: ['will_it_survive_ci', 'defects_found', 'fixes_made', 'remaining_risks', 'ci_matrix_valid', 'summary'],
}

phase('Author')
const result = await agent(AUTHOR, { label: 'author:chromium-build-probe', phase: 'Author', schema: RESULT_SCHEMA })
if (!result) return { result: null, review: null, error: 'author returned nothing (skipped, or stopped by a usage limit)' }

phase('Review')
const review = await agent(`
You are the sceptical reviewer of a CI measurement script for the Pearl project (repo /home/user/pearl; read spikes/README.md for
the contract and ci/battery/run-spike.sh and ci/battery/plan.mjs for how it will be run). The spike is
/home/user/pearl/spikes/chromium-build-probe. It will run unattended tonight for up to 6 hours on a free GitHub Actions
ubuntu-24.04 runner (4 cores, 15 GB RAM, about 88 GB free disk, non-root with passwordless sudo, no proxy, no display) to measure
what a Chromium //content source build costs. Its first real run IS the overnight run: if it dies in minute 5, or runs 6 hours
and uploads nothing, the night is wasted. Its author reported:

${JSON.stringify(result, null, 1)}

Assume the script is broken until you have shown otherwise. You have a limited budget, spent mostly by large tool outputs: send
output to log files and read tails or grep; never cat long logs; never search the whole Chromium tree.
1. Read run.sh, helpers, ci-matrix.json, REPORT.md, results/local.json. Run "bash -n" and shellcheck (apt-get install shellcheck)
   on every script and fix real findings.
2. Walk every stage as the runner would execute it and look for: commands that prompt or hang; missing sudo or apt packages; paths
   that assume root, /home/user or the local proxy; files that exist only here (an existing .work/); a stage whose failure aborts
   the script before results.json is written; timeouts that add up to more than the limit (the runner stops the step at the
   entry's timeoutMinutes, 345 at most, and only the artifact upload runs after that, so the script must stop compiling early
   enough to write its results itself); disk exhaustion (source + out dir against free space); memory exhaustion at link time on
   15 GB; progress data only written at the end; an extrapolation that divides by zero or reports a rate from an empty sample;
   step counting that itself takes an hour; anything that depends on being re-run.
3. Check the facts the script depends on against the live sources you can reach from here (chromium.googlesource.com and
   commondatastorage.googleapis.com; github.com clones are not reachable): does the tarball URL exist for the version chosen, do
   the gn args parse, are the tool names right for the current tree, does the overlay patch apply. Re-run locally any cheap stage
   you can to confirm (limits: never more than 25 GB under .work/, at most 2 build jobs, delete large directories when done).
4. Check node ci/battery/plan.mjs --only chromium-build-probe accepts the matrix and that each entry is worth six runner-hours.
5. FIX what you find, in place, and list each fix. Refresh results/local.json only if you re-ran stages. Before you finish make
   sure .work/ holds no more than 1 GB.
Rules: work only inside spikes/chromium-build-probe (plus apt installs). Do NOT run git add/commit/push/checkout/stash/reset/clean.
Kill only processes you started, by PID. Never disable TLS verification.
`, { label: 'review:chromium-build-probe', phase: 'Review', schema: REVIEW_SCHEMA })

return { result, review }
