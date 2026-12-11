// The review gate through the real runner entry point with fake providers and fake checks.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { CHECK_SCRIPT, encode, manifestData } from './helpers.ts';
import { RunnerWorkspace } from './runner-helpers.ts';

let w: RunnerWorkspace;
let owner: string;
let marker: string;
let manifest: string;

beforeEach(() => {
  w = new RunnerWorkspace('gate work & ', true);
  owner = join(w.root, 'owner');
  mkdirSync(owner);
  writeFileSync(w.path('app.txt'), 'implementation');
  marker = join(owner, 'checks-ran.txt');
  manifest = join(owner, 'manifest.json');
});
afterEach(() => w.cleanup());

const verified = (...args: string[]) => w.invoke('--verify-manifest', manifest, ...args);
const ran = () => (existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean) : []);
const check = (id: string, action: string, ...args: string[]) =>
  ({ id, argv: [process.execPath, CHECK_SCRIPT, action, marker, ...args], timeout_seconds: 30 });
const checks = (...entries: object[]) => writeFileSync(manifest, encode(manifestData(entries)));

test('passing checks keep the verified review', () => {
  checks(check('unit', 'pass'), check('lint', 'pass'));
  w.scenario();
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 0, result.stderr);
  assert.deepEqual(w.fields(), { status: 'review', provider: 'claude' });
  assert.deepEqual(ran(), ['pass', 'pass']);
  assert.match(w.shared(), /"status": "review_verified"/);
  assert.ok(!w.shared().includes(owner) && !w.shared().includes(JSON.stringify(owner).slice(1, -1)));
  const checked = verified('--task', 'task.md', '--check-evidence');
  assert.equal(checked.returncode, 0, checked.stderr);
  assert.match(checked.stdout, /"result": "passed"/);
  assert.deepEqual(ran(), ['pass', 'pass']); // Checking evidence runs no command.
  writeFileSync(w.path('app.txt'), 'edited after review');
  const stale = verified('--task', 'task.md', '--check-evidence');
  assert.equal(stale.returncode, 1);
  assert.match(stale.stderr, /workspace changed after checks/);
});

test('an agent claiming success with failing checks is rejected', () => {
  checks(check('unit', 'fail'));
  w.scenario({ mode: 'success', write_files: { 'notes.txt': 'All tests pass.' } });
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 1);
  assert.deepEqual(w.calls(), ['claude']); // A verification failure never switches providers.
  assert.deepEqual(w.fields(), { status: 'blocked', provider: 'claude' });
  assert.match(w.shared(), /"status": "verification_failed"/);
  assert.match(result.stderr, /check unit failed/);
  assert.equal(verified('--task', 'task.md', '--check-evidence').returncode, 1);
});

test('a missing executable and a timeout block review', () => {
  checks({ id: 'missing', argv: ['no-such-check-program-x7'], timeout_seconds: 5 },
    { ...check('slow', 'sleep'), timeout_seconds: 1 });
  w.scenario();
  assert.equal(verified('--task', 'task.md').returncode, 1);
  assert.equal(w.fields().status, 'blocked');
  assert.match(w.shared(), /"outcome": "missing_executable"/);
  assert.match(w.shared(), /"outcome": "timed_out"/);
});

test('an agent editing the manifest is detected', () => {
  checks(check('unit', 'fail'));
  const lenient = JSON.stringify(manifestData([{ id: 'unit', argv: [process.execPath, '-e', '0'], timeout_seconds: 30 }]));
  w.scenario({ mode: 'success', write_files: { [manifest]: lenient } });
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 1);
  assert.equal(w.fields().status, 'blocked');
  assert.match(result.stderr, /manifest changed during the run/);
  assert.deepEqual(ran(), []);
});

test('a tree changed during checks is rejected', () => {
  checks(check('unit', 'touch', 'app.txt'));
  w.scenario();
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 1);
  assert.equal(w.fields().status, 'blocked');
  assert.match(result.stderr, /workspace changed during checks/);
  assert.match(w.shared(), /"app\.txt"/);
});

test('other spellings of completion cannot skip checks', () => {
  checks(check('unit', 'fail'));
  w.scenario({ mode: 'success', set_status: 'Done' });
  assert.equal(verified('--task', 'task.md').returncode, 1);
  assert.equal(w.fields().status, 'blocked');
  assert.deepEqual(ran(), ['fail']);
  checks(check('unit', 'pass'));
  writeFileSync(w.path('task.md'), readFileSync(w.path('task.md'), 'utf8').replace('status: blocked', 'status: in_progress'));
  w.scenario({ mode: 'success', set_status: 'Ready-For-Review' });
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 0, result.stderr);
  assert.equal(w.fields().status, 'review');
});

test('--write-dir requires an explicit --verify-root', () => {
  checks(check('unit', 'pass'));
  w.scenario();
  const app = join(dirname(w.workspace), 'app');
  mkdirSync(app);
  const result = verified('--task', 'task.md', '--write-dir', app);
  assert.equal(result.returncode, 1);
  assert.match(result.stderr, /--verify-root/);
  assert.deepEqual(w.calls(), []);
});

