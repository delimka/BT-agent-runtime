# BT-agent-handoff

I kept hitting Claude's usage limit in the middle of a task. The agent would stop halfway through a
change, and the next session (or Codex, when I switched to it by hand) had no idea what had already been
done. So I wrote this: a shared handoff file that every agent reads and updates, and a small runner that
moves a task from Claude Code to Codex CLI (or the other way) when one of them gets close to its usage
limit, or runs out anyway.

It's a skill folder for Claude Code and Codex plus a small Python application. No dependencies beyond the
standard library, no hosted service, no API keys. It drives the CLIs you already have, logged in with the
subscriptions you already pay for.

## What's in it

There are three pieces, and you can use the first two without the runner.

**A shared handoff document.** One Markdown file (by default `docs/HANDOFF.md`) with current work, latest
changes, what was actually verified and the next step. Agents read it at the start and update it after a
meaningful change. The template is in [`assets/HANDOFF.md`](assets/HANDOFF.md). The file is private: the
runner refuses to work unless it's Git-ignored.

**Task files with a status.** Each task is a Markdown file with front matter like this:

```markdown
---
status: todo
provider: none
---

# Add CSV export

Acceptance criteria, notes, and a handoff section the agent keeps current.
```

The runner reads and writes only `status` and `provider`. The rest of the file is yours and the agents'.

**The runner** ([`scripts/run_task.py`](scripts/run_task.py)). It starts one task with Claude Code or
Codex. If that provider stops on a real quota error, it marks the task `waiting_for_quota` and starts the
other provider on the same task, once. If both are out, it stops with exit code 75 and the task stays
`waiting_for_quota` for later. A normal failure (build broke, permission denied, network) doesn't switch
anything. It marks the task `blocked` and stops, because another agent retrying a broken build just burns
the second quota too.

It also tries not to hit the wall in the first place. Both CLIs report how much of the 5-hour and the
weekly window you've used: Claude in its `stream-json` events, Codex in its session logs under
`~/.codex/sessions`. The runner reads those numbers. When any window reaches 85% (change it with
`--quota-threshold`), it drops a `quota-threshold.txt` into the run folder. The agent is told to look for that
file after each step, and when it's there, to write its handoff, set `waiting_for_quota` and stop. If it's
still going after 15 minutes, the runner stops it, then starts the other provider. Before a run it also
skips a provider that's already over the line, and if both are fine it starts the one with more of its week
left.

Every attempt gets the same short prompt: continue this task, read `AGENTS.md`, the shared handoff and the
task's own handoff first, check what's already changed before redoing it, and respect the approval gates.

## Code layout

I split the runner into modules so changes to quota parsing, process handling and task state have clear
owners. The command-line entry point stays at `scripts/run_task.py`.

| File | Responsibility |
|---|---|
| [scripts/run_task.py](scripts/run_task.py) | Small entry point delegating to the CLI |
| [cli.py](scripts/agent_handoff/cli.py) | Command-line options and errors |
| [application.py](scripts/agent_handoff/application.py) | One task's provider attempts, checkpoints and stopping gates |
| [providers.py](scripts/agent_handoff/providers.py) | CLI discovery, subscription checks and invocation arguments |
| [processes.py](scripts/agent_handoff/processes.py) | Child processes, stop requests and process-tree termination |
| [state.py](scripts/agent_handoff/state.py) | Task files, atomic writes, initialization and locks |
| [quota.py](scripts/agent_handoff/quota.py) | Usage observations, reset handling, thresholds and provider order |
| [events.py](scripts/agent_handoff/events.py) | Terminal error and quota classification |

When copying the skill, include the complete `scripts/agent_handoff/` package, `assets/` and the other
files listed in [SKILL.md](SKILL.md). Copying only the entry script is insufficient. CLI commands and
PowerShell launchers retain their existing interface.

## Quick start

You need Python 3.10 or newer, Git, and both CLIs installed and logged in with a subscription
(`claude` with a Claude account, `codex` with ChatGPT).

Get the code and check that both logins are subscription logins. This makes no model calls:

```sh
git clone https://github.com/delimka/BT-agent-handoff.git
cd your-project
python /path/to/agent-handoff/scripts/run_task.py --doctor
```

Set up the shared handoff once per project. This creates `docs/HANDOFF.md` if it doesn't exist and adds
it, the run logs and the local settings file to `.gitignore`:

```sh
python /path/to/agent-handoff/scripts/run_task.py --init
```

Then add a line to your `AGENTS.md` / `CLAUDE.md` telling agents to read `docs/HANDOFF.md` at startup and
update it after meaningful changes.

Try a dry run first. It validates the task and prints the exact CLI commands without starting anything:

```sh
python /path/to/agent-handoff/scripts/run_task.py --task tasks/001-csv-export.md --dry-run
python /path/to/agent-handoff/scripts/run_task.py --task tasks/001-csv-export.md --start claude
```

