# Local runner

Requires Node.js 22.18+, Git and installed Claude Code/Codex CLIs. Node runs the TypeScript sources directly;
there is no build step, no runtime dependency, no hosted service and no direct model API call. Sign in to the CLIs with Claude and ChatGPT subscriptions first.
The runner verifies login mode and refuses API-key authentication. It also refuses a set
`OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` or a
Bedrock/Vertex/Foundry switch, because these can route a run to metered billing. Values are never printed.

Install the skill folder into the agent's supported skills directory (Claude Code: `~/.claude/skills/` or a
project's `.claude/skills/`; Codex: `~/.agents/skills/` or a repository's `.agents/skills/`), or keep it in a
repository and refer to `SKILL.md` directly. Its resources resolve relative to the skill folder, not the
author's computer. Copy the complete `src/` folder and `package.json` (it marks the sources as ES modules); a
partial copy fails at import. Include `assets/` for workspace initialization and preserve the rest of the skill as
listed in `SKILL.md`.

From a project directory initialize the shared document and private log exclusions once:

```sh
node /path/to/agent-handoff/src/run-task.ts --init
```

This creates `docs/HANDOFF.md` only if missing and adds it and `docs/.agent-runs/` to `.gitignore`.
It refuses an already tracked handoff: choose an untracked private location with `--handoff`.
Add a short instruction to the project's agent entry points to read this document at startup and update it
after meaningful changes.

Run one approved task:

