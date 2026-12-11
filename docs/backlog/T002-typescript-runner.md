---
id: T002
status: in_progress
depends_on: [T001]
---
# T002: TypeScript runner

Owner: BT-agent-runtime.

Work:
- Port `agent_handoff` (CLI, application, providers, processes, state, quota, events) to `src/runner/`.
- Keep every flag, exit code, status rule, checkpoint format, permission check and quota behavior.
- Rewrite the fake provider CLI in JavaScript and port the runner tests to `node:test`.

Done when each Python runner test has a TypeScript counterpart that passes on Windows and Linux.