On Windows there's also `scripts/run_task.ps1`, a thin wrapper with `-Task`, `-Start`, `-WriteDir`,
`-ClaudeMode`, `-Timeout`, `-QuotaThreshold` and `-DryRun`.

The runner can only switch providers for a task it started. It doesn't watch a terminal you already have
open. If you're working interactively and hit the limit, the handoff files still let you continue by hand.

## Installing it as a skill

You don't have to install the skill to use the runner. Installing it means the agents know about the
handoff file and the rules without you explaining them every time. The repository root is the skill
folder, so clone (or copy) it under the name `agent-handoff`:

| Tool | For you, all projects | For one project |
|---|---|---|
| Claude Code | `~/.claude/skills/agent-handoff/` | `.claude/skills/agent-handoff/` |
| Codex | `~/.agents/skills/agent-handoff/` | `.agents/skills/agent-handoff/` |

Sources: [Claude Code skills](https://code.claude.com/docs/en/skills) and
[Codex skills](https://learn.chatgpt.com/docs/build-skills) (this is where
`developers.openai.com/codex/skills` redirects). Both checked 2026-12-10. Codex also looks in `.agents/skills`
of parent folders inside a repository, and in `/etc/codex/skills`. `agents/openai.yaml` is Codex's optional
display metadata; Claude Code only needs `SKILL.md`.

If you use both tools, you need the folder in both places. Two clones work. So does a directory link,
for example `mklink /J` on Windows or `ln -s` elsewhere.

## Configuration

Everything is a command-line flag. A few can also live in a private JSON file so you don't retype them.

| Flag | Default | What it does |
|---|---|---|
| `--task` | | Task file, must be inside the workspace |
| `--start` | `claude` | Which provider goes first |
| `--workspace` | current dir | Project root, the agents' working directory |
| `--handoff` | `docs/HANDOFF.md` | Shared handoff file, must be Git-ignored |
| `--settings` | `docs/agent-runner.local.json` | Local settings file (below) |
| `--write-dir` | | Extra directory the agent may write to (repeatable), e.g. when task files and code are in different repos |
| `--claude-mode` | `acceptEdits` | Claude Code permission mode. `bypassPermissions` is refused |
| `--timeout` | `3600` | Seconds per provider. A timeout kills the process tree and marks the task `blocked`, no switch |
| `--quota-threshold` | `0.85` | Used share (`0 < value <= 1`) of any usage window at which work moves to the other provider. Also `AGENT_RUNNER_QUOTA_THRESHOLD`. `1` waits until a reported window reaches 100%; terminal quota errors remain a fallback |
| `--quota-grace` | `900` | Seconds the agent gets to finish its step after the threshold, then it's stopped |
| `--usage-poll` | `15` | How often (seconds) the runner checks usage during a run |
| `--claude-cli`, `--codex-cli` | from `PATH` | Use a specific executable |
| `--doctor` | | Check both logins and the Claude permission mode, no model calls |
| `--init` | | Create the handoff and the `.gitignore` entries |
| `--dry-run` | | Print the commands, change nothing |

The settings file accepts exactly three keys, all strings. Flags on the command line win.

```json
{ "claude_cli": "C:/tools/claude.exe", "codex_cli": "C:/tools/codex.exe", "claude_mode": "auto" }
```

About `--claude-mode`: the runner always passes a mode, so a `bypassPermissions` default in your own
Claude settings never leaks into an unattended run. With `acceptEdits` Claude can edit files, but any
shell command without an existing allow rule gets denied, since nobody is there to approve it. If your
tasks need to run builds and tests, either add allow rules for those commands or use `auto`. The runner
checks that the mode is listed in your installed `claude --help`; newer versions replaced `default` with
`manual`, for example.

Codex always runs with `--sandbox workspace-write` and whatever approval rules you already have. The runner
adds no bypass or full-access flags.

Exit codes: 0 the provider finished (that doesn't mean the task is done or tests passed, check the task
file), 1 failure or stopped at a gate, 75 both providers out of quota, 130 interrupted.

Run logs (full stdout/stderr of each attempt) go to `docs/.agent-runs/<run id>/`. They can contain
whatever the agent read, so keep them out of Git and out of anything you share.

## Statuses, and why it's an allowlist

The runner only starts or continues a task whose status is `todo`, `in_progress` or `waiting_for_quota`.
Anything else stops it: `review`, `blocked`, `waiting_for_approval`, `done`, and also any status you made
up yourself, like `parked` or `needs_owner`.

It checks before the run, before each provider attempt, and again after each attempt. If the agent set the
task to some other status during the run, the runner leaves that status alone and doesn't hand the task to
the other provider, even if the run also ended on a quota error.

An early version had this the other way round, a list of stop statuses. A custom gate like `parked`, set
right before a quota error, got overwritten with `waiting_for_quota` and the task went to the other agent.
So now it's an allowlist and there's a test for it.

## Safety

The point is to keep working while I'm away from the keyboard, without giving the agents more power than
they have when I'm watching.

- It never adds bypass flags. Claude's `bypassPermissions` is refused, Codex runs in its normal
  workspace-write sandbox.
- It never moves past an approval gate (see the allowlist above). The prompt also tells the agent to set
  `waiting_for_approval` and stop when it needs a human decision.
- Subscription logins only. Before each attempt it checks `claude auth status` (must be a claude.ai login)
  and `codex login status` (must be ChatGPT). It refuses to start if `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `CODEX_API_KEY` or a Bedrock/Vertex/Foundry
  switch is set, because any of those can quietly route a run to pay-per-token billing. It names the
  variable but never prints its value.
- It switches at most once per run. No ping-pong between two exhausted accounts.
- Quota detection uses structured events first (Claude's `rate_limit` error, Codex's `usage_limit_*` codes).
  Text is only matched on the provider's final error, against subscription phrasing like "You've hit your
  usage limit" or "5-hour limit reached". Retry messages, "not your usage limit" server throttling and a
  generic "rate limit exceeded" (a GitHub API limit, say) don't count.
- A quota stop request does not turn an ordinary permission, build or network failure into quota. Those
  failures still block the task. Threshold fallback requires a cooperative quota checkpoint or the
  runner stopping the process after its grace period; terminal quota errors also remain eligible.
- Task and handoff paths must stay inside the workspace. A lock file stops two runners from working on the
  same handoff at once.

## Limitations

I'd rather list these than have someone find them the hard way.

- **The real switch hasn't been tested end to end.** The tests use fake CLIs that print the events the
  real ones print. I've checked `--doctor` and `--dry-run` against real installs (Claude Code 2.1.341,
  Codex 0.176.0-alpha.10), but I haven't yet run an actual task into a real quota wall and watched Codex
  pick it up.
- **The usage numbers aren't a documented API.** They're what Claude Code 2.1.341 and my Codex install
  print today. In my runs Claude sent its usage once per short run, so a long Claude session can cross 85%
  without the runner noticing. Then the old behaviour takes over: it switches when the real quota error
  comes. I also haven't checked whether `codex exec --json` prints the numbers itself, so for Codex the
  runner reads the session logs. It only takes the rate-limit fields from them.
- **Quota messages can change.** The phrases come from those CLI versions. A new CLI release can reword
  them or change the event format. If that happens the runner fails closed: it treats the stop as a normal
  failure and marks the task `blocked` instead of switching.
- **It can also switch when it shouldn't, once.** The text patterns are a bit broad. A provider whose final
  error is some third-party message like "Daily limit exceeded" from another API would be read as quota and
  the task would move to the other provider. Gates still hold and it's still only one switch.
- **Mostly used on Windows.** I run it on Windows 11 with Python 3.11.0. The test suite also passes in CI on
  Ubuntu (Python 3.10 and 3.13), including the POSIX process-group code, but with fake CLIs. I haven't run
  a real task with it on Linux or macOS yet.
- **Claude's "wait for the limit to reset" setting.** Claude Code has a setting that waits for the usage
  limit to reset and then continues. I don't know whether it applies to `claude -p`. If it does, Claude
  just sleeps, the runner hits `--timeout`, marks the task `blocked` and doesn't switch. Turn it off in
  `/config` if you use the runner.
- **Codex `-c` overrides.** The runner pins Codex to OpenAI and ChatGPT login with `-c` config overrides.
  Codex 0.176 marks `-c` as deprecated, so this may need updating.
- **Trust the workspace.** The runner and its settings file sit in a folder the agent can write to. An agent
  could edit what the next run executes. That's the same trust you give an agent with write access anyway,
  but worth knowing.
- **A crash can leave a stale lock.** After a hard crash, check the PID in `docs/.agent-runs/runner.lock`
  before you delete it.

## Tests

```sh
python -B -m unittest discover -s scripts -p "test_*.py" -v
```

Run from the repository root. 60 tests, all with fake local CLIs, so they use no model, account or network.
They cover switching in both directions, both quotas out, custom gates surviving quota, failure and timeout,
API-key refusal without echoing the value, lock handling, the quota text classifier, and the usage
threshold (reading both providers' numbers, the stop file, the grace period, a broken usage cache). They also
cover an ordinary failure after a quota stop request and a copied skill initialized and run by absolute
path from another directory. Two tests are Windows-only (`taskkill` and a file held open by another
process) and skip on other systems. Tests disable bytecode in child-process environments as well as
using `-B`; that flag alone is not inherited. Exclude caches recursively when packaging, because compiled
files embed local paths.

The GitHub Actions workflow runs the same command on `windows-latest` and `ubuntu-latest` with Python 3.10
and 3.13.

## Where this came from

I built this for [BT Labs](https://github.com/delimka/BT-labs), my experiment in running a small software
studio with AI agents doing the work and me reviewing it. The agents there stop at usage limits all the
time, so this was one of the first things it needed.

## License

MIT. See [LICENSE](LICENSE).
