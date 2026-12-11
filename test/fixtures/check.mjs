// A trusted check for tests. argv: action, marker file outside the workspace, then action arguments.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';

const [action, marker, ...rest] = process.argv.slice(2);
appendFileSync(marker, action + '\n');
if (action === 'pass') {
  console.log('all good');
  process.exit(0);
}
if (action === 'fail') {
  console.log('AssertionError: expected 2, got 3');
  process.exit(3);
}
if (action === 'exit') process.exit(Number(rest[0]));
if (action === 'sleep') setTimeout(() => process.exit(0), 30000);
else if (action === 'touch') {
  writeFileSync(rest[0], 'changed while checks ran');
  process.exit(0);
} else if (action === 'exists') process.exit(existsSync(rest[0]) ? 0 : 4); // Proves the check's directory.
else if (action === 'spam') {
  const chunk = 'x'.repeat(65536);
  const write = () => process.stdout.write(chunk, write);
  write();
} else process.exit(99);
