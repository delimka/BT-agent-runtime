---
id: T001
status: done
depends_on: [V006]
---
# T001: TypeScript toolchain, shared infrastructure and verification

Owner: BT-agent-runtime. First step of the TypeScript port (decided 2026-12-11).

Work:
- Add `package.json` with exact-pinned dev dependencies only: `typescript` and `@types/node` for
  type-checking. The runtime has no dependencies and runs `.ts` sources directly on Node >= 22.18
  (type stripping), so there is no build step and no compiled output in Git.
- Port `runtime_common` and `verification` to `src/common/` and `src/verification/` with the same rules,
  evidence format and manifest schema.
- Port their tests to `node:test` with fake checks written in JavaScript; keep the layer test.

Done when `npm test` and `npm run typecheck` pass on Windows and Linux, every Python verification test has a
TypeScript counterpart, both implementations parse manifests and fingerprint a tree identically, and evidence
written by TypeScript validates in Python. Python evidence does not validate in TypeScript (Python writes
`30.0`, JavaScript `30`); it fails closed as modified, so checks rerun after the switch.

Status 2026-12-11: implemented in `src/common/` and `src/verification/`; 26 tests (2 platform skips) pass on
Windows / Node 24.19.0. Python and TypeScript fingerprints were identical on a test repository (rename,
staged+unstaged file, non-ASCII and emoji names, exclusions) and on this repository, BT Labs and the Deadline
Calendar app; the Deadline Calendar manifest parsed to the same digest; TypeScript evidence loaded and passed
in Python. CI run 48798259196 (commit 115bb04): typecheck and 26 tests passed on Node 22.18 and 24, Windows and
Ubuntu; Linux skipped only the 2 Windows-only tests, Windows only the POSIX signal test.
