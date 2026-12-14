# MCP capability broker (design note)

Status: approved and implemented on `task/012-mcp-capability-broker` (section 8 records the decisions and
where the code differs from this draft). Real run pending. First slice of [phase 5, "Local MCP interface"](runtime-phases.md#5-local-mcp-interface).

## 1. Problem and scope

A sandboxed agent (Codex `workspace-write`) can edit files but cannot commit, cannot use the shared package
store and cannot reach the network. Widening the sandbox would hand all of that to every shell command the
model writes. Instead, a local MCP server offers three narrow operations that run outside the sandbox, each
checked against a policy the owner writes:

- `commit_task_branch(paths, message)`
- `add_dependency(name, exact_version)`
- `run_trusted_checks()`

Scope:

- Transport is stdio only. The CLI starts the server as a child process; there is no network listener.
- The mechanism (server, validation, logging, registration in the runner) lives in this repository. Policy
  values (allowed repositories, branch pattern, registry, protected paths) are configuration supplied by the
  consuming project. Nothing project-specific is hardcoded.
- The broker is an extra capability, not a security boundary on its own. It only adds value when the CLI or
  OS sandbox prevents the agent from doing the same thing directly (section 2.3).
- Out of scope for this slice: the task-engine tools from phase 5 (`get_task`, `record_handoff`,
  `request_approval`), push, merge, any network tool other than the package registry.

### Where it fits in the runner

```
runner ──spawns──> claude -p / codex exec ──spawns (stdio)──> broker
   │                                                            │
   └── policy path + digest, run id, task branch, manifest ─────┘ (fixed in the server's argv by the runner)
```

The runner builds the server command line (policy path, expected policy digest, verification manifest path
and digest, workspace, expected branch, run directory) and passes it to the CLI at start-up. The agent sees
only the tool schemas; it cannot change the arguments.

The broker reuses existing modules: `common/paths.ts` and `common/processes.ts`, and for checks the
`verification/` layer (`loadTrusted`, `untrustedRoots`, the executor). It adds a new `broker/` layer that may
import `verification/` and `common/`, never `runner/` (enforced by `test/layers.test.ts`).

## 2. Threat model

The agent is treated as possibly compromised: task content, issue text, dependency READMEs and test output
can all carry injected instructions. Every tool argument is untrusted data.

### 2.1 Threats and mitigations

| Threat | Mitigation |
|---|---|
| Prompt-injected task content asks for something outside the task | Tools have no free-form "command" input. Policy comes only from the owner's file; arguments can narrow an operation, never widen it. |
| Path escape: `..`, absolute paths, drive letters, UNC paths, NUL, leading `-` | Paths must be relative with `/` separators and no `..` segment (same rule as `manifest.ts`). Passed to Git as `:(literal)` pathspecs after `--`. |
| Path escape through symlinks, Windows junctions or other reparse points | Every component of each path is `lstat`ed; any symlink or reparse point is refused. The resolved real path must stay inside the repository root. Checked again immediately before the Git call to narrow the race. |
| Branch spoofing (detached HEAD, `main`, a branch named like the task branch in another repository) | HEAD must be a symbolic ref `refs/heads/<name>`, `<name>` must match the policy pattern and equal the expected branch the runner passed. The repository root must be on the policy's allow list (compared by real path). |
| Hook skipping | The broker never passes `--no-verify`, `-n` or `--no-post-rewrite`, and never sets `core.hooksPath` to an empty directory. |
| Hooks as a sandbox escape | Hooks are code in the agent-writable tree that would now run outside the sandbox. Policy lists protected paths (for example `.husky/`, `.githooks/`); the commit tool refuses to stage them, and refuses to run if a protected path differs from the policy's base ref (default branch). Repository-local Git config that names hook paths, filters, `fsmonitor` or `sshCommand` and differs from the owner's expectation is refused (see open question 4). |
| Lockfile tampering | Before the package manager runs, every dependency spec in `package.json` (all dependency fields, `overrides`, `resolutions`, `pnpm.overrides`) must be an exact registry version, and every lockfile entry must resolve under the policy registry with an integrity hash (no URL elsewhere, Git, file, link, directory or workspace source). The lockfile is checked again after `add` and before the confirming install. These checks read content, independent of the base ref. `add_dependency` returns the manifest and lockfile diffs against the working tree before the call (not HEAD); the commit tool treats the lockfile as an ordinary path, so the reviewer sees every change. |
| Install scripts | Package-manager commands always run with scripts disabled (`--ignore-scripts`, Yarn `skip-build`), with no allow-list exception: root lifecycle scripts would run agent-written files. Packages that need build scripts are out of scope for this slice. Package-manager config files (`.npmrc`, `pnpm-workspace.yaml`, the `pnpm` field) that differ from the base ref cause a refusal. |
| Install folders as a write redirect | `node_modules`, `node_modules/.pnpm`, `.bin`, `.pnpm-store`, `.yarn` and its cache, `.pnp.*`, the manifest, lockfiles and package-manager config must not be links; every link directly in `node_modules` (pnpm makes them) must stay inside `node_modules`. Deeper links inside `node_modules` are not inspected (residual). |
| Files swapped between the check and their use (residual) | Hook files, protected paths, Git config and the hooks directory are checked again immediately before `git commit` starts, and `add_dependency` refuses links again before it writes `package.json` or the lockfile back. A process the agent left running in the sandbox can still change a file after that last check and before Git or the package manager reads it. Accepted, consistent with decision 5 (checks and hooks already run agent-written code outside the sandbox); closing it needs hooks run from a broker-owned copy, which decision 4 excludes. Whether sandbox processes outlive their shell command is to be checked in the real run. |
| Registry substitution | The registry is set from policy on the command line; a project `.npmrc` that differs from the base ref is refused (row above). |
| Manifest tampering | `run_trusted_checks` loads the manifest with the existing `loadTrusted`, which refuses a manifest inside the workspace, its repository or any `--write-dir`. The runner pins its digest; a changed file fails closed. |
| The agent writes the policy file | Same rule as the manifest: the policy must lie outside every agent-writable root, and its digest is pinned in the server argv. |
| Replay and duplicate calls | Each mutating tool accepts an optional `request_id`. The broker keeps a ledger in its log: the same id with the same arguments returns the stored result without repeating the side effect; the same id with different arguments is refused. Calls are serialised by a lock. |
| Log tampering | The run directory is inside the workspace (under the handoff directory), so a sandboxed agent can write to it. The broker hash-chains its log records and reports the chain head on stderr, which the CLI keeps out of the model's reach (unverified for both CLIs). See open question 3. |
| Resource exhaustion | Limits on path count, message length, output returned to the model, and a timeout on every child process; the process tree is stopped on timeout. |

### 2.2 Checks run agent-written code outside the sandbox

`run_trusted_checks` and `add_dependency` (and the commit tool, through hooks) execute code from the
workspace: tests, package scripts, lint plugins. The manifest decides *which* commands run, not *what the
code does*. A test file written by the agent can reach the network or write outside the workspace while the
broker runs it. This is the same exposure the runner's review gate already has after the agent exits, but now
the agent can trigger it mid-session and observe the result.

Proposed mitigation for this slice: document it, keep `run_trusted_checks` opt-in in policy, and log every
run. A stronger option is to run checks under the CLI's own sandbox (`codex sandbox` exists in the installed
Codex CLI) with network off and the package store readable; that is open question 5.

