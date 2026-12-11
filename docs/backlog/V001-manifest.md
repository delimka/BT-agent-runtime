---
id: V001
status: in_review
depends_on: []
---
# V001: Verification manifest

Owner: BT-agent-runtime.

Work:
- Define a versioned schema: command arguments, cwd, timeout and required result.
- Load requirements from an owner-controlled source; reject agent-edited or untrusted replacements.
- Validate paths, unknown fields, duplicates and unsupported versions before execution.

Done when valid examples load and malformed/untrusted manifests fail closed. No checks run while parsing.
Keep parsing in `scripts/verification/manifest.py`. Record the manifest digest for later evidence.

Status 2026-12-11: Implemented in `scripts/verification/manifest.py`: JSON schema version 1, location outside the workspace,
repository and `--write-dir` paths, and a digest of the exact bytes parsed. Tests: `ManifestTests`, `TrustedManifestTests`.
