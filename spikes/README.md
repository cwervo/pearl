# Spikes

Throwaway experiments that answer one question each with measured evidence. They decide which host Pearl's prototype runs on and what the fork would cost. Nothing here is product code.

Each spike is a directory with:

- `run.sh`: the single entry point. It installs what it needs, builds, runs every probe and writes `$OUT_DIR/results.json` and `$OUT_DIR/summary.md` (`OUT_DIR` defaults to `./out`). It exits 0 when the probes ran, whatever their outcomes, and non-zero only when the spike could not run. Variants are chosen with environment variables documented at the top of the script, so CI can run a matrix.
- `results/local.json`: the results of the last local run, kept in git as a record.
- `REPORT.md`: what was tried, what worked, the exact blockers and the numbers.

## results.json

Checked by `node spikes/validate-results.mjs <file>`.

```
{
  "spike": "electron-host",
  "variant": { "ELECTRON_VERSION": "39.2.1" },        the knobs in effect for this run
  "env": { "ci": false, "os": "Ubuntu 24.04", "cpus": 4, "memGb": 15, "gpu": "lavapipe" },
  "versions": { "electron": "39.2.1", "chromium": "142.0.0.0" },
  "startedAt": "2026-12-11T10:00:00Z",
  "durationSeconds": 312,
  "probes": [ {
    "id": "net-fetch/webrequest-cancel",              unique within the file
    "requirement": "NET-1",                           an id from spec/requirements.json, or null
    "topic": "network",                               isolation network rpc render input build dns dom internals hostability size other
    "question": "Does cancelling in webRequest stop fetch from reaching the sink?",
    "outcome": "pass",                                pass fail partial unverifiable skipped error
    "control": "ok",                                  ok failed n/a
    "effort": "host-code",                            builtin config host-code engine-patch impossible n/a
    "runtime_swappable": true,                        true false null
    "evidence": "0 hits in 500 ms; control session produced 1 hit",
    "metrics": { "hits": 0 }
  } ],
  "timings": { "buildColdSeconds": 412 },
  "sizes": { "installBytes": 262000000 },
  "notes": [ "free text" ]
}
```

Rules for probes:

- Phrase the question so that `pass` is good for Pearl: the host can do what the spec needs.
- A probe that claims something is blocked, denied or isolated needs a positive control: the same attempt succeeding where it should. Without a working control the outcome is `unverifiable`, not `pass`. Network probes use the sinks in `test/harness/sinks.mjs`.
- `effort` says what it took: `builtin` (a public API of the host), `config` (a flag or switch), `host-code` (our own code in the host, no engine rebuild), `engine-patch` (needs a Chromium rebuild), `impossible`.
- `runtime_swappable` says whether runtime-loaded Gadget code could implement or replace the behaviour without recompiling the host.
- Outcomes come from the code that ran. Nothing is written by hand.
