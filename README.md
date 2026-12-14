# BT-agent-runtime

I use this to keep a development task moving when Claude Code or Codex reaches its usage limit.
The runtime starts a CLI session, saves task state and can hand the task to the other provider.
It runs locally with existing subscription logins. Node.js 22.18+ and Git are required; Node runs the
TypeScript sources directly, with no build step, runtime dependencies or direct model API calls.

## What it does today

- Reads a Markdown task and a shared handoff file.
- Checks subscription login and keeps the CLI's permission controls.
- Watches reported quota usage and requests a checkpoint at the configured threshold.
- Tries the other provider once after a quota stop. Ordinary failures stop for diagnosis.
- Writes state atomically, locks the handoff directory and manages its own child processes.
- With `--verify-manifest`, runs owner-defined checks when an agent requests `review` and keeps the
  review only if they pass on the exact workspace they examined (see the runner guide).
- Runs Codex with the sandbox network closed by default (`--codex-network allowed` opts out for one run).
- With `--broker-policy`, gives a sandboxed Codex agent a local MCP server for three owner-approved
  operations: commit the task branch, add an exact dependency, run the trusted checks.

The runtime does not attach to an existing editor chat. A real automatic switch on an exhausted
subscription is still unverified. The current suite contains 170 fake-CLI, fake-check, broker and layer tests; those do not
establish real-provider behavior. Usage event formats can change between CLI versions.

## Use it

```sh
git clone https://github.com/delimka/BT-agent-runtime.git
node BT-agent-runtime/src/run-task.ts --doctor
```

From the project you want the agent to work on:

```sh
node /path/to/BT-agent-runtime/src/run-task.ts --init
node /path/to/BT-agent-runtime/src/run-task.ts --task tasks/001-build.md --dry-run
node /path/to/BT-agent-runtime/src/run-task.ts --task tasks/001-build.md --start claude
```

Create the task first, with `status: todo` and `provider: none` in YAML front matter, requirements and a
handoff section. Keep live handoffs and raw run logs out of Git. The runner checks those exclusions.
See the [runner guide](references/runner.md) for flags, status rules and limitations.

For skill installation, keep the folder name `agent-handoff` and copy the whole package as described in
[SKILL.md](SKILL.md). The skill name, flags, exit codes and `scripts/run_task.ps1` parameters are unchanged;
the Python entry point `scripts/run_task.py` was replaced by `src/run-task.ts` (T003).

## Code

Three layers under `src/`; imports only point down the list, and `test/layers.test.ts` enforces it.
The entry point is [src/run-task.ts](src/run-task.ts).

| Layer | Role | Modules |
|---|---|---|
| [runner/](src/runner/) | The task workflow | [application.ts](src/runner/application.ts) (rules: statuses, provider switching, blocking), [cli.ts](src/runner/cli.ts), [providers.ts](src/runner/providers.ts), [processes.ts](src/runner/processes.ts) (provider run), [state.ts](src/runner/state.ts) (task, handoff, lock), [quota.ts](src/runner/quota.ts), [events.ts](src/runner/events.ts) |
| [verification/](src/verification/) | Independent checks of a review request | [gate.ts](src/verification/gate.ts) (rule: what counts as a pass), [manifest.ts](src/verification/manifest.ts), [executor.ts](src/verification/executor.ts), [fingerprint.ts](src/verification/fingerprint.ts), [report.ts](src/verification/report.ts) |
| [common/](src/common/) | Shared infrastructure; knows no tasks, providers or checks | [files.ts](src/common/files.ts), [processes.ts](src/common/processes.ts), [paths.ts](src/common/paths.ts), [digest.ts](src/common/digest.ts), [json.ts](src/common/json.ts), [executables.ts](src/common/executables.ts) |

`application.ts` and `gate.ts` hold the runtime's rules; the other modules are mechanisms. Business approval
policy, roles and app requirements belong to the consuming project (BT Labs), not here.

## Ownership and next work

This repository is the source of runtime code. [BT Labs](https://github.com/delimka/BT-labs) uses a pinned
copy and owns its app-development roles, skills and studio workflow. Runtime changes start here.

Phase 1 (independent verification, V001-V006) is implemented and awaits review; validated recovery and MCP
are planned. Start with [ROADMAP.md](ROADMAP.md).

The runtime was ported from Python to TypeScript before Phase 2 ([plan](ROADMAP.md#before-phase-2-typescript-port));
behavior and file formats stayed the same. Running needs nothing beyond Node; `typescript` and `@types/node` are
dev-only type-checking tools:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Results are in [Actions](https://github.com/delimka/BT-agent-runtime/actions) and the backlog files.

MIT. See [LICENSE](LICENSE).
