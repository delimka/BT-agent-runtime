# Later runtime phases

These are planned criteria retained from the studio roadmap. Verification tasks V001-V006 come first.
Consumer-specific role policy stays in BT Labs.

## 2. Validated handoff and recovery

**Problem:** narrative notes can be stale or omit a changed file when a process stops unexpectedly.

Work:

- [ ] Add a versioned handoff record alongside the human-readable note: task/run ID, repository, branch,
  commit, dirty-file summary, completed checks, outstanding blockers and next action.
- [ ] Validate fields, workspace paths and source-tree identity before another provider starts.
- [ ] Record intent and outcome for runner-controlled actions. Use stable IDs to recognize completed actions
  and avoid replaying them during recovery.
- [ ] Inspect surviving child processes and stale locks without killing unrelated work. If ownership or
  state is uncertain, stop with an actionable diagnostic.
- [ ] Keep old handoffs readable or provide an explicit migration path. Reject corrupt records safely.

Completion evidence:

- Interrupt a controlled run before and after a checkpoint; recovery identifies the correct next step.
- A completed runner action is not repeated; incomplete/uncertain actions require diagnosis.
- Changed files and uncommitted owner work survive the handoff.
- Corrupt records, a mismatched repository and stale verification results are detected before resuming.

## 4. Traces and task-level evaluations

**Problem:** subprocess tests establish runner behavior. They do not measure whether real agents finish a
task correctly, or whether a workflow change improves the result.

Work:

- [ ] Version a structured event format: run/task IDs, provider/CLI version, role, status changes, check
  results, tool failures, durations and reported usage. Preserve unknown metrics as unknown.
- [ ] Redact secrets and personal data before writing shareable reports. Keep raw prompts and run logs
  private by default.
- [ ] Build a small evaluation set with manually checked expected outcomes: successful tasks, broken tests,
  interruptions, stale state, approval stops and repeated actions.
- [ ] Record a baseline and repeat runs with the same task/configuration. Reserve cases that are not used
  to tune the workflow; include failures and false positives in the report.
- [ ] Compare task completion, check correctness, recovery success, retries and elapsed time. Report tokens
  only where the provider exposes them; do not convert subscription usage into invented API costs.
- [ ] Keep fake-CLI tests, injected-failure demonstrations and real-provider runs clearly labelled.

Completion evidence:

- A reproducible report states the dataset version, source commit, configuration and number of runs.
- A deliberately introduced regression is detected against the baseline.
- Missing telemetry does not become a zero-cost or zero-error result.
- A shared example contains no credentials, personal paths or private product details.

## 5. Local MCP interface

**Problem:** agents currently work mostly through files and shell commands. A typed interface could make
task operations easier to validate and inspect.

Work:

- [ ] Expose the existing task engine through a local MCP server; keep state and business rules in one
  implementation shared with the runner.
- [ ] Start with narrow tools such as `get_task`, `get_check_results`, `record_handoff` and `request_approval`.
  The agent can request a decision; it cannot grant itself approval.
- [ ] Validate tool arguments, paths, task versions and status transitions. Add timeouts and explicit errors.
- [ ] Detect stale writes and repeated requests with version checks and stable request IDs.
- [ ] Test malformed calls, workspace escape attempts, denied operations and instructions embedded in task
  content. Treat retrieved content as data, not permission.
- [ ] Document permission boundaries. MCP alone does not prevent bypass through another shell or file tool;
  any claimed enforcement also needs the corresponding CLI/OS restrictions.

Completion evidence:

- An agent reads a task, runs the approved workflow and requests review through typed tools.
- Invalid, stale and unauthorized requests fail without mutating state.
- Repeating an accepted request does not duplicate its side effect.
- Tool traces explain which operation ran, against which task version and with which result.
