# BT-agent-runtime

I use this to keep a development task moving when Claude Code or Codex reaches its usage limit.
The runtime starts a CLI session, saves task state and can hand the task to the other provider.
It runs locally with existing subscription logins. Python 3.10+ and Git are required; there are no
third-party Python dependencies or direct model API calls.

## What it does today

- Reads a Markdown task and a shared handoff file.
- Checks subscription login and keeps the CLI's permission controls.
- Watches reported quota usage and requests a checkpoint at the configured threshold.
- Tries the other provider once after a quota stop. Ordinary failures stop for diagnosis.
- Writes state atomically, locks the handoff directory and manages its own child processes.

The runtime does not attach to an existing editor chat. A real automatic switch on an exhausted
subscription is still unverified. The current suite contains 60 fake-CLI tests; those do not establish
real-provider behavior. Usage event formats can change between CLI versions.

## Use it

```sh
git clone https://github.com/delimka/BT-agent-runtime.git
python BT-agent-runtime/scripts/run_task.py --doctor
```

From the project you want the agent to work on:

```sh
python /path/to/BT-agent-runtime/scripts/run_task.py --init
python /path/to/BT-agent-runtime/scripts/run_task.py --task tasks/001-build.md --dry-run
python /path/to/BT-agent-runtime/scripts/run_task.py --task tasks/001-build.md --start claude
```

Create the task first, with `status: todo` and `provider: none` in YAML front matter, requirements and a
handoff section. Keep live handoffs and raw run logs out of Git. The runner checks those exclusions.
See the [runner guide](references/runner.md) for flags, status rules and limitations.

For skill installation, keep the folder name `agent-handoff` and copy the whole package as described in
[SKILL.md](SKILL.md). The repository name changed; the skill name, `agent_handoff` Python package and
CLI/PowerShell entry points stay compatible.

## Code

| Module | Owns |
|---|---|
| [cli.py](scripts/agent_handoff/cli.py) | Options and CLI errors |
| [application.py](scripts/agent_handoff/application.py) | Task workflow and stopping gates |
| [providers.py](scripts/agent_handoff/providers.py) | CLI discovery, login and invocation |
| [processes.py](scripts/agent_handoff/processes.py) | Child processes and termination |
| [state.py](scripts/agent_handoff/state.py) | Task files, checkpoints and locks |
| [quota.py](scripts/agent_handoff/quota.py) | Usage, thresholds and provider order |
| [events.py](scripts/agent_handoff/events.py) | Terminal error classification |

## Ownership and next work

This repository is the source of runtime code. [BT Labs](https://github.com/delimka/BT-labs) uses a pinned
copy and owns its app-development roles, skills and studio workflow. Runtime changes start here.

Verification, validated recovery and MCP are planned. Start with [ROADMAP.md](ROADMAP.md) and
[V001](docs/backlog/V001-manifest.md); the Verification Engine is not implemented yet.

To run the existing suite:

```sh
python -B -m unittest discover -s scripts -p "test_*.py"
```

Tests were not run for this ownership/backlog update. Earlier results are in
[Actions](https://github.com/delimka/BT-agent-runtime/actions).

MIT. See [LICENSE](LICENSE).