test('an approval gate runs no checks', () => {
  checks(check('unit', 'pass'));
  w.scenario({ mode: 'success', set_status: 'waiting_for_approval' });
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 0, result.stderr);
  assert.equal(w.fields().status, 'waiting_for_approval');
  assert.deepEqual(ran(), []);
});

test('a review with a quota failure is not verified or switched', () => {
  checks(check('unit', 'pass'));
  w.scenario({ mode: 'quota', set_status: 'review' });
  assert.equal(verified('--task', 'task.md').returncode, 1);
  assert.deepEqual(w.calls(), ['claude']);
  assert.equal(w.fields().status, 'blocked');
  assert.match(w.shared(), /"status": "review_unverified"/);
  assert.deepEqual(ran(), []);
});

test('a review before a provider timeout is not verified', () => {
  checks(check('unit', 'pass'));
  w.scenario({ mode: 'timeout', set_status: 'review' });
  assert.equal(verified('--task', 'task.md', '--timeout', '2').returncode, 1);
  assert.equal(w.fields().status, 'blocked');
  assert.match(w.shared(), /"status": "review_unverified"/);
  assert.deepEqual(ran(), []);
});

test('a quota fallback then review is verified once', () => {
  checks(check('unit', 'pass'));
  w.scenario('quota');
  const result = verified('--task', 'task.md');
  assert.equal(result.returncode, 0, result.stderr);
  assert.deepEqual(w.calls(), ['claude', 'codex']);
  assert.deepEqual(w.fields(), { status: 'review', provider: 'codex' });
  assert.deepEqual(ran(), ['pass']);
});

test('an untrusted or malformed manifest starts no model', () => {
  w.scenario();
  const inside = w.path('manifest.json');
  writeFileSync(inside, encode(manifestData([{ id: 'unit', argv: ['x'], timeout_seconds: 1 }])));
  writeFileSync(manifest, '{"schema": "agent-handoff/verification-manifest", "version": 1, "checks": [}');
  for (const path of [inside, manifest]) {
    const command = ['--task', 'task.md', '--verify-manifest', path];
    const result = w.invoke(...command);
    assert.equal(result.returncode, 1, path);
    assert.match(result.stderr.toLowerCase(), /manifest/);
    assert.equal(w.invoke(...command, '--dry-run').returncode, 1);
  }
  assert.deepEqual(w.calls(), []);
  assert.equal(w.fields().status, 'in_progress');
});

test('a --write-dir cannot hold the manifest', () => {
  checks(check('unit', 'pass'));
  w.scenario();
  const result = verified('--task', 'task.md', '--write-dir', owner);
  assert.equal(result.returncode, 1);
  assert.match(result.stderr, /outside the workspace/);
  assert.deepEqual(w.calls(), []);
});

test('checks can run in a separate code repository', () => {
  const app = join(dirname(w.workspace), 'app repo');
  mkdirSync(app);
  spawnSync('git', ['init', '-q', app]);
  writeFileSync(join(app, 'app.ts'), 'export const ready = true;\n');
  checks(check('unit', 'exists', 'app.ts'));
  w.scenario();
  const located = ['--task', 'task.md', '--write-dir', app, '--verify-root', app];
  const result = verified(...located);
  assert.equal(result.returncode, 0, result.stderr);
  assert.equal(w.fields().status, 'review');
  assert.deepEqual(ran(), ['exists']);
  writeFileSync(w.path('notes.txt'), 'task-repository edits are not code inputs here');
  assert.equal(verified(...located, '--check-evidence').returncode, 0);
  writeFileSync(join(app, 'app.ts'), 'export const ready = false;\n');
  const stale = verified(...located, '--check-evidence');
  assert.equal(stale.returncode, 1);
  assert.match(stale.stderr, /workspace changed after checks/);
});

test('--verify-root must be an agent working directory', () => {
  checks(check('unit', 'pass'));
  w.scenario();
  const other = join(dirname(w.workspace), 'elsewhere');
  mkdirSync(other);
  const refused = verified('--task', 'task.md', '--verify-root', other);
  assert.equal(refused.returncode, 1);
  assert.match(refused.stderr, /--verify-root must be/);
  const alone = w.invoke('--task', 'task.md', '--verify-root', w.workspace);
  assert.equal(alone.returncode, 1);
  assert.match(alone.stderr, /requires --verify-manifest/);
  assert.deepEqual(w.calls(), []);
});

test('without a manifest, review is unchanged and unverified', () => {
  w.scenario();
  const result = w.invoke('--task', 'task.md');
  assert.equal(result.returncode, 0, result.stderr);
  assert.equal(w.fields().status, 'review');
  assert.match(w.shared(), /"status": "review"/);
  assert.ok(!w.shared().includes('"verification"'));
});
