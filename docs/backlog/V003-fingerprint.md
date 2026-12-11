---
id: V003
status: in_review
depends_on: [V001]
---
# V003: Workspace fingerprint

Owner: BT-agent-runtime.

Work:
- Identify the repository and hash HEAD plus staged, unstaged and relevant untracked inputs.
- Include the trusted manifest digest and declare generated report/log exclusions explicitly.
- Recompute after checks; edits to an input invalidate the result.

Done when clean/dirty trees, changed untracked inputs, repository mismatch and changes during a check
are detected reproducibly. Keep the implementation in `scripts/verification/fingerprint.py`.

Status 2026-12-11: Implemented in `scripts/verification/fingerprint.py`: HEAD, every index entry, changed/untracked content, the
manifest digest and exclusions (the task file is always excluded). Tests: `FingerprintTests`.
