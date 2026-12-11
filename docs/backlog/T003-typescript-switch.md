---
id: T003
status: planned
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