### 2.3 What MCP cannot enforce

The broker only grants capabilities; it removes none. Whatever the agent can do through its own shell or file
tools, it can still do without the broker.

- Codex `workspace-write`: the sandbox is the boundary. The broker gives the agent controlled access to
  operations the sandbox blocks. This is the case the broker is designed for.
- Claude Code in the runner's default `acceptEdits` mode has no OS sandbox. The agent may still run
  `git commit` through Bash when permission rules allow it. To claim any enforcement for Claude, the runner
  must also deny those tools (`--disallowedTools` for the matching Bash patterns, or `--restricted`, which
  removes code-running tools). Bash pattern denial is weak (aliases, scripts, other binaries), so this note
  claims nothing for Claude beyond convenience and logging.
- Any session started with a bypass mode (`--dangerously-*`, `bypassPermissions`) is outside the model. The
  runner already refuses those.

## 3. Tools

Common rules for all tools:

- Arguments are validated against a closed JSON schema (unknown fields refused) before any side effect.
- A refusal is a normal tool result with `isError: true` and a JSON body
  `{"refused": true, "code": "<CODE>", "reason": "<one sentence naming the rule and the offending value>"}`.
  Codes are stable strings, for example `PATH_OUTSIDE_REPOSITORY`, `BRANCH_NOT_ALLOWED`, `POLICY_CHANGED`.
  Values echoed in `reason` are JSON-quoted and truncated to 200 characters.
