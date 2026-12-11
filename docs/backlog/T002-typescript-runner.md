---
id: T002
status: done
depends_on: [T001]
---
# T002: TypeScript runner

Owner: BT-agent-runtime.

Work:
- Port `agent_handoff` (CLI, application, providers, processes, state, quota, events) to `src/runner/`.
- Keep every flag, exit code, status rule, checkpoint format, permission check and quota behavior.
- Rewrite the fake provider CLI in JavaScript and port the runner tests to `node:test`.

Done when each Python runner test has a TypeScript counterpart that passes on Windows and Linux.

Status 2026-12-11: implemented in `src/runner/` with the entry point `src/run-task.ts`. 76 runner and gate tests
(60 + 16, one per Python test) pass on Windows / Node 24.19.0 alongside the 26 T001 tests (102 in all, 2 platform
skips). Against BT Labs' installed CLIs, `--doctor` gave the same result and `--dry-run` the same output as the Python
runner (only Windows line endings differ). CI run 48805088540 (commit 59bac54): 102 tests passed on Node 22.18 and
24, Windows and Ubuntu; Windows skipped only the POSIX signal test, Ubuntu only the 4 Windows-only tests. The
first CI run failed the locked-file test on Windows / Node 24: PowerShell's Start-Sleep loaded slowly and held the
lock past the retry window; the test now holds it with .NET calls only.

Deliberate differences from the Python runner:
- A provider CLI given as `.js`, `.mjs` or `.cjs` runs with this Node.js; `.py` CLIs are no longer started with
  Python. npm `.cmd` shims still run through their `.ps1` companion and PowerShell.
- A provider process that fails, times out or is interrupted now also prints why (`claude: interrupted: ...`).
- Percentages in quota reasons round half away from zero (`88.5%` becomes `89%`); Python rounded half to even.
- Ctrl-C is an AbortSignal: the provider tree or running check is stopped, the task is blocked and the runner
  exits with 130. Neither implementation has an automated Ctrl-C test; this path is reviewed, not tested.
