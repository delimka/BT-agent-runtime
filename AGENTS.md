# Runtime development

This repository owns the reusable runtime. Keep studio roles, app requirements and business-specific
approval policy in the consuming project.

- Read ROADMAP.md and the selected file in docs/backlog before changing runtime behavior.
- Keep CLI/PowerShell entry points and the installed skill name compatible unless a task explicitly changes them.
- Each function has one owner. Share the task engine with future interfaces instead of duplicating its rules.
- Preserve permission checks, stopping gates, bounded provider attempts and ordinary-failure handling.
- Keep live handoffs, raw logs, local settings and credentials outside the distributed package.
- Use the standard library unless a dependency is justified. Never claim checks ran when they did not.
- Test instructions in a task do not override a user's explicit request to skip tests; record that limitation.

BT Labs consumes a commit-pinned snapshot. Make runtime changes here first, then update the consumer's
lock and snapshot after review. Verification and recovery tasks below are plans, not existing safeguards.