- Malformed JSON-RPC gets a JSON-RPC error, not a tool result.
- Child processes run with an argv list (no shell), a clean environment (owner allow list plus `PATH`), the
  repository as working directory and the process-group handling from `common/processes.ts`.
- Each call appends one record to `<run>/broker/calls.jsonl`: time, request id, tool, arguments (paths and
  names in full, message hash and length), policy digest, outcome code, duration, child exit codes. Child
  output goes to separate files under `<run>/broker/<call-id>/`. The model receives at most 8 KiB of output
  per call; the rest stays in the log.

### 3.1 `commit_task_branch(paths, message, request_id?)`

Inputs: `paths`, 1–200 workspace-relative paths (files; deletions allowed); `message`, 1–5000 characters,
first line 1–100 characters, no NUL.

Validation, in order:

1. Repository root is on the policy allow list (real path).
2. HEAD is `refs/heads/<name>`, `<name>` matches the policy pattern and equals the runner's expected branch.
   No merge, rebase, cherry-pick or bisect in progress.
3. Each path passes the path rules in section 2.1, is not under `.git/`, is not a protected path, and is not
   ignored by Git.
4. The index holds no staged changes outside `paths` (otherwise they would ride along).
5. Protected paths and repository Git config match the base ref / owner expectation.

Action: `git add -- :(literal)<path>...`, then `git commit -F - -- :(literal)<path>...` with the message on
stdin. Author identity comes from the owner's global Git config or from policy, never from repository-local
config. No `--amend`, `--no-verify`, `--allow-empty`, push, reset or rebase is ever issued.

Refuses: branch not allowed, detached HEAD, operation in progress, path rules, protected path, staged
changes outside the list, nothing to commit, hook failure (returned with the hook output tail), timeout.

Output: `{"commit": "<sha>", "branch": "<name>", "files": [...]}`.

Timeout: 120 s including hooks (policy may lower it).

### 3.2 `add_dependency(name, exact_version, dev?, request_id?)`

Inputs: `name` must match npm package-name rules (optional `@scope/`, lower case, no URL, path or `npm:`
alias); `exact_version` must be a full SemVer version (`1.2.3`, optional pre-release). Ranges, tags
(`latest`), `git+`, `file:`, `link:`, `workspace:` and tarball URLs are refused. `dev` selects dev
dependencies.

Validation: the project's package manager is read from the `packageManager` field and the lockfile; this
slice supports pnpm only and refuses others (`PACKAGE_MANAGER_UNSUPPORTED`). Package-manager config must
match the base ref (section 2.1). The registry comes from policy.

