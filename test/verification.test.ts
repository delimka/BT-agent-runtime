// Verification tests; fake checks only, no model, account or network.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { newProcessGroup, terminateTree } from '../src/common/processes.ts';
import * as executor from '../src/verification/executor.ts';
import { computeFingerprint, differences, FingerprintError } from '../src/verification/fingerprint.ts';
import * as gate from '../src/verification/gate.ts';
import { loadTrusted, type Manifest, ManifestError, MAX_BYTES, parseManifest } from '../src/verification/manifest.ts';
import * as report from '../src/verification/report.ts';
import { encode, GitWorkspace, manifestData } from './helpers.ts';

const WINDOWS = process.platform === 'win32';

describe('manifest', () => {
  const valid = (check: object = {}) =>
    manifestData([{ id: 'unit', argv: ['python', '-m', 'unittest'], timeout_seconds: 60, ...check }]);
  const rejects = (data: unknown, fragment: string) => {
    const raw = Buffer.isBuffer(data) ? data : typeof data === 'string' ? Buffer.from(data, 'utf8') : encode(data);
    assert.throws(() => parseManifest(raw), (error: Error) => error instanceof ManifestError &&
      error.message.includes(fragment), fragment);
  };

  test('a valid manifest loads with defaults and a digest', () => {
    const raw = encode(manifestData([
      { id: 'unit', argv: ['python', '-m', 'unittest'], timeout_seconds: 60 },
      { id: 'lint', argv: ['tools/lint'], cwd: 'app', timeout_seconds: 5.5, expect_exit_code: 1 },
    ], { exclude: ['coverage.xml', 'reports/'] }));
    const loaded = parseManifest(raw);
    assert.deepEqual(loaded.checks.map((check) => check.id), ['unit', 'lint']);
    assert.equal(loaded.checks[0]!.cwd, '.');
    assert.equal(loaded.checks[0]!.expectExitCode, 0);
    assert.equal(loaded.checks[1]!.timeoutSeconds, 5.5);
    assert.deepEqual(loaded.exclude, ['coverage.xml', 'reports/']);
    assert.match(loaded.digest, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(loaded.digest, parseManifest(Buffer.concat([raw, Buffer.from(' ')])).digest);
  });

  test('malformed manifests fail closed', () => {
    const cases: [unknown, string][] = [
      ['{"schema": ', 'not valid JSON'],
      [Buffer.from([0xff, 0xfe]), 'UTF-8'],
      ['[]', 'JSON object'],
      ['{"schema": "agent-handoff/verification-manifest", "schema": "x", "version": 1, "checks": []}', 'repeats the key'],
      [{ ...valid(), extra: 1 }, 'unknown fields'],
      [{ ...valid(), schema: 'other' }, 'schema'],
      [{ ...valid(), version: 2 }, 'Unsupported manifest version'],
      [{ ...valid(), version: true }, 'Unsupported manifest version'],
      ['{"schema": "agent-handoff/verification-manifest", "version": 1.0, "checks": []}', 'Unsupported manifest version'],
      [manifestData([]), '1-64 checks'],
      [valid({ shell: true }), 'unknown fields'],
      [manifestData([{ id: 'unit', argv: ['x'] }]), 'missing: timeout_seconds'],
      [valid({ argv: 'python -m unittest' }), 'shell strings'],
      [valid({ argv: [] }), 'argv must be a list'],
      [valid({ argv: ['python', 3] }), 'argv entries'],
      [valid({ argv: [' '] }), 'argv[0]'],
      [valid({ argv: ['../outside/tool'] }), 'may not leave'],
      [valid({ argv: ['tools\\lint'] }), 'forward slashes'],
      [valid({ cwd: '../other' }), 'may not leave'],
      [valid({ cwd: '/etc' }), 'relative path'],
      [valid({ cwd: 'C:/repo' }), 'relative path'],
      [valid({ timeout_seconds: 0 }), 'timeout_seconds'],
      [valid({ timeout_seconds: true }), 'timeout_seconds'],
      [valid({ timeout_seconds: 10 ** 9 }), 'timeout_seconds'],
      ['{"schema": "agent-handoff/verification-manifest", "version": 1, "checks": [{"id": "u", "argv": ["x"], ' +
        '"timeout_seconds": NaN}]}', 'not valid JSON'],
      [valid({ expect_exit_code: '0' }), 'expect_exit_code'],
      [valid({ expect_exit_code: 1.5 }), 'expect_exit_code'],
      [valid({ id: 'has space' }), 'id must match'],
      [manifestData([valid().checks[0]!, valid().checks[0]!]), 'repeats check ids'],
      [{ ...valid(), exclude: 'reports/' }, 'exclude must be a list'],
      [{ ...valid(), exclude: ['../x'] }, 'may not leave'],
      [{ ...valid(), exclude: ['.'] }, 'may not leave'],
      [{ ...valid(), exclude: ['a', 'a'] }, 'repeats an exclude'],
      [' '.repeat(MAX_BYTES + 1), 'larger than'],
    ];
    for (const [data, fragment] of cases) rejects(data, fragment);
  });
});

describe('trusted manifest location', () => {
  let space: GitWorkspace;
  beforeEach(() => { space = new GitWorkspace(); });
  afterEach(() => space.cleanup());

  test('a manifest inside an agent-writable root is refused', () => {
    const inside = join(space.workspace, 'manifest.json');
    writeFileSync(inside, encode(manifestData([space.check('unit', 'pass')])));
    const writable = join(space.owner, 'shared');
    mkdirSync(writable);
    writeFileSync(join(writable, 'manifest.json'), readFileSync(inside));
    for (const [path, roots] of [[inside, [space.workspace]], [join(writable, 'manifest.json'), [space.workspace, writable]]] as const) {
      assert.throws(() => loadTrusted(path, [...roots]), /outside the workspace/);
    }
    assert.deepEqual(space.ran(), []);
  });

  test('a link into the workspace is refused', (t) => {
    const target = join(space.workspace, 'manifest.json');
    writeFileSync(target, encode(manifestData([space.check('unit', 'pass')])));
    const link = join(space.owner, 'linked.json');
    try {
      symlinkSync(target, link);
    } catch {
      t.skip('symbolic links are not permitted here');
      return;
    }
    assert.throws(() => loadTrusted(link, [space.workspace]), ManifestError);
  });

  test('a missing manifest is refused', () => {
    assert.throws(() => loadTrusted(join(space.owner, 'absent.json'), [space.workspace]), ManifestError);
  });

  test('a trusted manifest loads without running checks', () => {
    const loaded = loadTrusted(space.writeManifest([space.check('unit', 'pass')]), [space.workspace]);
    assert.equal(loaded.checks[0]!.id, 'unit');
    assert.deepEqual(space.ran(), []);
  });
});

describe('executor', () => {
  let space: GitWorkspace;
  beforeEach(() => { space = new GitWorkspace(); });
  afterEach(() => space.cleanup());
  const runOne = (entry: object, options: executor.RunOptions = {}) =>
    executor.runCheck(parseManifest(encode(manifestData([entry]))).checks[0]!, space.workspace,
      join(space.owner, 'logs'), 0, options);

  test('outcomes are distinct', async () => {
    const passed = await runOne(space.check('unit', 'pass'));
    assert.deepEqual([passed.outcome, passed.exit_code], [executor.PASSED, 0]);
    assert.match(passed.diagnostics, /all good/);
    assert.equal(passed.executable, realpathSync.native(process.execPath));
    const failed = await runOne(space.check('unit', 'fail'));
    assert.deepEqual([failed.outcome, failed.exit_code], [executor.FAILED, 3]);
    assert.match(readFileSync(join(space.owner, 'logs', failed.log), 'utf8'), /AssertionError/);
    const expected = await runOne(space.check('unit', 'exit', ['5'], { expect_exit_code: 5 }));
    assert.equal(expected.outcome, executor.PASSED);
    const missing = await runOne({ id: 'unit', argv: ['no-such-check-program-x7'], timeout_seconds: 5 });
    assert.deepEqual([missing.outcome, missing.exit_code], [executor.MISSING_EXECUTABLE, null]);
    const badCwd = await runOne(space.check('unit', 'pass', [], { cwd: 'absent' }));
    assert.equal(badCwd.outcome, executor.START_FAILED);
    assert.deepEqual(space.ran(), ['pass', 'fail', 'exit']);
  });

  test('a timeout stops the check', async () => {
    const started = performance.now();
    const result = await runOne(space.check('slow', 'sleep', [], { timeout_seconds: 1 }));
    assert.deepEqual([result.outcome, result.exit_code], [executor.TIMED_OUT, null]);
    assert.ok(performance.now() - started < 20000);
  });

  test('output is bounded', async () => {
    const result = await runOne(space.check('noisy', 'spam', [], { timeout_seconds: 20 }), { outputLimit: 200000 });
    assert.equal(result.outcome, executor.OUTPUT_LIMIT);
    assert.ok(statSync(join(space.owner, 'logs', result.log)).size <= 200000);
    assert.ok(Buffer.byteLength(result.diagnostics) <= executor.DIAGNOSTIC_BYTES + 4);
  });

  test('cancellation stops only the owned check', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const result = await runOne(space.check('slow', 'sleep'), { signal: controller.signal });
    assert.deepEqual([result.outcome, result.exit_code], [executor.CANCELLED, null]);
    assert.ok(result.duration_seconds < 20);
  });

  test('batch-file metacharacters are refused', { skip: !WINDOWS && 'cmd.exe batch files are Windows-only' }, async () => {
    writeFileSync(join(space.workspace, 'tool.cmd'), '@exit /b 0\r\n');
    const result = await runOne({ id: 'unit', argv: ['./tool.cmd', 'a&calc'], timeout_seconds: 5 });
    assert.equal(result.outcome, executor.START_FAILED);
  });

  test('Windows prefers PATHEXT programs over extensionless scripts', { skip: !WINDOWS && 'PATHEXT lookup is Windows-only' },
    async () => {
      const tools = join(space.owner, 'tools');
      mkdirSync(tools);
      writeFileSync(join(tools, 'npm'), '#!/bin/sh\n'); // Node.js ships this shell script beside npm.cmd.
      writeFileSync(join(tools, 'npm.cmd'), '@exit /b 0\r\n');
      assert.equal(executor.resolveExecutable(join(tools, 'npm'), space.workspace), realpathSync.native(join(tools, 'npm.cmd')));
      const result = await runOne({ id: 'unit', argv: [join(tools, 'npm'), 'test'], timeout_seconds: 10 });
      assert.equal(result.outcome, executor.PASSED, result.diagnostics);
    });

  test('descendants ignoring SIGTERM are killed', { skip: WINDOWS && 'process groups and signals are POSIX-only' },
    async () => {
      const pidFile = join(space.owner, 'child.pid');
      const child = "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[1], String(process.pid)); " +
        'setInterval(() => {}, 1000);';
      const leader = spawn(process.execPath, ['-e', "require('child_process').spawn(process.execPath, ['-e', " +
        'process.argv[1], process.argv[2]], { stdio: "ignore" }); setInterval(() => {}, 1000);', child, pidFile],
      { ...newProcessGroup(), stdio: 'ignore' });
      const deadline = Date.now() + 10000;
      while (!(existsSync(pidFile) && readFileSync(pidFile, 'utf8')) && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 50));
      }
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await terminateTree(leader);
      const stop = Date.now() + 10000;
      for (;;) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        if (Date.now() > stop) {
          process.kill(pid, 'SIGKILL');
          assert.fail('a descendant ignoring SIGTERM survived terminateTree');
        }
        await new Promise((done) => setTimeout(done, 50));
      }
    });
});

