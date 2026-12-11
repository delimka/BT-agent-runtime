# Local runner

Requires Python 3.10+, Git and installed Claude Code/Codex CLIs. There are no Python dependencies, hosted
services or direct model API calls. Sign in to the CLIs with Claude and ChatGPT subscriptions first.
The runner verifies login mode and refuses API-key authentication. It also refuses a set
`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` or a
Bedrock/Vertex/Foundry switch, because these can route a run to metered billing. Values are never printed.

Install the skill folder into the agent's supported skills directory (Claude Code: `~/.claude/skills/` or a
project's `.claude/skills/`; Codex: `~/.agents/skills/` or a repository's `.agents/skills/`), or keep it in a
repository and refer to `SKILL.md` directly. Its resources resolve relative to the skill folder, not the
author's computer. Copy the complete `scripts/agent_handoff/` Python package alongside
`scripts/run_task.py`; a top-level `scripts/*.py` glob alone omits the runtime modules. Include `assets/`
for workspace initialization and preserve the rest of the skill as listed in `SKILL.md`.

From a project directory initialize the shared document and private log exclusions once:

```sh
python /path/to/agent-handoff/scripts/run_task.py --init
```

This creates `docs/HANDOFF.md` only if missing and adds it and `docs/.agent-runs/` to `.gitignore`.
It refuses an already tracked handoff: choose an untracked private location with `--handoff`.
Add a short instruction to the project's agent entry points to read this document at startup and update it
after meaningful changes.

Run one approved task:

```sh
python /path/to/agent-handoff/scripts/run_task.py --task tasks/001-build.md --start claude
```

`--workspace` defaults to the current directory; `--handoff` defaults to `docs/HANDOFF.md`. The task must be a
Markdown file inside the workspace with unquoted `status:` and `provider:` YAML front-matter fields.
Resumable statuses are an allowlist: `todo`, `in_progress`, `waiting_for_quota`. Every other status
(`review`, `waiting_for_approval`, `blocked`, `parked` or any custom gate) stops the runner before and after
each attempt. The runner never overwrites such a status and never switches providers after one.

Options:

- `--dry-run`: validate paths and print commands without model calls or file changes.
- `--doctor`: check installed CLIs and subscription authentication without model calls.
- `--claude-cli` / `--codex-cli`: select an installed executable when PATH points to another version.
  Windows npm `.cmd` shims use the companion PowerShell script without shell command interpolation.
  These paths and `claude_mode` may also live in private `docs/agent-runner.local.json`; explicit flags win.
  Use `--settings` for another workspace-relative JSON location. Keep this customer configuration out of the
  distributable package. `scripts/run_task.ps1` is a Windows convenience launcher with task, start,
  write-dir, timeout and Claude-mode flags.
- `--write-dir`: explicitly add a working directory when task files and app code are in different repositories.
- `--claude-mode`: Claude permission mode, always passed explicitly so a user-level default is never
  inherited. Default `acceptEdits` (file edits in the workspace and `--add-dir` paths; other tools need
  existing allow rules and are denied unattended). `auto` opts into Claude's automatic permission review.
  `bypassPermissions` is refused. The mode must appear in the installed `claude --help` choices; for example
  newer CLIs replaced `default` with `manual`.
- `--quota-threshold`: used fraction of any usage window (0 to 1) at which work moves to the other provider.
  Default `0.85`, or the `AGENT_RUNNER_QUOTA_THRESHOLD` environment variable. `1` switches only at a spent
  window.
- `--quota-grace`: seconds the agent gets to finish its step after the threshold (default 900).
- `--usage-poll`: seconds between usage checks during a run (default 15).
- `--timeout`: seconds per provider (default 3600). A timeout stops the process tree and records a blocker;
  it does not switch providers. Inspect previously detached work before retrying.

Codex runs with `--sandbox workspace-write` and existing approval rules. No bypass, full-access, trust or
model-selection flags are added. The runner explicitly selects OpenAI and ChatGPT login for Codex.

