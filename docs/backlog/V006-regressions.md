---
id: V006
status: in_review
depends_on: [V005]
---
# V006: Verification failure coverage

Owner: BT-agent-runtime.

Work:
- Cover success, failed/missing/timed-out checks, corrupt evidence and changed inputs.
- Include an agent claiming success, editing the manifest, changing the tree during checks and setting an approval gate.
- Preserve existing quota, permission and process tests. Use fake commands/providers without model calls.
- Prove key regressions fail with the faulty behavior restored; record actual Windows/Linux results.

Done when the required cases run and their outcomes are reviewed. A written test or historical green
run does not count as validation of the new gate. Then select a reviewed commit for studio task V007.

Status 2026-12-11: Windows/Linux CI results, the Windows fault-restoration run and a smoke run are
recorded in ROADMAP.md. Awaiting owner review before a commit is selected for V007.
