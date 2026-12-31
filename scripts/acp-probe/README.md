# ACP feasibility probe

Node built-ins only; no dependency, install, configuration write, or repository git write.
Run from the repository root on this Windows installation:

```text
node --test scripts/acp-probe/probe.test.mjs
node scripts/acp-probe/probe.mjs copilot --full
node scripts/acp-probe/probe.mjs gemini
```

The default invocation initializes and attempts a session only. `--full` spends model
usage and exercises tools, permissions, cancellation and supported session load.
`--supplemental` runs a short additional command/cancellation scenario; `--single`
runs only the fixture command. These are manual feasibility tools, not an app connector.
They resolve the installed npm launchers at this PC's conventional Windows location.
They use the CLI's default model and never call authenticate. Stop after a failed
session creation; the presence of advertised authMethods alone does not prove logout.

Each run creates its own fresh repository below the OS temp directory and removes it
in finally. Git init/add occur only in that disposable repository, never this worktree.
The probe records ACP event types, permission option kinds and decisions, fixture file
checks, usage counters, timings, and settings metadata changes. It does not save raw
protocol frames, command bodies, environment values, credential contents, or thought
text. Settings metadata covers the agent home folder recursively, without opening
files; changes during the observation interval are not definitive process attribution.

Client filesystem methods reject paths outside the session directory. The advertised
terminal implementation accepts only fixture/timer operations. Agents may bypass these
methods and use their own filesystem and process tools: this probe is not a sandbox.
Permission grants are allow_once only. No allow_always, yolo, or allow-all mode is set.

Limitations: process measurements identify descendants, not their task role; cancellation
does not prove every remaining child is a leaked tool. Session load replay is counted,
but the continued prompt does not test recall. Model selection is tested only if a
model selector is actually advertised. A timed-out request is not evidence of a stopped
turn. Raw model text is intentionally discarded. The first recorded
runs used a fixture that did not accept CRLF; the
reusable fixture now accepts LF and CRLF.

Copilot auto-updates are disabled using its documented launch flag and child-process
environment option. Gemini has no self-update switch in --help; inspected installed
code places its update-notifier in the interactive UI path rather than ACP. No settings
were changed to disable updates. The CLI itself can still write session/cache/auth
metadata; see evidence and the report.