describe('fingerprint', () => {
  let space: GitWorkspace;
  beforeEach(() => { space = new GitWorkspace(); });
  afterEach(() => space.cleanup());
  const compute = (digest = 'sha256:m', exclude: string[] = []) => computeFingerprint(space.workspace, digest, exclude);
  const write = (name: string, text: string) => writeFileSync(join(space.workspace, name), text);

  test('tree states are detected reproducibly', () => {
    write('.gitignore', 'build/\n');
    write('app.txt', 'one');
    assert.equal(compute().head, 'unborn');
    space.git('add', '.');
    space.git('commit', '-q', '-m', 'init');
    const clean = compute();
    assert.equal(compute().digest, clean.digest);
    assert.notEqual(clean.head, 'unborn');
    mkdirSync(join(space.workspace, 'build'));
    write('build/out.bin', 'ignored output');
    assert.equal(compute().digest, clean.digest);
    write('app.txt', 'two');
    const dirty = compute();
    assert.notEqual(dirty.digest, clean.digest);
    assert.deepEqual(differences(clean, dirty), ['app.txt']);
    space.git('add', 'app.txt');
    const staged = compute();
    assert.notEqual(staged.digest, dirty.digest);
    assert.ok(differences(dirty, staged).includes('index'));
    write('new.txt', 'a');
    const untracked = compute();
    write('new.txt', 'b');
    assert.notEqual(compute().digest, untracked.digest);
    assert.notEqual(compute('sha256:other').digest, compute().digest);
    assert.notEqual(compute('sha256:m', ['report.xml']).digest, compute().digest);
    unlinkSync(join(space.workspace, 'new.txt'));
    assert.equal(compute().digest, staged.digest);
  });

  test('declared exclusions are not inputs', () => {
    write('app.txt', 'one');
    const exclude = ['coverage.xml', 'reports/'];
    const before = compute('sha256:m', exclude);
    write('coverage.xml', '<generated/>');
    mkdirSync(join(space.workspace, 'reports'));
    write('reports/log.txt', 'generated');
    assert.equal(compute('sha256:m', exclude).digest, before.digest);
    write('coverage.xml.bak', 'not excluded');
    assert.notEqual(compute('sha256:m', exclude).digest, before.digest);
  });

  test('directory patterns and literal task paths', () => {
    mkdirSync(join(space.workspace, 'tasks'));
    const task = join(space.workspace, 'tasks', '[wip] fix.md');
    writeFileSync(task, 'status: review');
    write('tasks/w fix.md', 'source');
    const loaded = parseManifest(encode(manifestData([space.check('unit', 'pass')], { exclude: ['packages/*/dist/'] })));
    const exclude = gate.exclusions(loaded, space.workspace, task);
    const before = compute('sha256:m', exclude);
    writeFileSync(task, 'status: blocked');
    mkdirSync(join(space.workspace, 'packages', 'web', 'dist'), { recursive: true });
    write('packages/web/dist/app.js', 'generated');
    assert.equal(compute('sha256:m', exclude).digest, before.digest);
    write('tasks/w fix.md', 'edited source');
    assert.deepEqual(differences(before, compute('sha256:m', exclude)), ['tasks/w fix.md']);
  });

  test('Git cannot hide edits', () => {
    write('app.txt', 'one');
    space.git('add', '.');
    space.git('commit', '-q', '-m', 'init');
    const clean = compute();
    space.git('update-index', '--assume-unchanged', 'app.txt');
    assert.throws(() => compute(), FingerprintError);
    space.git('update-index', '--no-assume-unchanged', 'app.txt');
    space.git('update-index', '--skip-worktree', 'app.txt');
    assert.throws(() => compute(), FingerprintError);
    space.git('update-index', '--no-skip-worktree', 'app.txt');
    assert.equal(compute().digest, clean.digest);
    mkdirSync(join(space.workspace, '.git', 'info'), { recursive: true });
    writeFileSync(join(space.workspace, '.git', 'info', 'exclude'), 'secret-input.txt\n');
    assert.notEqual(compute().digest, clean.digest);
  });

  test('repository mismatch and a non-Git workspace', () => {
    write('app.txt', 'one');
    const other = new GitWorkspace();
    try {
      writeFileSync(join(other.workspace, 'app.txt'), 'one');
      const here = compute();
      const there = computeFingerprint(other.workspace, 'sha256:m', []);
      assert.notEqual(here.repository, there.repository);
      assert.notEqual(here.digest, there.digest);
    } finally {
      other.cleanup();
    }
    assert.throws(() => computeFingerprint(space.owner, 'sha256:m', []), FingerprintError);
  });
});

