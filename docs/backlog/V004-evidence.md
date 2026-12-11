---
id: V004
status: in_review
depends_on: [V002, V003]
---
# V004: Evidence records

Owner: BT-agent-runtime.

Work:
- Save a versioned record with task/run IDs, manifest digest, fingerprint and per-check outcomes.
- Write atomically; keep raw diagnostics private and redact shareable summaries.
- Validate evidence before reuse. Missing, corrupt or stale records cannot establish a pass.

Done when a result can be traced to its exact inputs and interrupted writes cannot create a valid pass.
Keep persistence and validation in `scripts/verification/report.py`.

Status 2026-12-11: Implemented in `scripts/verification/report.py`: atomic writes, a content digest and a verdict recomputed on
validation. The digest detects corruption, not deliberate rewriting. Tests: `EvidenceTests`.
