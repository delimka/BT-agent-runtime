---
id: V002
status: in_review
depends_on: [V001]
---
# V002: Check executor

Owner: BT-agent-runtime.

Work:
- Run validated argument lists with explicit cwd, timeout and output limits; do not build shell strings.
- Record command, exit code, duration and bounded diagnostics independently of the agent's claims.
- Stop only owned check processes on timeout/cancellation. Preserve useful failure output privately.

Done when success, nonzero exit, missing executable, timeout and cancellation have distinct outcomes.
Keep execution in `scripts/verification/executor.py`; use existing process ownership rules.

Status 2026-12-11: Implemented in `scripts/verification/executor.py`: outcomes passed, failed, missing_executable, start_failed,
timed_out, output_limit_exceeded and cancelled. Logs stay in the private run directory. Tests: `ExecutorTests`.