describe('evidence', () => {
  let space: GitWorkspace;
  let path: string;
  let trusted: Manifest;
  let runDir: string;
  beforeEach(() => {
    space = new GitWorkspace();
    writeFileSync(join(space.workspace, 'app.txt'), 'one');
    writeFileSync(join(space.workspace, 'task.md'), '---\nstatus: review\nprovider: claude\n---\n');
    path = space.writeManifest([space.check('unit', 'pass')]);
    trusted = loadTrusted(path, [space.workspace]);
    runDir = join(space.owner, 'runs', 'run1');
    mkdirSync(runDir, { recursive: true });
  });
  afterEach(() => space.cleanup());
  const taskFile = () => join(space.workspace, 'task.md');
  const verify = () => gate.verify(space.workspace, 'task.md', path, [space.workspace], trusted.digest, runDir,
    { log: () => {}, taskFile: taskFile() });
  const evidence = () => join(runDir, gate.EVIDENCE_DIRECTORY, report.FILE_NAME);
  const recheck = () => gate.checkEvidence(space.workspace, 'task.md', trusted, evidence(), taskFile())[1];
  const useManifest = (checks: object[]) => {
    writeFileSync(path, encode(manifestData(checks)));
    trusted = loadTrusted(path, [space.workspace]);
  };

  test('a pass is traceable and an edit after checks invalidates it', async () => {
    const record = await verify();
    assert.equal(record.result, report.RESULT_PASSED, String(record.reason));
    const stored = report.loadRecord(evidence());
    assert.equal(stored.manifest.digest, trusted.digest);
    assert.deepEqual(stored.fingerprint_before, stored.fingerprint_after);
    assert.equal(stored.checks[0]!.outcome, executor.PASSED);
    assert.equal(recheck(), null);
    writeFileSync(taskFile(), readFileSync(taskFile(), 'utf8').replace('review', 'blocked')); // The runner's own write.
    assert.equal(recheck(), null);
    writeFileSync(join(space.workspace, 'app.txt'), 'edited after checks');
    assert.equal(recheck(), 'workspace changed after checks');
  });

  test('missing, corrupt and tampered evidence cannot pass', async () => {
    assert.match(String(recheck()), /missing/);
    await verify();
    const text = readFileSync(evidence(), 'utf8');
    writeFileSync(evidence(), text.slice(0, text.length / 2)); // An interrupted non-atomic write.
    assert.match(String(recheck()), /corrupt/);
    const record = JSON.parse(text);
    record.checks[0].duration_seconds = 123.456;
    writeFileSync(evidence(), JSON.stringify(record));
    assert.match(String(recheck()), /modified/);
  });

  test('a rewritten pass with a failing outcome is recomputed', async () => {
    await verify();
    const record = report.loadRecord(evidence());
    record.checks[0]!.outcome = executor.FAILED;
    report.writeRecord(evidence(), record); // A consistent digest does not make the record a pass.
    assert.equal(recheck(), 'check unit failed');
  });

  test('a failed check and a change during checks are failures', async () => {
    useManifest([space.check('unit', 'fail')]);
    let record = await verify();
    assert.equal(record.result, report.RESULT_FAILED);
    assert.match(String(recheck()), /check unit failed/);
    useManifest([space.check('unit', 'touch', ['app.txt'])]);
    record = await verify();
    assert.equal(record.result, report.RESULT_FAILED);
    assert.deepEqual(record.changed_during_checks, ['app.txt']);
    assert.equal(record.reason, 'workspace changed during checks');
  });

  test('another manifest or task is refused', async () => {
    await verify();
    const other = parseManifest(encode(manifestData([space.check('unit', 'pass', [], { timeout_seconds: 31 })])));
    assert.match(String(gate.checkEvidence(space.workspace, 'task.md', other, evidence())[1]), /different manifest/);
    assert.match(String(gate.checkEvidence(space.workspace, 'other.md', trusted, evidence())[1]), /another task/);
  });

  test('a failed read-back is stored as a failure', async () => {
    const record = await verify();
    assert.equal(record.result, report.RESULT_PASSED);
    writeFileSync(join(space.workspace, 'app.txt'), 'changed before the read-back');
    const stale = computeFingerprint(space.workspace, trusted.digest, gate.exclusions(trusted, space.workspace, taskFile()));
    const confirmed = gate.confirm(evidence(), record, trusted, 'task.md', stale);
    assert.equal(confirmed.result, report.RESULT_FAILED);
    const stored = report.loadRecord(evidence());
    assert.deepEqual([stored.result, stored.reason], [report.RESULT_FAILED, 'workspace changed after checks']);
    assert.match(String(recheck()), /checks did not pass/);
  });

  test('the summary is shareable and redacts absolute paths', async () => {
    useManifest([space.check('unit', 'fail')]);
    const shared = JSON.stringify(report.summary(await verify(), [space.workspace, space.owner]));
    assert.ok(!shared.includes('AssertionError'));
    assert.ok(!shared.includes(space.owner) && !shared.includes(JSON.stringify(space.owner).slice(1, -1)));
    assert.match(shared, /"outcome":"failed"/);
    for (const reason of ['manifest unavailable: not found: D:\\owner\\checks.json', 'error at /opt/owner/checks.json']) {
      assert.ok(!String(report.summary({ reason, checks: [] }).reason).includes('owner'));
    }
  });
});