Action: `pnpm add --save-exact [--save-dev] --ignore-scripts <name>@<version>` (npm and Yarn equivalents) with
the policy registry and the user's normal store (so the shared store works). Scripts never run (CTO decision
after QA, 2026-12-14); packages that need build scripts are out of scope. Then `pnpm install --frozen-lockfile --ignore-scripts` confirms the lockfile is consistent.
The broker does not commit; the agent commits through `commit_task_branch`.

Refuses: invalid name or version, unsupported manager, changed package-manager config, resolution failure,
frozen-lockfile mismatch, timeout. On a refusal after files changed, `package.json` and the lockfile are
restored from their pre-call bytes.

Output: `{"package": "...", "version": "...", "manifest_diff": "...", "lockfile_diff": "...",
"other_packages_changed": [...]}`. The full diffs go to the log; if they exceed the output cap the model gets
a truncated copy plus the log path. `other_packages_changed` lists lockfile entries that changed but are not
the new package or its dependencies, so unrelated re-resolution is visible (open question 6).

Timeout: 300 s (policy may change it). Needs network to the registry only.

### 3.3 `run_trusted_checks(request_id?)`

No inputs: the agent cannot choose checks, arguments or working directory.

Validation: the manifest is loaded with `loadTrusted(manifestPath, untrustedRoots(workspace, writeDirs))` and
its digest must equal the one the runner pinned. Policy must enable the tool.

Action: run each check once in the verify root, using the existing executor and timeouts, and write evidence
under `<run>/broker/<call-id>/`.

Output: `{"manifest_digest": "...", "checks": [{"id", "exit_code", "passed", "seconds", "output_tail"}]}`.

The result is advisory. It does not count as review evidence: when the agent requests `review`, the runner
still runs its own gate after the session ends. This keeps one rule for what counts as a pass (`gate.ts`).

Timeout: per check from the manifest, plus an overall cap from policy. The CLI's own tool-call timeout must be
raised to match (section 4).

## 4. Registration and approval

### 4.1 Observed on the installed CLIs (2026-12-14, help output only)

Commands run: `claude --version`, `claude --help`, `claude mcp --help`, `claude mcp add --help`,
`codex --version`, `codex --help`, `codex exec --help`, `codex mcp --help`, `codex mcp add --help`,
`codex mcp list --help`, `codex mcp list --json`, `codex sandbox --help`. No model session was started and no
configuration was changed.

Claude Code `2.1.346`:

- `--mcp-config <configs...>`: "Load MCP servers from JSON files or strings". An inline JSON string avoids
  writing a config file into the agent-writable run directory.
- `--strict-mcp-config`: "Only use MCP servers from --mcp-config, ignoring all other MCP configurations". This
  stops a project `.mcp.json` (agent-writable) from adding servers.
- `--allowedTools` / `--disallowedTools`: lists of tool names allowed or denied.
- `--permission-prompts <host|none>` (default `host`): with `--print`, `none` means "anything that would
  prompt is denied automatically; the permission mode still decides everything else".
- `--restricted`: removes the code-running built-in tools and ignores user, project and local settings;
  `--strict-mcp-config` is needed to skip MCP servers too.
- `claude mcp list/get`: unapproved `.mcp.json` servers are "Pending approval and not connected to".

Codex CLI `0.177.1`:

