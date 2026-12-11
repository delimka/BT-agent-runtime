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
- With `--verify-manifest`, runs owner-defined checks when an agent requests `review` and keeps the
  review only if they pass on the exact workspace they examined (see the runner guide).

The runtime does not attach to an existing editor chat. A real automatic switch on an exhausted
subscription is still unverified. The current suite contains 103 fake-CLI, fake-check and layer tests; those do not
establish real-provider behavior. Usage event formats can change between CLI versions.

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

Three packages under `scripts/`; imports only point down the list, and `test_layers.py` enforces it.

| Package | Role | Modules |
|---|---|---|
| [agent_handoff/](scripts/agent_handoff/) | Runner: the task workflow | [application.py](scripts/agent_handoff/application.py) (rules: statuses, provider switching, blocking), [cli.py](scripts/agent_handoff/cli.py), [providers.py](scripts/agent_handoff/providers.py), [processes.py](scripts/agent_handoff/processes.py) (provider run), [state.py](scripts/agent_handoff/state.py) (task, handoff, lock), [quota.py](scripts/agent_handoff/quota.py), [events.py](scripts/agent_handoff/events.py) |
| [verification/](scripts/verification/) | Independent checks of a review request | [gate.py](scripts/verification/gate.py) (rule: what counts as a pass), [manifest.py](scripts/verification/manifest.py), [executor.py](scripts/verification/executor.py), [fingerprint.py](scripts/verification/fingerprint.py), [report.py](scripts/verification/report.py) |
| [runtime_common/](scripts/runtime_common/) | Shared infrastructure; knows no tasks, providers or checks | [files.py](scripts/runtime_common/files.py), [processes.py](scripts/runtime_common/processes.py), [paths.py](scripts/runtime_common/paths.py), [digest.py](scripts/runtime_common/digest.py) |

`application.py` and `gate.py` hold the runtime's rules; the other modules are mechanisms. Business approval
policy, roles and app requirements belong to the consuming project (BT Labs), not here.

## Ownership and next work

This repository is the source of runtime code. [BT Labs](https://github.com/delimka/BT-labs) uses a pinned
copy and owns its app-development roles, skills and studio workflow. Runtime changes start here.

Phase 1 (independent verification, V001-V006) is implemented and awaits review; validated recovery and MCP
are planned. Start with [ROADMAP.md](ROADMAP.md).

The runtime is being ported to TypeScript before Phase 2 ([plan](ROADMAP.md#before-phase-2-typescript-port)).
`src/` holds the ported runner (`node src/run-task.ts`, same flags and exit codes); `run_task.ps1` keeps starting
the Python runner until T003 switches it. The TypeScript
code needs Node 22.18+ and no runtime dependencies; `typescript` and `@types/node` are dev-only:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

To run the Python suite:

```sh
python -B -m unittest discover -s scripts -p "test_*.py"
```

Phase 1 results: 92 tests passed with 1 skip (symbolic links not permitted) on Windows 11, Python 3.11.0,
on 2026-12-11. CI passed on Windows and Ubuntu with Python 3.10 and 3.13 ([run](https://github.com/delimka/BT-agent-runtime/actions/runs/48784915771)).
Other results are in [Actions](https://github.com/delimka/BT-agent-runtime/actions).

MIT. See [LICENSE](LICENSE).
