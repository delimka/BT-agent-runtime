---
id: V002
status: planned
depends_on: [V001]
---
# V002: Check executor

Owner: BT-agent-runtime.

Work:
- Run validated argument lists with explicit cwd, timeout and output limits; do not build shell strings.
- Record command, exit code, duration and bounded diagnostics independently of the agent's claims.
- Stop only owned check processes on timeout/cancellation. Preserve useful failure output privately.

Done when success, nonzero exit, missing executable, timeout and cancellation have distinct outcomes.
Keep execution in `agent_handoff/verification/executor.py`; use existing process ownership rules.