- `codex exec` has no `--ask-for-approval` flag (the interactive `codex` has `-a on-request|never`). It has
  `--sandbox`, `--approve-for-me` ("route approval requests through automatic review using the workspace-write
  sandbox"), `--ignore-user-config`, `--strict-config` and `--trust`.
- `--trust`: "Save trust for this project and future chats, including MCP commands outside the sandbox.
  Persists even with --ephemeral." It writes persistent user state, so the runner must not pass it. The experiment in 4.3 showed that
  an MCP server runs outside the sandbox without trust.
- `-c key=value` is marked "Deprecated" but still documented, with dotted paths for nested keys. The runner
  already uses `-c` for the model provider.
- `codex mcp add NAME -- COMMAND...` writes user config; `codex mcp list --json` returned `[]` here.
- The Codex binary contains the config keys `mcp_servers`, `tool_timeout_sec`, `startup_timeout_sec`,
  `enabled_tools`, `disabled_tools`, `default_tools_approval_mode` and `approval_mode` (found by searching the
  binary for strings, not documented in help). Their accepted values are unverified.
- `codex sandbox [COMMAND]...` runs a command under the Windows restricted-token sandbox. (A mistaken
  `codex sandbox windows --help` tried to run `windows` inside it and failed to start; nothing changed.)

### 4.2 Proposed registration

Claude (`claude -p`), added by the runner to the existing invocation:

```
--mcp-config '{"mcpServers":{"broker":{"type":"stdio","command":"<node>","args":["<runtime>/src/broker.ts", ...runner-fixed args]}}}'
--strict-mcp-config
--allowedTools mcp__broker__commit_task_branch mcp__broker__add_dependency mcp__broker__run_trusted_checks
--permission-prompts none
```

Pre-allowing the three tools by name is the approval: the owner approved them by writing the policy and
starting the run. `--permission-prompts none` makes any other prompt a denial instead of a hang. Optionally
`--disallowedTools` for Bash `git commit`/`git push`/package-manager patterns (weak, section 2.3).

Codex (`codex exec`), added through `-c` overrides, no user config change:

```
-c mcp_servers.broker.command="<node>"
-c mcp_servers.broker.args=["<runtime>/src/broker.ts", ...]
-c mcp_servers.broker.tool_timeout_sec=<from policy>
-c mcp_servers.broker.startup_timeout_sec=20
```

Approval: in `--sandbox workspace-write` mode every MCP tool call is cancelled (4.3 item 2), so the broker
is usable only with `--approve-for-me`, where the automatic reviewer decides each call, unless a
per-server or per-tool approval setting (`default_tools_approval_mode`, still unverified) approves it.

Only the tools listed in policy are exposed (`enabled_tools` in Codex if it works; for Claude, tools absent
from policy are not advertised by the server at all).

### 4.3 Experiments: results and open items

Items 1–3 were tested on 2026-12-14 with Codex CLI `0.177.1` on Windows 11 (sandbox mode `unelevated`), in
a fresh `git init` workspace Codex had never trusted. A hand-written stdio probe server (about 70 lines) wrote
a marker file to a folder outside the workspace, opened a TCP connection to `registry.npmjs.org:443` (5 s
timeout) and logged its pid, working directory, user and `CODEX*`/`SANDBOX*` environment variable names, both
at start-up and in its one tool, `probe`. Two `codex exec --json` sessions used the runner's flags plus
`-c model_reasoning_effort="low"`, `-c sandbox_workspace_write.network_access=false`,
`-c sandbox_workspace_write.exclude_tmpdir_env_var=true` and `-c sandbox_workspace_write.exclude_slash_tmp=true`
(the user config enables workspace network access and the marker folder lay under the temp directory, so
without these overrides the control would prove nothing). The prompt asked for one `probe` call and one shell
command writing to the same outside folder. No `--trust`, no bypass flag, no `codex mcp add`. The SHA-256 of
the user `config.toml` was identical before and after, its count of `[projects...]` trust entries was
unchanged (no entry for the test workspace), and `codex mcp list --json` still returned `[]`.

| | Run A: `--sandbox workspace-write` | Run B: `--approve-for-me` |
|---|---|---|
| Server start-up: marker outside the workspace | written | written |
| Server start-up: TCP to the registry | connected | connected |
| Server user, environment | the owner's user; no `CODEX*`/`SANDBOX*` variables | same |
| `probe` tool call | cancelled before reaching the server | approved, ran: marker written, TCP connected |
| Shell control (write outside the workspace) | denied (`UnauthorizedAccessException`, exit 1) | denied (same) |

Approval events. Run A, the `mcp_tool_call` item (no request reached the server):

```json
{"type":"mcp_tool_call","server":"probe","tool":"probe","arguments":{},"result":null,
 "error":{"message":"MCP tool call cancelled: interactive approval is unavailable in exec mode"},"status":"failed"}
```

with this on stderr: "This thread is configured to ask a human for approval. `codex exec` runs
non-interactively and immediately rejects approval requests it receives." Run B produced the same
`mcp_tool_call` item with `"status":"completed"` and the server's result; the JSON stream contained no
separate approval or review event, so the automatic reviewer's decision is not visible in the events.

1. **Codex runs the MCP server outside the sandbox without trust: settled, yes.** The server process ran as
   the owner's user with file and network access in both runs; the sandbox applied only to the model's
   shell commands. Consequence: any configured MCP server is a full-privilege process, so the broker's own
   validation is the only boundary for what its tools do.
2. **Approval of MCP tool calls in `codex exec`: settled for the runner's two modes.** With
   `--sandbox workspace-write` every MCP tool call is cancelled (no approval path in exec mode). With
   `--approve-for-me` the call went through the automatic reviewer and was approved; that decision is a model
   judgement, not a rule, and a reviewer may refuse a mutating call such as a commit. **Still open:** whether a
   per-server or per-tool setting (`default_tools_approval_mode`, `tools.<name>.approval_mode`) can approve
   the broker's tools deterministically in sandbox mode, and its accepted values. Not tested, to keep to two
   sessions.
3. **Codex accepts `mcp_servers.*` through `-c`: settled, yes.** `codex mcp list --json` with
   `-c mcp_servers.probe.command="C:/Program Files/nodejs/node.exe"`, a TOML array for `args` with
   forward-slash Windows paths, `tool_timeout_sec=60` and `startup_timeout_sec=20` listed the server with
   those values and did not start it; both sessions then started it from the same overrides. **Still open:**
   whether `--ignore-user-config` keeps user-level servers out (none are configured here, so not testable).
   Also observed: Codex sends a `server/discover` request before `initialize`; the server must answer unknown
   methods with JSON-RPC error `-32601`.

Still unverified (Claude Code and general; each needs one short session):

4. **Claude `-p` with `--mcp-config` + `--strict-mcp-config`** starts an inline server without the
   `.mcp.json` approval step, and a tool absent from `--allowedTools` is denied under `--permission-prompts
   none`. Experiment: two calls, one allowed and one not.
5. **CLI tool-call timeouts.** Codex `tool_timeout_sec` default and maximum; how Claude Code sets the MCP
   tool timeout (not in help). Experiment: a fake tool that sleeps past the default.
6. **Stderr of the server is invisible to the model** in both CLIs (log tamper evidence, section 2.1).
7. **Inline JSON through the Windows PowerShell shim.** The runner starts npm `.cmd` shims via `.ps1`; quotes
   inside `--mcp-config` must survive. Unit test on argv construction plus one real start.

## 5. Dependencies

Recommendation: **no new dependency.** Write a minimal stdio JSON-RPC 2.0 server (about 200–300 lines):
newline-delimited messages, `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `ping`,
JSON-RPC errors, a size limit per message, and protocol-version negotiation pinned to the versions the two
CLIs send.

Why not the official SDK: `@modelcontextprotocol/sdk` 1.32.2 (checked with `npm view`) depends on 17 packages,
including `express`, `hono`, `@hono/node-server`, `cors`, `jose`, `ajv`, `zod` and `eventsource`, about
4.5 MB unpacked before transitive dependencies. Almost all of it serves HTTP transports and OAuth, which this
server must not have. The runtime currently has zero runtime dependencies, and the broker is the component
that runs outside the sandbox, so a smaller audited surface matters more than convenience. Tool schemas are
three small closed objects; validating them by hand matches how `manifest.ts` already validates JSON.

Cost of this choice: protocol changes must be tracked by hand. Mitigation: a conformance test that replays
recorded `initialize`/`tools/call` exchanges from both CLIs (captured in the real run), and the SDK stays the
fallback if the protocol surface grows (for example for phase 5's later tools). If chosen later, pin it
exactly and review the lockfile diff.

## 6. Test plan

All tests run with Node's test runner, fake CLIs and temporary Git repositories; no network, no model.

- **Protocol:** initialize/list/call happy path; malformed JSON; unknown method; oversized message; unknown
  tool; unknown argument field; wrong types.
- **Policy and manifest:** missing policy, policy inside workspace, inside a `--write-dir`, reached through a
  symlink/junction, digest mismatch, malformed policy; same set for the manifest (reusing V001 cases).
- **`commit_task_branch` refusals, one test each:** detached HEAD; `main`; branch not matching pattern;
  branch matching pattern but not the expected one; repository not allowed; merge in progress; absolute path;
  `C:` path; UNC path; `..`; leading `-`; NUL; glob characters committed literally, not expanded; symlink
  component; Windows junction component (Windows CI only); path under `.git/`; ignored file; protected hook
  path; hook file changed from base ref; staged change outside the list; nothing to commit; failing pre-commit
  hook (hook ran, nothing committed); timeout with a sleeping hook. Positive: commit id returned, hook ran,
  only listed files in the commit, no push, history unchanged before the new commit.
- **`add_dependency` refusals:** range, tag, URL, `git+`, `file:`, `npm:` alias, invalid name; unsupported
  package manager; changed `.npmrc` / `pnpm-workspace.yaml`; install script blocked unless on the base ref's
  allow list; failed resolution restores `package.json` and lockfile byte-for-byte. Uses a fake `pnpm` that
  records argv, so the tests check `--save-exact`, `--ignore-scripts` and the registry flag.
- **`run_trusted_checks`:** disabled in policy; manifest digest changed mid-run; passing, failing and
  timed-out checks; output capped; evidence written; the runner's gate still runs after `review`.
- **Replay:** same `request_id` and arguments returns the stored result without a second commit; same id with
  different arguments is refused; concurrent calls serialise.
- **Logging:** every call, including refusals and malformed calls, produces one record; hash chain verifies;
  a modified record breaks it.
- **Runner registration:** `--dry-run` prints the exact argv for both providers; fake `claude` and `codex`
  refuse unknown flag combinations, following the rule that composed arguments are checked against the
  installed CLI before being encoded in fakes.
- **Later, one real run** on a studio task, under Codex `workspace-write`, that commits, adds one dependency
  and runs checks; it also settles the experiments in section 4.3. Reported separately.

## 7. Open questions for the CTO and owner

1. **Codex trust.** Decided: no manual trust and no `--trust`. Not needed: MCP servers run outside the
   sandbox in an untrusted project (4.3 item 1).
2. **Claude scope.** Register the broker for Claude too (convenience, logging), or only for Codex where it
   adds a real capability? If for Claude, also deny Bash `git commit`/`git push` patterns, knowing it is weak?
3. **Log location.** The run directory is agent-writable. Keep the broker log there with a hash chain (as the
   task asks), or write the primary copy to an owner-only directory and copy it into the run directory when
   the attempt ends?
4. **Repository Git config and hooks.** Refuse when repository-local config sets `core.hooksPath`, filters or
   `fsmonitor` differently from the owner's expectation, or always override them with `-c`? Overriding
   `core.hooksPath` conflicts with "no hooks skipped" when the project relies on it.
5. **Sandboxing checks.** Run `run_trusted_checks` (and install scripts) under `codex sandbox` with network
   off, or accept the same exposure as the existing review gate for now?
6. **Unrelated lockfile re-resolution.** Report it (proposed) or refuse and restore?
7. **Package managers.** pnpm only in this slice (the studio's apps), with npm later for other users?
8. **Default branch as base ref.** Comparisons for hooks and package-manager config use the policy's base ref
   (default `main`). Is that the right trust anchor, given that only reviewed merges reach it?

## 8. Decisions and implementation (2026-12-14)

Owner and CTO decisions on section 7: (1) no trust, no `--trust`; (2) Codex only; (3) primary log outside
the workspace in an owner directory, copied into the run directory when the attempt ends, no hash chain;
(4) refuse repository-local config and hooks that differ from the owner's expectation, never override;
(5) no extra sandbox for checks in this slice; (6) report unrelated lockfile changes; (7) pnpm, npm and Yarn;
(8) base ref is the policy default branch. The replay ledger lives in server memory; the log is evidence only.

Scope addition (Founder): runner Codex runs are network-closed by default through per-run overrides
(`sandbox_workspace_write.network_access=false`, `exclude_tmpdir_env_var=true`, `exclude_slash_tmp=true`);
`--codex-network allowed` opts out for one run, and the run record states which was used. Because the temp
directories are then read-only to the sandbox, the Codex process gets `TEMP`/`TMP`/`TMPDIR` in its Git-ignored
run directory. The broker does not rely on Codex passing an environment: at start it points `TEMP`/`TMP`/`TMPDIR`
for itself and every child (Git, hooks, package manager, checks) at `tmp/` in its own log directory.

Where the implementation differs from the draft above:

- The runner refuses to start when the broker is enabled without `--codex-mode auto` (4.3 item 2).
- `-c` values are TOML literal strings (`'...'`). Windows PowerShell 5.1 strips double quotes when an npm
  `.ps1` shim forwards arguments; single quotes survive (tested through a shim). Values containing `'` are
  refused.
- The runner pins the base ref as a commit id at start, so moving the branch ref during the run changes
  nothing. The broker works in the `--verify-root` repository (workspace by default).
- Section 2.1 "log tampering": no hash chain; see decision 3.
- Repository-local Git config: keys outside a fixed safe set (format, line endings, remotes, branch tracking)
  must equal `git_config` in the policy, and every expected key must be present. Hooks: a hooks directory in
  the work tree must be a protected path; active hooks in the Git directory must be listed with their sha256
  in `git_dir_hooks`; a hooks directory elsewhere must not be agent-writable. Protected paths may not contain
  untracked or ignored files, so generated hook folders (husky's `.husky/_`) are refused.
- A failed or timed-out commit restores the index file byte for byte, after removing `index.lock` and
  `next-index-*.lock` files that did not exist before the call (the process tree is already stopped).
- The runner validates the broker registration values before the task status changes; a path with `'` stops
  the run with a usage error. The broker log is copied into a fresh `broker/` folder only when the run
  directory is not a link and the folder does not exist yet.
- Tool results name the full result as `broker log <call>/result.json`, not an owner path.
- Only successful results enter the replay ledger; a refused call can be retried with the same id.
- Unknown tools and malformed `tools/call` params are JSON-RPC errors (-32602); unknown methods -32601.
- `add_dependency` also compares `package.json` install fields (`packageManager`, `pnpm`, `overrides`,
  `resolutions`, `workspaces`, lifecycle scripts and similar) and `.pnpmfile.cjs`, `.yarnrc*`, `.yarn/plugins`,
  `.yarn/releases` with the base ref. `other_packages_changed` is a heuristic: entries removed, or packages
  already present that moved to another version.
- Child processes write to their output file in write mode: Git hooks run by MSYS `sh` on Windows lost all
  output when the handle was opened for append.

Still open for the real run: Codex's handling of `-c ... env.*` and the environment it gives MCP servers;
whether per-tool `approval_mode` makes approval deterministic; tool-call timeouts; Claude items 4-7. Fixed
after QA: the runner no longer passes a bare `-` to `codex exec` (Windows PowerShell `-File` refused it through
the npm shim); Codex reads the prompt from stdin when no prompt argument is given. The runner also no longer
starts PowerShell detached: Windows PowerShell 5.1 without a console exits 0 without running the shim script.
