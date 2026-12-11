// Run one approved file-backed task with bounded Claude/Codex quota fallback.
// Node.js 22.18+ runs this file directly: node src/run-task.ts --help. Docs: references/runner.md.

import { main } from './runner/cli.ts';

process.exitCode = await main(process.argv.slice(2));
