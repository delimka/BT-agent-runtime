# Runtime roadmap

Phase 0 is complete: the runner is modular, file-backed and quota-aware. The last runtime change had
60 passing fake-CLI tests. This ownership/backlog update does not add runtime behavior or rerun that suite.

## Repository boundary

| Work | Owner |
|---|---|
| Providers, quota, process lifecycle and task state | BT-agent-runtime |
| Verification, recovery, generic workflow mechanisms and MCP server | BT-agent-runtime; planned |
| Developer/QA/design roles, app requirements and studio approval policy | BT Labs |
| Runtime snapshot adoption and studio integration | BT Labs |

## Phase 1: independent verification

A successful agent exit and a task set to `review` do not prove required checks passed.
The gate will handle a review request separately, run trusted checks, bind evidence to the code examined
and preserve all other approval stops. No verification modules exist yet.

| Task | Deliverable | Depends on | Status |
|---|---|---|---|
| [V001](docs/backlog/V001-manifest.md) | Trusted manifest and schema | Current runtime | Planned |
| [V002](docs/backlog/V002-executor.md) | Bounded check executor | V001 | Planned |
| [V003](docs/backlog/V003-fingerprint.md) | Git workspace fingerprint | V001 | Planned |
| [V004](docs/backlog/V004-evidence.md) | Versioned evidence records | V002, V003 | Planned |
| [V005](docs/backlog/V005-runner-gate.md) | Review gate integration | V001-V004 | Planned |
| [V006](docs/backlog/V006-regressions.md) | Failure and regression coverage | V005 | Planned |

After V006 is validated, BT Labs adopts a reviewed commit through
[V007](https://github.com/delimka/BT-labs/blob/main/docs/engineering/backlog/V007-runtime-integration.md).

The intended package is `agent_handoff/verification/` with `manifest.py`, `executor.py`,
`fingerprint.py` and `report.py`. `application.py` calls that package; it does not duplicate its rules.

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
