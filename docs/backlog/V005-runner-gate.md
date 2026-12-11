---
id: V005
status: in_review
depends_on: [V001, V002, V003, V004]
---
# V005: Runner verification gate

Owner: BT-agent-runtime.

Work:
- Handle a request for `review` separately from the other stopping statuses in `application.py`.
- Require successful trusted checks and fresh evidence before recording the verified review result.
- Keep owner-approval/custom gates intact. Failed, missing or stale checks block the verified result.
- Do not turn verification failures into provider-quota fallback or automatic owner approval.

Done when a successful agent exit with failing checks is rejected, a valid result reaches review and
an edit after checks invalidates it. Other approval stops must not silently execute extra commands.

Status 2026-12-11: Implemented through `scripts/verification/gate.py` and `application.py`, opt-in with `--verify-manifest`, plus
`--check-evidence`. Tests: `RunnerGateTests`.
