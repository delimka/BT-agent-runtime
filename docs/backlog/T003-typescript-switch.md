---
id: T003
status: done
depends_on: [T002]
---
# T003: Switch entry points and remove Python

Owner: BT-agent-runtime; BT Labs adopts it afterwards.

Work:
- Point `scripts/run_task.ps1` and SKILL.md at the Node entry point with the same options.
- Repeat the fault-restoration run against the TypeScript code; update CI to Node on Windows and Linux.
- Remove the Python packages and tests; update README, runner reference and copy instructions.
- BT Labs: teach the sync script the new file layout, adopt the commit and rerun the V007 studio cases.

Done when no Python is needed to install, run or test the runtime and BT Labs runs on the new commit.

Status 2026-12-11, runtime side: `scripts/run_task.ps1` checks for Node.js 22.18+ and starts `src/run-task.ts` with
the same parameters (a `-DryRun` against a scratch workspace and the installed CLIs printed both provider
commands). SKILL.md, the runner reference and README describe the Node layout; the Python packages, entry point,
fixtures and tests are removed; CI runs only Node 22.18 and 24 on Windows and Ubuntu.

Fault restoration against the TypeScript code (Windows 11, Node 24.19.0): 27 deliberate faults, applied one at a
time to a copy of the repository: the 17 Phase 1 faults from V006 and its review, plus 10 runner faults (an
ordinary failure switching providers, an agent's gate overwritten, an API key variable or API login accepted,
an unlisted permission mode accepted, the grace period not enforced, a non-exclusive lock, an unignored handoff
accepted, a task escaping the workspace, transcript text counted as quota). The first run caught 25 of 27; the
unmodified copy passed. The two survivors were test gaps: the layer test missed a bare `import '...'`, and no
test had agent text mentioning a limit after the terminal failure. Both tests were strengthened; rerun, both
faults fail their tests and the baseline passes. 103 tests (2 platform skips) pass locally; CI run 48810704445
(commit 659094a) passed on Node 22.18 and 24, Windows and Ubuntu.

BT Labs adopted 659094a in commit 75266e6. Its sync script selects `src/`, `test/` and `package.json` and still
recognizes the old Python layout so `--update` could delete it; the sync script itself is BT Labs tooling and
remains Python. The snapshot suite passed 103 tests (2 platform skips) on Windows / Node 24.19.0 and in BT Labs
CI (Windows / Node 22.18, Ubuntu / Node 24). The V007 studio cases, rerun on the real app checks with fake
providers, gave the same results as on the Python runtime, and `run-task.ps1 -DryRun` behaved as before.
