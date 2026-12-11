---
name: agent-handoff
description: Maintain shared project state across coding agents and resume a task with Claude Code or Codex CLI when a subscription reaches its usage limit. Use for provider handoffs and reusable local task runners.
---

# Agent handoff

Keep one shared project handoff alongside existing task files. Read it before choosing work; update it after
a meaningful change. Identify current work, the last verified result, pending decisions and the next concrete
command. Task files retain detailed acceptance criteria and evidence. A handoff provides context, not approval
to publish, spend money or expand an assignment.

For a new workspace use `assets/HANDOFF.md`. Preserve an existing document and its format. Keep personal paths,
project state and run logs outside a distributed skill package.

For automatic Claude/Codex fallback, read [references/runner.md](references/runner.md) and use
`scripts/run_task.py`. It runs installed CLIs, requires subscription authentication, preserves permission
checks, and tries each provider at most once. It switches when a provider's reported usage reaches a threshold
(default 85% of the 5-hour or weekly window) after the agent checkpoints and sets `waiting_for_quota`, and
after a provider quota failure. In a session started by hand, do the same yourself: when usage nears the
limit, finish the current step, update the handoff, set `waiting_for_quota` and stop. Ordinary build,
authentication, permission and network failures require diagnosis rather than another agent retrying them.

Update the narrative sections of the shared document; leave its generated `agent-run` block to the runner.
After switching providers inspect existing changes and surviving background processes before repeating work.
Never report a previous agent's test result as a test you ran yourself. With `--verify-manifest` the runner
runs the owner's checks before a `review` status stands; see the runner reference.

The runner does not attach to an already open interactive terminal. Start a task through it to enable
automatic fallback. Manual continuation uses the same documents.

This folder is the whole skill: instructions, template, runner and tests. Never write project state, run
logs, local runner settings or credentials into it. If you copy or archive it for someone else:

1. Delete every `__pycache__/` directory and `*.pyc` file recursively. Compiled caches embed the absolute
   path of the machine that ran the tests. Run the tests with `python -B` to avoid creating them.
2. Include only `SKILL.md`, `agents/`, `assets/`, `references/`, `scripts/*.py`, `scripts/*.ps1`,
   the complete `scripts/agent_handoff/`, `scripts/verification/` and `scripts/runtime_common/` Python
   packages, `scripts/fixtures/` and the repository's top-level documentation and license.
3. Search the result for usernames, home-directory paths and email addresses before sharing.