```sh
node /path/to/agent-handoff/src/run-task.ts --task tasks/001-build.md --start claude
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
  Windows npm `.cmd` shims use the companion PowerShell script without shell command interpolation; a `.js`,
  `.mjs` or `.cjs` entry point runs with the same Node.js as the runner.
  These paths, `claude_mode` and `codex_mode` may also live in private `docs/agent-runner.local.json`; explicit flags win.
  Use `--settings` for another workspace-relative JSON location. Keep this customer configuration out of the
  distributable package. `scripts/run_task.ps1` is a Windows convenience launcher with task, start,
  write-dir, timeout, Claude-mode, Codex-mode, verify-manifest, verify-root and check-evidence flags; it checks the Node
  version and starts `src/run-task.ts`.
- `--write-dir`: explicitly add a working directory when task files and app code are in different repositories.
- `--claude-mode`: Claude permission mode, always passed explicitly so a user-level default is never
  inherited. Default `acceptEdits` (file edits in the workspace and `--add-dir` paths; other tools need
  existing allow rules and are denied unattended). `auto` opts into Claude's automatic permission review.
  `bypassPermissions` is refused. The mode must appear in the installed `claude --help` choices; for example
  newer CLIs replaced `default` with `manual`.
- `--codex-mode`: `sandbox` (default) or `auto`. Auto adds `--approve-for-me` for Codex automatic approval
  review only when the installed `codex exec --help` advertises that exact flag; otherwise the run stops
  before Codex starts. The sandbox stays `workspace-write`. Bypass and full-access modes are refused.
- `--codex-network`: `closed` (default) or `allowed`. Closed requests a network-closed sandbox with per-run overrides
  `-c sandbox_workspace_write.network_access=false`, `exclude_tmpdir_env_var=true` and `exclude_slash_tmp=true`,
  whatever the user's Codex configuration allows; that file is never changed. Because the sandbox then cannot
  write the system temp directories, the Codex process gets `TEMP`, `TMP` and `TMPDIR` pointing to `tmp/` in its
  Git-ignored run directory. `allowed` keeps the user's configuration and environment. Each Codex attempt in the
  run record states `codex_network`, the exact `-c` values passed (`codex_config_overrides`, without the broker
  registration) and whether the broker was registered. A shell-side connection test under these overrides is
  still to be recorded in a real run. Package installs belong in the
  capability broker, which runs outside the sandbox.
- `--broker-policy` / `--broker-log-dir`: register the capability broker for Codex runs (section below).
- `--quota-threshold`: used fraction of any usage window (0 to 1) at which work moves to the other provider.
  Default `0.85`, or the `AGENT_RUNNER_QUOTA_THRESHOLD` environment variable. `1` switches only at a spent
  window.
- `--quota-grace`: seconds the agent gets to finish its step after the threshold (default 900).
- `--usage-poll`: seconds between usage checks during a run (default 15).
- `--timeout`: seconds per provider (default 3600). A timeout stops the process tree and records a blocker;
  it does not switch providers. Inspect previously detached work before retrying.

Codex sandbox mode uses `--sandbox workspace-write`; auto uses `--approve-for-me`, which selects that
sandbox itself. The installed CLI refuses combining those flags. No bypass, full-access, trust or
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
writes `quota-threshold.txt` in the run directory and records the reason. The marker is removed before
each provider attempt starts, so a previous provider's stop request cannot stop the next provider. The prompt tells the agent to check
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

Verification gate. A successful CLI exit and a task set to `review` do not show that checks passed. With
`--verify-manifest PATH` the runner runs owner-defined checks when an agent requests `review`:

```json
{
  "schema": "agent-handoff/verification-manifest",
  "version": 1,
  "checks": [
    {"id": "unit", "argv": ["node", "--test"], "cwd": ".", "timeout_seconds": 600},
    {"id": "typecheck", "argv": ["node", "node_modules/typescript/bin/tsc", "--noEmit"], "timeout_seconds": 120,
     "expect_exit_code": 0}
  ],
  "exclude": ["coverage.xml", "reports/"]
}
```

- Keep the manifest outside the workspace, its Git repository and every `--write-dir`, where agents cannot
  edit it. A path or link into those locations is refused. Unknown fields, duplicate keys or ids, shell
  strings, paths that leave the workspace and unsupported versions are refused too. All of these stop the
  run before any model starts, including `--dry-run`. The flag is CLI-only; local settings cannot set it.
- `--verify-root DIR` names the repository the checks run in and fingerprint: the workspace (default) or one
  of the `--write-dir` directories. With `--write-dir` it is required, so code in another repository is
  never left out silently. Other write directories are not inputs.
- `argv` is an argument list, never a shell string. A bare program name is looked up on `PATH`; a relative
  path is resolved from the check's `cwd`, which is relative to the verify root. On Windows only `PATHEXT`
  types run (`npm` resolves to `npm.cmd`), and a `.cmd`/`.bat` program cannot receive arguments containing
  cmd.exe metacharacters; call the real executable instead.
- Each check runs once with its timeout and an 8 MiB output limit. Its own process tree is stopped on
  timeout, output overflow or Ctrl-C. Outcomes are `passed`, `failed`, `missing_executable`,
  `start_failed`, `timed_out`, `output_limit_exceeded` and `cancelled`.
- The fingerprint covers the verify root's repository, HEAD, the index and the content of changed and
  untracked files that are not ignored. It also covers the manifest digest, exclusions and the private
  ignore rules (`.git/info/exclude`, `core.excludesFile`). Git-ignored files are not inputs. Declare
  generated files that are not ignored in `exclude`: glob patterns where `*` also matches `/`, and a
  trailing `/` matches a directory at any depth, for example `packages/*/dist/`. The task file is excluded
  literally when it lies in the verify root, because the runner rewrites its status. Fingerprinting fails
  closed for a changed submodule or nested repository and for files marked assume-unchanged or
  skip-worktree: commit, clear or exclude them.
- The fingerprint is taken before and after the checks. Evidence goes to `<run>/verification/evidence.json`
  with per-check logs beside it. That evidence is read back and compared with a fresh fingerprint.
- Any completion claim counts as a review request, whatever its case or spelling (`review`, `Done`,
  `ready-for-review`, `completed`, `approved` and similar; see `COMPLETION_CLAIMS` in `src/runner/state.ts`).
- Only if every check passed, nothing changed and the manifest was not edited during the run does the task
  get `review`. The checkpoint then says `review_verified`. Otherwise the task becomes `blocked`, with
  `verification_failed` or `verification_cancelled` (exit 1 or 130). The runner does not switch providers
  and never infers owner approval. A `review` set together with a quota error, a failure or a timeout is
  not verified (`review_unverified`, task `blocked`). Other gates such as `waiting_for_approval` run no
  checks.
- `--check-evidence --task T --verify-manifest PATH` runs no command. It checks that the newest evidence for
  the task still matches the trusted manifest and the current workspace. An edit after the checks makes it
  fail. Pass the same `--write-dir`/`--verify-root`. The PowerShell launcher has `-VerifyManifest`,
  `-VerifyRoot` and `-CheckEvidence`. The evidence digest detects corruption and interrupted writes. It is
  not a signature. Someone with write access to the run directory could rewrite a record, so rerun the
  checks when that matters.
- The handoff gets only a summary: ids, outcomes, exit codes, durations and digests; absolute paths in a
  reason are redacted. Output, arguments and local paths stay in the private run directory. A passed check is evidence for its stated scope, not
  owner approval.

Without `--verify-manifest` the runner behaves as before and a `review` status is unverified.

Capability broker. A sandboxed Codex agent cannot commit, use the package store or reach the network. With
`--broker-policy PATH --broker-log-dir DIR` the runner registers a local MCP server (`src/broker.ts`, stdio
only, no network listener) that offers three narrow tools under an owner-written policy. Design and threat
model: [docs/plans/mcp-capability-broker.md](../docs/plans/mcp-capability-broker.md).

```json
{
  "schema": "agent-handoff/broker-policy",
  "version": 1,
  "repositories": ["/path/to/app-repository"],
  "branch_pattern": "task/[0-9]{3}-[a-z0-9-]+",
  "base_ref": "main",
  "protected_paths": [".husky/", ".githooks/"],
  "git_config": {"core.hooksPath": ".githooks"},
  "git_dir_hooks": {},
  "environment": [],
  "author": {"name": "Owner", "email": "owner@example.invalid"},
  "tools": {
    "commit_task_branch": {"timeout_seconds": 120},
    "add_dependency": {"registry": "https://registry.npmjs.org/", "timeout_seconds": 300},
    "run_trusted_checks": {"timeout_seconds": 1800}
  }
}
```

- Codex only. The broker needs `--codex-mode auto`: `codex exec` cancels every MCP tool call without
  `--approve-for-me`, so the run stops before any model starts otherwise. The automatic reviewer still decides
  each call. Claude runs get no broker.
- Registration uses `-c mcp_servers.broker.*` overrides only (TOML literal strings, so values survive the
  Windows PowerShell shim); no `--trust`, no `codex mcp add`, no user configuration change.
- The policy, like the manifest, must be outside the workspace, its repository and every `--write-dir`; its
  digest is pinned in the server's argv and every call refuses with `POLICY_CHANGED` once the file changes.
  The log directory must be outside them too.
- The broker works in the `--verify-root` repository (the workspace by default; required with `--write-dir`).
  That repository must be on the policy list and on a branch matching `branch_pattern` (not `base_ref`). The
  runner pins that branch and the `base_ref` commit before the model starts.
- A tool is enabled only when it is listed under `tools`. Arguments are validated against closed schemas;
  refusals return `{"refused": true, "code": ..., "reason": ...}` with stable codes.
- `commit_task_branch(paths, message)`: listed files only, on the pinned task branch, with hooks; never push,
  amend, reset or `--no-verify`. Refuses links and junctions, `..`, absolute, drive, UNC and `.git` paths,
  ignored and protected paths, staged changes outside the list, an operation in progress, protected paths that
  differ from the base commit, repository-local Git config outside a safe set unless `git_config` names the
  exact value, and active hooks in the Git directory unless `git_dir_hooks` lists their sha256. The author is
  the policy `author` or the owner's global Git identity.
- `add_dependency(name, exact_version, dev?)`: pnpm, npm or Yarn, from `packageManager` and the lockfile
  (anything ambiguous is refused). Exact versions only, the policy registry, install scripts always disabled
  (packages that need build scripts are out of scope). Package-manager config files and install fields of
  `package.json` (including `devEngines`) must equal the base ref. Every dependency spec, `overrides`,
  `resolutions` and `pnpm.overrides` value must be an exact version, so `peerDependencies` ranges (`^18`),
  `catalog:`, `workspace:`, Git, file, link and URL specs are refused. Every lockfile entry must resolve under the
  policy `registry` or a `lockfile_registries` URL (prefix ending at `/`) with an integrity hash; Yarn classic's
  `registry.yarnpkg.com` mirror counts when the registry is `https://registry.npmjs.org/`. Links at the install
  folders and directly in `node_modules` are refused. A failure restores `package.json` and the lockfile byte for
  byte (not `node_modules`). Returns both diffs and lists unrelated lockfile changes without refusing them.
  `commands` in the policy can name each manager's argv prefix; otherwise the name is found on `PATH`.
- `run_trusted_checks()`: opt-in; runs the `--verify-manifest` checks once and reports outcomes. Advisory: the
  runner's gate still runs after a review request. The checks run outside the sandbox with the same exposure
  as the gate.
- Every call, including refusals and malformed calls, appends one record to `calls.jsonl` in
  `DIR/<run id>/` (commit messages only as hash and length); child output is stored beside it. The directory
  is copied to `<run>/broker/` when the Codex attempt ends. The model gets at most 8 KiB per result.
- Repeating a `request_id` with the same arguments returns the first successful result without repeating the
  side effect (kept in memory for the session); other arguments are refused. Calls run one at a time.

Verify without model calls:

```sh
cd /path/to/agent-handoff
node --test "test/**/*.test.ts"
```

Tests launch fake local CLI processes and exercise file updates and switching without consuming account
quota. Real account-to-account fallback must be reported separately if exercised.

References checked 2026-12-09: [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive/),
[Claude programmatic use](https://code.claude.com/docs/en/headless),
[Claude CLI and auth status](https://code.claude.com/docs/en/cli-reference). Recheck installed CLI help when
changing flags or adapting to a new event schema.
