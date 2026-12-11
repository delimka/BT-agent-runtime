---
id: V001
status: planned
depends_on: []
---
# V001: Verification manifest

Owner: BT-agent-runtime. Next task in Phase 1.

Work:
- Define a versioned schema: command arguments, cwd, timeout and required result.
- Load requirements from an owner-controlled source; reject agent-edited or untrusted replacements.
- Validate paths, unknown fields, duplicates and unsupported versions before execution.

Done when valid examples load and malformed/untrusted manifests fail closed. No checks run while parsing.
Keep parsing in `agent_handoff/verification/manifest.py`. Record the manifest digest for later evidence.
