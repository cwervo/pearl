# Spike prompts

The scripts that drove the spike agents in the first session, kept so the next session can reuse their prompts instead of rewriting them. Each one is a Claude Code Workflow script:

- `host-spikes.workflow.js`: the seven host spikes (electron-host, electron-ext, cef-host, cef-ext, gpui-headless, gpui-cef-composite, gpui-web-hotreload). Each spike is followed by a sceptical verifier.
- `chromium-build-probe.workflow.js`: the Chromium //content build measurement, with a reviewer.
- `sidecar-spikes.workflow.js`: workerd-sidecar and fuse-mount, two spikes that are the same under either host.

They hardcode the checkout path `/home/user/pearl` and some facts about that container: it ran as root, used a proxy and could not reach github.com. Adjust both before reuse.

Two lessons from that session:

- Running two agents at a time on large prompts used up a 5-hour usage limit in about 45 minutes, twice. Run one spike at a time and keep tool output small.
- A subagent could not write `REPORT.md`, because the harness refuses report files from subagents. Have the agent return the report text and write the file from the main session.
