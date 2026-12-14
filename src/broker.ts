// MCP capability broker: a stdio server the runner registers for Codex runs. Not meant to be started by hand.
// Docs: docs/plans/mcp-capability-broker.md, references/runner.md section "Capability broker".

import { main } from './broker/main.ts';

process.exitCode = await main(process.argv.slice(2));