Before each attempt the runner writes `started` and updates the common document. It stores stdout/stderr
privately, updates task status atomically (retrying briefly if a sync client or editor holds the file) and
switches once after a terminal quota error (the safety net behind the usage threshold below). Structured events decide first: Claude's `rate_limit` API error
and Codex's `usage_limit_*` codes. Text is matched only on the provider's final error (the final result, the
final failure event, or the last stderr line when there are no events) and only for subscription phrasing
such as "You've hit your usage limit", "5-hour limit reached", "Weekly limit reached" or "You're out of extra
usage". Transient retries, "Server is temporarily limiting requests (not your usage limit)", generic "rate
limit exceeded" (for example a GitHub API limit) and assistant/tool text mentioning limits do not switch. If both quotas are exhausted, the task
remains `waiting_for_quota` and the runner exits 75. Other failures exit 1. Owner approval/review gates stop
the run. A successful CLI exit is not evidence that tests passed or the task is done.

Usage threshold. The runner also moves work before a limit is spent. It reads each provider's reported
usage for the 5-hour and 7-day windows:

- Claude: `rate_limit_event` in `claude -p --output-format stream-json --verbose` output,
  `rate_limit_info.unifiedWindows.<window>.utilization` (a 0-1 fraction) and `resetsAt`.
- Codex: `token_count` events with `rate_limits.primary`/`.secondary` (`used_percent`, `window_minutes`,
  `resets_at`) in the newest `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` files (default
  `~/.codex`), and on `codex exec --json` stdout if a CLI version prints them there.
- The last values seen are kept in `.agent-runs/usage.json`. A window whose reset time has passed counts as
  unused; a cached window without a reset time is ignored; a damaged cache is ignored with a warning.

Before a run, a provider with a window at or above the threshold is not started, and when the weekly usage of
both providers is known the one with more weekly headroom goes first (`--start` breaks ties and applies when
usage is unknown). During a run the runner checks usage every `--usage-poll` seconds. At the threshold it
writes `quota-threshold.txt` in the run directory and records the reason. The prompt tells the agent to check
for that file after each step and, when it exists, to update the task handoff, set `waiting_for_quota` and end
the session. Usage first seen after the run ended is only recorded; it does not relabel the run's outcome.
After `--quota-grace` seconds the runner stops the process tree. Then the task is set to
`waiting_for_quota` (unless the agent chose a gate such as `review`) and the other provider starts. A run that
ends with the agent's own `waiting_for_quota` switches the same way. If both providers are over the threshold,
no model starts and the runner exits 75. Claude reported usage once per short run in testing, so a long
Claude run may cross the threshold without a new event; the quota-error fallback still catches that case.
Sessions started by hand are outside the runner: there the agent follows the same rule itself.

A lock prevents concurrent wrappers in the same handoff directory. After a hard crash inspect the PID in
`.agent-runs/runner.lock` before removing a stale lock. Do not run a manual agent on the same task concurrently.
The wrapper does not invent a narrative checkpoint after a crash: use the last handoff, working tree and logs.

Claude Code has a setting that waits for a claude.ai usage limit to reset and then continues automatically.
Whether it applies to `-p` runs is not verified. If it does, Claude waits instead of failing: the runner times
out, records a blocker and does not switch. Turn that setting off in `/config` for runner use.

Verify without model calls:

```sh
python -B -m unittest discover -s /path/to/agent-handoff/scripts -p "test_*.py" -v
```

Tests launch fake local CLI processes and exercise file updates and switching without consuming account
quota. `-B` keeps `__pycache__` (which embeds local absolute paths) out of the package folder. Real account-to-account fallback must be reported separately if exercised.

References checked 2026-12-09: [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive/),
[Claude programmatic use](https://code.claude.com/docs/en/headless),
[Claude CLI and auth status](https://code.claude.com/docs/en/cli-reference). Recheck installed CLI help when
changing flags or adapting to a new event schema.
