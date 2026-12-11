---
id: V003
status: planned
depends_on: [V001]
---
# V003: Workspace fingerprint

Owner: BT-agent-runtime.

Work:
- Identify the repository and hash HEAD plus staged, unstaged and relevant untracked inputs.
- Include the trusted manifest digest and declare generated report/log exclusions explicitly.
- Recompute after checks; edits to an input invalidate the result.

Done when clean/dirty trees, changed untracked inputs, repository mismatch and changes during a check
are detected reproducibly. Keep the implementation in `agent_handoff/verification/fingerprint.py`.
