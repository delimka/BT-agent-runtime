// A fake pnpm/npm/yarn for broker tests. Records its argv in pm-calls.jsonl beside this file and acts on
// pm-scenario.json there: {"lockfile": "pnpm-lock.yaml", "mode": "ok|fail_add|fail_confirm|sleep|range"}.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const scenario = JSON.parse(readFileSync(join(here, 'pm-scenario.json'), 'utf8'));
const args = process.argv.slice(2);
appendFileSync(join(here, 'pm-calls.jsonl'), JSON.stringify({ args, cwd: process.cwd(),
  registry: process.env.YARN_NPM_REGISTRY_SERVER ?? null }) + '\n');
const mode = scenario.mode ?? 'ok';
const confirming = args[0] === 'ci' || args[0] === 'install' && !args.some((arg) => arg.includes('@') && !arg.startsWith('-'));
if (confirming) process.exit(mode === 'fail_confirm' ? 1 : 0);
if (mode === 'sleep') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
}
const spec = args.at(-1);
const at = spec.lastIndexOf('@');
const name = spec.slice(0, at);
const version = spec.slice(at + 1);
const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const section = args.includes('--save-dev') || args.includes('--dev') ? 'devDependencies' : 'dependencies';
manifest[section] = { ...(manifest[section] ?? {}), [name]: mode === 'range' ? '^' + version : version };
writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n');
const lockfile = scenario.lockfile ?? 'pnpm-lock.yaml';
const before = existsSync(lockfile) ? readFileSync(lockfile, 'utf8') : 'lockfileVersion: 9.0\n\npackages:\n';
let after = before + '  ' + name + '@' + version + ':\n    resolution: {integrity: sha512-test}\n';
if (scenario.bump) after = after.replace(scenario.bump[0], scenario.bump[1]);
writeFileSync(lockfile, after);
if (mode === 'fail_add') {
  console.log('ERR_PNPM_NO_MATCHING_VERSION');
  process.exit(1);
}
console.log('added 1 package');
