# Runtime roadmap

Phase 0 is complete: the runner is modular, file-backed and quota-aware. Phase 1 is implemented, tested on
Windows and Linux, and awaits owner review (details below).

## Repository boundary

| Work | Owner |
|---|---|
| Providers, quota, process lifecycle and task state | BT-agent-runtime |
| Verification | BT-agent-runtime; implemented, in review |
| Recovery, generic workflow mechanisms and MCP server | BT-agent-runtime; planned |
| Developer/QA/design roles, app requirements and studio approval policy | BT Labs |
| Runtime snapshot adoption and studio integration | BT Labs |

## Phase 1: independent verification

A successful agent exit and a task set to `review` do not prove required checks passed.
The gate will handle a review request separately, run trusted checks, bind evidence to the code examined
and preserve all other approval stops. The gate is opt-in through `--verify-manifest`; without it a
`review` status is recorded as before and remains unverified.

| Task | Deliverable | Depends on | Status |
|---|---|---|---|
| [V001](docs/backlog/V001-manifest.md) | Trusted manifest and schema | Current runtime | Implemented; in review |
| [V002](docs/backlog/V002-executor.md) | Bounded check executor | V001 | Implemented; in review |
| [V003](docs/backlog/V003-fingerprint.md) | Git workspace fingerprint | V001 | Implemented; in review |
| [V004](docs/backlog/V004-evidence.md) | Versioned evidence records | V002, V003 | Implemented; in review |
| [V005](docs/backlog/V005-runner-gate.md) | Review gate integration | V001-V004 | Implemented; in review |
| [V006](docs/backlog/V006-regressions.md) | Failure and regression coverage | V005 | Windows and Linux run; in review |

After V006 is validated, BT Labs adopts a reviewed commit through
[V007](https://github.com/delimka/BT-labs/blob/main/docs/engineering/backlog/V007-runtime-integration.md).

Phase 1 was built in Python; since T003 it lives in `src/verification/`, separate from the runner:
`manifest.ts`, `executor.ts`, `fingerprint.ts`, `report.ts` and `gate.ts`, which sequences them for one review
request. It uses `src/common/` for process groups, atomic writes, path checks and digests, and never imports
`src/runner/`. `application.ts` calls `gate.ts`; it does not duplicate the layer's rules. The V001-V006 records
below and in the backlog name the Python files of that time.

V006 results (2026-12-11, Windows 11, Python 3.11.0): 92 tests passed, 1 skipped (symbolic links not
permitted for this account). Nine faults were restored one at a time in a copy of the package: skipping
the gate, not comparing evidence freshness, not checking the manifest location, ignoring a manifest edit,
not fingerprinting untracked files, ignoring changes during checks, not checking the evidence digest,
trusting the stored result and not enforcing check timeouts. Each one made targeted tests fail; the
unmodified copy passed. The fault-restoration run was on Windows only.

CI ([run 48784915771](https://github.com/delimka/BT-agent-runtime/actions/runs/48784915771), commit 2d64228): 92 tests passed on
windows-latest and ubuntu-latest with Python 3.10 and 3.13. Windows skipped none; Ubuntu skipped 3
Windows-only tests (batch files, taskkill, locked-file replacement). A smoke run of the gate on this
repository, with its own suite as the check, passed and its evidence re-validated as fresh.

After shared helpers moved to `scripts/runtime_common/` (2026-12-11): 93 tests passed on Windows with 1
skip. The fault run was repeated with two import-direction faults added; all 11 faults were caught and
the unmodified copy passed.

Review of `6828dbc..bb9cfec` (2026-12-11) found 10 issues; all were fixed: Windows PATHEXT lookup,
`--verify-root` for code in a `--write-dir`, a failed read-back stored as a failure, completion claims other
than `review` routed through the gate, a literal task-path exclusion, directory glob exclusions, refusal of
assume-unchanged/skip-worktree entries with fsmonitor disabled and private ignore rules fingerprinted,
SIGKILL for the whole POSIX process group, redacted paths in the summary and `-CheckEvidence` in the
launcher. 103 tests passed on Windows (2 skipped: symbolic links, POSIX signals). The fault run now has
17 faults; all were caught and the unmodified copy passed.
The outcomes still need owner review before a commit is selected for V007.

## Before Phase 2: TypeScript port

Decided 2026-12-11: the runtime moves from Python to TypeScript before Phase 2, so later phases are built
once. The goal is a tool for AI-driven engineering and agent builders that needs no Python. Claude Code and
Codex already run on Node, and the MCP SDK (Phase 5) is first-class in TypeScript. Node >= 22.18 runs the
`.ts` sources directly; TypeScript itself is only a dev dependency for type-checking.

| Task | Deliverable | Depends on | Status |
|---|---|---|---|
| [T001](docs/backlog/T001-typescript-core.md) | Toolchain, shared infrastructure, verification | V006 | Done |
| [T002](docs/backlog/T002-typescript-runner.md) | Runner with the same flags and rules | T001 | Done |
| [T003](docs/backlog/T003-typescript-switch.md) | Switch entry points, remove Python, BT Labs adoption | T002 | Runtime done; BT Labs next |

Behavior and file formats stayed the same; the Python suite was the parity reference until T003 removed it.

## Later phases

| Phase | Runtime work | Consumer work |
|---|---|---|
| 2 | Validated handoff, action identity and recovery | Project-specific recovery decisions |
| 3 | Bounded step/role execution and transitions | Developer/QA roles, review policy and repair limits |
| 4 | Structured traces and task-level evaluation support | Real task sets, baselines and adoption measurements |
| 5 | Local MCP server over the same task engine | Client setup, project tools and access policy |

Detailed recovery, measurement and MCP criteria are in [later phases](docs/plans/runtime-phases.md).

Keep these phases sequential enough to leave a usable runtime after each step. No hosted service or
paid model API is part of this plan. A green check is evidence for its stated scope, not owner approval.
