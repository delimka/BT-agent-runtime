// Runner tests through the real entry point; no model, account, API key or network is used.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicWrite } from '../src/common/files.ts';
import { exited, newProcessGroup, terminateTree } from '../src/common/processes.ts';
import { terminalOutcome } from '../src/runner/events.ts';
import { execute } from '../src/runner/processes.ts';
import * as quota from '../src/runner/quota.ts';
import { START, taskState, withRunnerLock } from '../src/runner/state.ts';
import { claudeUsage, codexUsage, RunnerWorkspace } from './runner-helpers.ts';

const WINDOWS = process.platform === 'win32';
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
// Recorded 2026-12-10: Claude Code 2.1.341 stream-json and a Codex 0.130.0 rollout file.
const CLAUDE_STREAM = fileURLToPath(new URL('./fixtures/claude-stream.jsonl', import.meta.url));
const CODEX_ROLLOUT = fileURLToPath(new URL('./fixtures/codex-rollout.jsonl', import.meta.url));
const BEFORE_RESETS = 1796940000; // Earlier than every resets_at in the fixtures.
const lines = (path: string) => readFileSync(path, 'utf8').split('\n');

let w: RunnerWorkspace;
beforeEach(() => { w = new RunnerWorkspace(); });
afterEach(() => w.cleanup());

function classify(records: object[], stderr = '', returncode = 1) {
  writeFileSync(w.path('out.jsonl'), records.map((event) => JSON.stringify(event) + '\n').join(''));
  writeFileSync(w.path('err.log'), stderr);
  return terminalOutcome(w.path('out.jsonl'), w.path('err.log'), returncode);
}

function writeRollout(...events: object[]) {
  const day = w.path('codex-home', 'sessions', '2026', '12', '10');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-earlier.jsonl'), events.map((event) => JSON.stringify(event) + '\n').join(''));
}

function usageCache(data: object | string) {
  mkdirSync(w.path('docs', '.agent-runs'), { recursive: true });
  writeFileSync(w.path('docs', '.agent-runs', 'usage.json'), typeof data === 'string' ? data : JSON.stringify(data));
}

describe('providers and gates', () => {
  test('a copied distribution initializes and runs by absolute path from another directory', () => {
    w.scenario('quota');
    const distribution = realpathSync.native(mkdtempSync(join(tmpdir(), 'handoff distribution ')));
    try {
      const copied = join(distribution, 'skill with spaces');
      cpSync(REPOSITORY, copied, { recursive: true, filter: (source) => {
        const name = relative(REPOSITORY, source).split(/[\\/]/)[0];
        return name !== '.git' && name !== 'node_modules';
      } });
      const argv = ['--workspace', w.workspace, '--handoff', 'docs/copied-HANDOFF.md', '--claude-cli',
        w.path('claude.mjs'), '--codex-cli', w.path('codex.mjs')];
      const entry = join(copied, 'src', 'run-task.ts');
      const initialized = w.run([...argv, '--init'], distribution, entry);
      assert.equal(initialized.returncode, 0, initialized.stderr);
      assert.equal(readFileSync(w.path('docs', 'copied-HANDOFF.md'), 'utf8').replace(/\r\n/g, '\n'),
        readFileSync(join(copied, 'assets', 'HANDOFF.md'), 'utf8').replace(/\r\n/g, '\n'));
      const result = w.run([...argv, '--task', 'task.md'], distribution, entry);
      assert.equal(result.returncode, 0, result.stderr);
      assert.deepEqual(w.calls(), ['claude', 'codex']);
      assert.deepEqual(w.fields(), { status: 'review', provider: 'codex' });
      assert.match(readFileSync(w.path('docs', 'copied-HANDOFF.md'), 'utf8'), /"status": "review"/);
    } finally {
      rmSync(distribution, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  test('a quota switch preserves the task and shared context', () => {
    w.scenario('quota');
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.deepEqual(w.fields(), { status: 'review', provider: 'codex' });
    assert.match(readFileSync(w.path('task.md'), 'utf8'), /Keep this handoff\./);
    assert.match(readFileSync(w.path('codex.received.txt'), 'utf8'), /HANDOFF\.md/);
    const shared = w.shared();
    assert.match(shared, /"status": "review"/);
    assert.equal(shared.split(START).length - 1, 1);
  });

  test('both quotas stop without a loop', () => {
    w.scenario('quota', 'quota');
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 75, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.deepEqual(w.fields(), { status: 'waiting_for_quota', provider: 'codex' });
    assert.ok(!existsSync(w.path('docs', '.agent-runs', 'runner.lock')));
  });

  test('reverse direction', () => {
    w.scenario('success', 'quota');
    const result = w.invoke('--task', 'task.md', '--start', 'codex');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['codex', 'claude']);
  });

  test('a permission failure does not change provider', () => {
    w.scenario('failure');
    assert.equal(w.invoke('--task', 'task.md').returncode, 1);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'blocked');
  });

  test('an approval gate survives quota', () => {
    w.scenario('approval');
    assert.equal(w.invoke('--task', 'task.md').returncode, 1);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'waiting_for_approval');
  });

  test('retries and quoted limits do not trigger fallback', () => {
    w.scenario('retry');
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
  });

  test('an API login cannot start a model', () => {
    w.scenario({ auth: 'api_key' });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 1);
    assert.deepEqual(w.calls(), []);
    assert.match(result.stderr, /subscription login/);
  });

  test('an API environment is refused without leaking its value', () => {
    w.scenario();
    w.env['ANTHROPIC_API_KEY'] = 'test-secret-never-print';
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 1);
    assert.deepEqual(w.calls(), []);
    assert.ok(!(result.stdout + result.stderr).includes('test-secret-never-print'));
  });

  test('a timeout does not switch and releases the lock', () => {
    w.scenario('timeout');
    const result = w.invoke('--task', 'task.md', '--timeout', '0.5');
    assert.equal(result.returncode, 1, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'blocked');
    assert.ok(!existsSync(w.path('docs', '.agent-runs', 'runner.lock')));
  });

  test('an existing gate cannot start a model', () => {
    w.scenario();
    taskState(w.path('task.md'), 'waiting_for_approval', 'claude');
    assert.equal(w.invoke('--task', 'task.md').returncode, 1);
    assert.deepEqual(w.calls(), []);
  });

  test('a task cannot escape the workspace', () => {
    w.scenario();
    const result = w.invoke('--task', '../outside.md');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /inside the workspace/);
    assert.deepEqual(w.calls(), []);
  });

  test('initialization preserves the narrative and ignores state', () => {
    writeFileSync(w.path('docs', 'HANDOFF.md'), 'Owner context must survive.\n');
    const result = w.invoke('--init');
    assert.equal(result.returncode, 0, result.stderr);
    assert.equal(w.shared(), 'Owner context must survive.\n');
    const ignored = spawnSync('git', ['check-ignore', 'docs/HANDOFF.md', 'docs/.agent-runs/log'],
      { cwd: w.workspace, encoding: 'utf8' });
    assert.equal(ignored.stdout.trim().split('\n').length, 2);
  });

  test('the lock blocks a second writer', async () => {
    w.scenario();
    const result = await withRunnerLock(w.path('docs', '.agent-runs'), async () => w.invoke('--task', 'task.md'));
    assert.equal(result.returncode, 1);
    assert.deepEqual(w.calls(), []);
  });

  test('a dry run changes no state', () => {
    w.scenario();
    const task = readFileSync(w.path('task.md'));
    const shared = readFileSync(w.path('docs', 'HANDOFF.md'));
    const result = w.invoke('--task', 'task.md', '--dry-run');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(readFileSync(w.path('task.md')), task);
    assert.deepEqual(readFileSync(w.path('docs', 'HANDOFF.md')), shared);
    assert.deepEqual(w.calls(), []);
  });

  test('unignored state cannot start a model', () => {
    w.scenario();
    writeFileSync(w.path('.gitignore'), '');
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /Git-ignored/);
    assert.deepEqual(w.calls(), []);
  });

  test('local settings cannot add bypass options', () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({ dangerous: true }));
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /Local settings support only/);
    assert.deepEqual(w.calls(), []);
  });

  test('initialization refuses a tracked handoff', () => {
    spawnSync('git', ['add', '-f', 'docs/HANDOFF.md'], { cwd: w.workspace });
    const result = w.invoke('--init');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /untracked private/);
  });

  test('local settings select CLIs without explicit flags', () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({
      claude_cli: w.path('claude.mjs'), codex_cli: w.path('codex.mjs'), claude_mode: 'auto' }));
    const result = w.run(['--workspace', w.workspace, '--task', 'task.md']);
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
  });

  test('a timeout preserves a new approval gate', () => {
    w.scenario('approval_timeout');
    const result = w.invoke('--task', 'task.md', '--timeout', '0.5');
    assert.equal(result.returncode, 1, result.stderr);
    assert.equal(w.fields().status, 'waiting_for_approval');
    assert.deepEqual(w.calls(), ['claude']);
  });

  // Any status outside the resumable allowlist is a gate.
  test('a custom gate status survives quota without a switch', () => {
    for (const gate of ['needs_approval', 'parked', 'cancelled']) {
      taskState(w.path('task.md'), 'in_progress', 'claude');
      rmSync(w.path('calls.txt'), { force: true });
      w.scenario({ mode: 'quota', set_status: gate });
      const result = w.invoke('--task', 'task.md');
      assert.equal(result.returncode, 1, result.stderr);
      assert.deepEqual(w.calls(), ['claude']);
      assert.deepEqual(w.fields(), { status: gate, provider: 'claude' });
      assert.ok(w.shared().includes('"status": "' + gate + '"'));
    }
  });

  test('a custom gate status survives an ordinary failure', () => {
    w.scenario({ mode: 'failure', set_status: 'awaiting_owner' });
    assert.equal(w.invoke('--task', 'task.md').returncode, 1);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'awaiting_owner');
  });

  test('a custom gate status survives a timeout', () => {
    w.scenario({ mode: 'timeout', set_status: 'parked' });
    const result = w.invoke('--task', 'task.md', '--timeout', '1');
    assert.equal(result.returncode, 1, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'parked');
  });

  test('an existing custom gate cannot start a model', () => {
    w.scenario();
    taskState(w.path('task.md'), 'frozen', 'claude');
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /stopping gate: frozen/);
    assert.deepEqual(w.calls(), []);
  });

  // A lock removed during the run does not turn success into failure.
  test('a missing lock on release is tolerated', () => {
    w.scenario({ mode: 'success', remove_lock: true });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.equal(w.fields().status, 'review');
  });
});

describe('terminal events', () => {
  test('terminal success clears a prior retry error', () => {
    assert.equal(classify([{ type: 'error', code: 'rate_limit' }, { type: 'turn.completed' }], '', 0), 'success');
  });

  test('a terminal ordinary error clears a prior quota retry', () => {
    assert.equal(classify([{ type: 'error', code: 'rate_limit' },
      { type: 'turn.failed', error: { code: 'server_error' } }]), 'failed');
  });

  test('a stale stderr limit cannot override the final error', () => {
    assert.equal(classify([{ type: 'turn.failed', error: { code: 'server_error' } }],
      'Rate limit exceeded earlier; retrying.\n'), 'failed');
  });

  // Structured Claude quota is not overridden by later result text; current phrasing is matched.
  test('structured Claude quota survives result text and switches', () => {
    w.scenario({ mode: 'custom', stdout: [
      { type: 'assistant', error: 'rate_limit', message: { content: [] } },
      { type: 'result', is_error: true, subtype: 'success', result: '5-hour limit reached ∙ resets 3pm' }] });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.equal(classify([{ type: 'assistant', error: 'rate_limit' },
      { type: 'result', is_error: true, subtype: 'success', result: 'API Error: unrelated' }]), 'quota');
  });

  test('current Claude quota messages are quota', () => {
    for (const text of ['5-hour limit reached ∙ resets 3pm', 'Weekly limit reached ∙ resets Mon 9am',
      "You're out of extra usage ∙ resets 3pm", 'Your org is out of usage · add funds',
      "You've hit your session limit", 'Claude AI usage limit reached|1765000000',
      'You’ve hit your usage limit. Upgrade to Pro']) {
      assert.equal(classify([{ type: 'result', is_error: true, subtype: 'success', result: text }]), 'quota', text);
    }
  });

  test('server throttling is not quota', () => {
    const message = 'Server is temporarily limiting requests (not your usage limit)';
    assert.equal(classify([
      { type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: message }] } },
      { type: 'result', is_error: true, subtype: 'success', result: message }]), 'failed');
    assert.equal(classify([{ type: 'assistant', error: 'rate_limit' },
      { type: 'result', is_error: true, subtype: 'success', result: message }]), 'failed');
  });

  // Transient retry logs and third-party rate limits are not provider quota.
  test('a Codex transient rate limit in stderr does not switch', () => {
    w.scenario('success', { mode: 'custom', stderr: 'WARN rate limit exceeded; sleeping.\n', exit: 1 });
    assert.equal(w.invoke('--task', 'task.md', '--start', 'codex').returncode, 1);
    assert.deepEqual(w.calls(), ['codex']);
    assert.equal(w.fields().status, 'blocked');
  });

  test('a third-party rate limit result does not switch', () => {
    w.scenario({ mode: 'custom', stdout: [
      { type: 'result', is_error: true, subtype: 'success', result: 'GitHub API rate limit exceeded' }] });
    assert.equal(w.invoke('--task', 'task.md').returncode, 1);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'blocked');
  });

  test('transcript text mentioning a limit is not quota', () => {
    const transcript = { type: 'item.completed', item: { type: 'agent_message', text: "You've hit your usage limit" } };
    assert.equal(classify([transcript]), 'failed');
    assert.equal(classify([{ type: 'assistant', message: { content: [{ type: 'text', text: '5-hour limit reached' }] } }]),
      'failed');
    // Text after the terminal failure does not relabel it either.
    assert.equal(classify([{ type: 'turn.failed', error: { code: 'server_error' } }, transcript]), 'failed');
  });

  test('only the final stderr line is classified', () => {
    assert.equal(classify([], "ERROR: You've hit your usage limit. Try again later.\n"), 'quota');
    assert.equal(classify([], "You've hit your usage limit\nERROR: build failed\n"), 'failed');
  });

  test('Codex text quota switches', () => {
    w.scenario('success', { mode: 'custom', stdout: [{ type: 'error', message: 'Reconnecting... 1/5' },
      { type: 'turn.failed', error: { message: 'You’ve hit your usage limit. Try again in 2 hours.' } }] });
    const result = w.invoke('--task', 'task.md', '--start', 'codex');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['codex', 'claude']);
  });
});

describe('permission modes and environment', () => {
  test('an unconfigured Claude mode is explicit and safe', () => {
    w.scenario();
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    const argv: string[] = JSON.parse(readFileSync(w.path('claude.argv.json'), 'utf8'));
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'acceptEdits');
    taskState(w.path('task.md'), 'in_progress', 'claude');
    const dry = w.invoke('--task', 'task.md', '--dry-run');
    assert.equal(dry.returncode, 0, dry.stderr);
    assert.ok(dry.stdout.includes('"--permission-mode", "acceptEdits"'));
  });

  test('an unsupported default mode is refused before a model', () => {
    w.scenario();
    for (const invocation of [['--task', 'task.md'], ['--task', 'task.md', '--dry-run'], ['--doctor']]) {
      const result = w.invoke('--claude-mode', 'default', ...invocation);
      assert.equal(result.returncode, 1, invocation.join(' '));
      assert.match(result.stderr, /does not list permission mode default/);
    }
    assert.deepEqual(w.calls(), []);
    assert.equal(w.fields().status, 'in_progress');
  });

  test('a listed default mode is accepted', () => {
    w.scenario({ mode: 'success', modes: ['default', 'acceptEdits'] });
    const result = w.invoke('--claude-mode', 'default', '--task', 'task.md', '--dry-run');
    assert.equal(result.returncode, 0, result.stderr);
    assert.ok(result.stdout.includes('"--permission-mode", "default"'));
  });

  test('bypass mode is refused', () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({ claude_mode: 'bypassPermissions' }));
    for (const extra of [[], ['--dry-run']]) {
      const result = w.invoke('--task', 'task.md', ...extra);
      assert.equal(result.returncode, 1);
      assert.match(result.stderr, /bypass modes are refused/);
    }
    assert.equal(w.invoke('--claude-mode', 'bypassPermissions', '--task', 'task.md').returncode, 1);
    assert.deepEqual(w.calls(), []);
  });

  // Gateway/token variables are refused without echoing values.
  test('a gateway environment is refused without leaking its value', () => {
    w.scenario();
    for (const name of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'CODEX_API_KEY']) {
      const env = { ...w.env };
      w.env[name] = 'https://secret-gateway.invalid/never-print';
      try {
        for (const extra of [['--task', 'task.md'], ['--doctor']]) {
          const result = w.invoke(...extra);
          assert.equal(result.returncode, 1);
          assert.ok(result.stderr.includes(name));
          assert.ok(!(result.stdout + result.stderr).includes('never-print'));
        }
      } finally {
        w.env = env;
      }
    }
    assert.deepEqual(w.calls(), []);
  });
});

describe('process control', () => {
  test('a failed taskkill still kills the direct child', { skip: !WINDOWS && 'taskkill is Windows-only' }, async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { ...newProcessGroup(), stdio: 'ignore' });
    await new Promise((done) => child.once('spawn', done));
    try {
      await assert.rejects(terminateTree(child, 'no-such-taskkill-x7'));
      assert.ok(exited(child));
    } finally {
      if (!exited(child)) child.kill();
    }
  });

  // A briefly locked target (sync client, editor) is retried instead of failing.
  test('atomic writes retry a briefly locked target', { skip: !WINDOWS && 'open files block replacement only on Windows' },
    async () => {
      const target = w.path('locked.md');
      writeFileSync(target, 'old\n');
      // Node opens files with delete sharing, so hold the lock from PowerShell, which does not.
      const holder = spawn('powershell', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        // .NET calls only: a cmdlet such as Start-Sleep can load its module for seconds on a cold machine.
        '$f = [IO.File]::Open($env:LOCK_TARGET, "Open", "Read", "Read"); [Console]::Out.WriteLine("locked"); ' +
        '[Console]::Out.Flush(); [Threading.Thread]::Sleep(300); $f.Close()'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, LOCK_TARGET: target } });
      let output = '';
      await new Promise<void>((done, fail) => {
        const timer = setTimeout(() => fail(new Error('PowerShell did not lock the file: ' + output)), 20000);
        holder.stdout.on('data', (data) => {
          output += String(data);
          if (output.includes('locked')) {
            clearTimeout(timer);
            done();
          }
        });
        holder.stderr.on('data', (data) => { output += String(data); });
      });
      const started = performance.now();
      atomicWrite(target, 'new\n');
      assert.ok(performance.now() - started > 100);
      assert.equal(readFileSync(target, 'utf8'), 'new\n');
      assert.deepEqual(readdirSync(w.workspace).filter((name) => name.startsWith('.locked.md')), []);
      await new Promise((done) => holder.once('exit', done));
    });

  // QA 005 finding 1: a failing usage check never leaves the agent running.
  test('a failing usage check stops the child', async () => {
    const run = w.path('run');
    mkdirSync(run);
    const pidFile = w.path('child.pid');
    const command = [process.execPath, '-e',
      "require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)", pidFile];
    const brokenWatch = () => {
      if (!existsSync(pidFile)) return null;
      throw new Error('usage check failed');
    };
    await assert.rejects(execute(command, '', w.workspace, run, 'claude', 30, { watch: brokenWatch, poll: 0.1 }),
      /usage check failed/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'the provider process survived');
  });
});

describe('usage thresholds', () => {
  // Recorded samples: Claude utilization is a 0-1 fraction; Codex used_percent is 0-100.
  test('a recorded Claude rate limit event is parsed', () => {
    const windows = quota.usageFromLines(lines(CLAUDE_STREAM));
    assert.deepEqual(windows, { five_hour: { used: 0.32, resets_at: 1796947200 },
      seven_day: { used: 0.78, resets_at: 1797184800 } });
    assert.equal(quota.overThreshold(windows, 0.85, BEFORE_RESETS), null);
    assert.match(String(quota.overThreshold(windows, 0.75, BEFORE_RESETS)), /seven_day 78%/);
  });

  test('a recorded Codex rollout uses the latest token count', () => {
    const windows = quota.usageFromLines(lines(CODEX_ROLLOUT));
    assert.deepEqual(windows, { five_hour: { used: 0.99, resets_at: 1796945135 },
      seven_day: { used: 0.04, resets_at: 1797533651 } });
    assert.match(String(quota.overThreshold(windows, 0.85, BEFORE_RESETS)), /five_hour 99%/);
    // After the reset time the window counts as unused.
    assert.equal(quota.overThreshold(windows, 0.85, 1796945135), null);
  });

  test('Codex stdout token counts and a rejected Claude window are parsed', () => {
    const stdout = { type: 'token_count', rate_limits: {
      primary: { used_percent: 50.0, window_minutes: 300, resets_at: null } } };
    assert.deepEqual(quota.usageFromEvent(stdout), { five_hour: { used: 0.5, resets_at: null } });
    const rejected = { type: 'rate_limit_event', rate_limit_info: {
      status: 'rejected', rateLimitType: 'five_hour', resetsAt: Date.now() / 1000 + 3600 } };
    assert.equal(quota.usageFromEvent(rejected)['five_hour']!.used, 1.0);
    assert.deepEqual(quota.usageFromLines(['not json rate_limit', '[]']), {});
  });

  test('provider order prefers weekly headroom and skips spent windows', () => {
    const claude = quota.usageFromLines(lines(CLAUDE_STREAM));
    const codex = quota.usageFromLines(lines(CODEX_ROLLOUT));
    const afterCodexReset = 1796945135;
    const usage = { claude, codex };
    const both = ['claude', 'codex'];
    const headroom = (clock: number) => ({ clock, byHeadroom: true });
    assert.deepEqual(quota.orderProviders(both, usage, 0.85, headroom(afterCodexReset)), ['codex', 'claude']);
    // Without the explicit option the requested order stands.
    assert.deepEqual(quota.orderProviders(both, usage, 0.85, { clock: afterCodexReset }), ['claude', 'codex']);
    // Codex's five-hour window is spent before its reset: Claude goes first despite less weekly headroom.
    assert.deepEqual(quota.orderProviders(both, usage, 0.85, headroom(BEFORE_RESETS)), ['claude', 'codex']);
    // Unknown weekly usage keeps the requested order.
    assert.deepEqual(quota.orderProviders(both, { claude: {}, codex }, 0.85, headroom(afterCodexReset)), ['claude', 'codex']);
    // A single listed provider is never joined by another.
    assert.deepEqual(quota.orderProviders(['codex'], usage, 0.85, headroom(afterCodexReset)), ['codex']);
  });

  test('a provider over the threshold is not started', () => {
    w.scenario('quota');
    writeRollout(codexUsage(97.0, 10.0));
    const result = w.invoke('--task', 'task.md', '--start', 'codex');
    assert.equal(result.returncode, 75, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.deepEqual(w.fields(), { status: 'waiting_for_quota', provider: 'claude' });
    assert.match(result.stdout, /codex: skipped, five_hour 97% used/);
  });

  test('weekly headroom chooses the first provider only with --order headroom', () => {
    w.scenario();
    writeRollout(codexUsage(10.0, 20.0));
    usageCache({ claude: { windows: { seven_day: { used: 0.7, resets_at: Date.now() / 1000 + 3600 } } } });
    const result = w.invoke('--task', 'task.md', '--order', 'headroom');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['codex']);
  });

  test('--start is honored when its usage is below the threshold', () => {
    w.scenario();
    writeRollout(codexUsage(10.0, 20.0));
    usageCache({ claude: { windows: { seven_day: { used: 0.7, resets_at: Date.now() / 1000 + 3600 } } } });
    const result = w.invoke('--task', 'task.md', '--start', 'claude');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
  });

  test('both over the threshold starts no model', () => {
    w.scenario();
    writeRollout(codexUsage(20.0, 90.0));
    usageCache({ claude: { windows: { five_hour: { used: 0.95, resets_at: Date.now() / 1000 + 3600 } } } });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 75, result.stderr);
    assert.deepEqual(w.calls(), []);
    assert.equal(w.fields().status, 'waiting_for_quota');
    assert.deepEqual(w.attempts().map((attempt) => attempt['status']), ['skipped_quota_threshold', 'skipped_quota_threshold']);
  });

  test('a threshold during a run checkpoints and switches', () => {
    w.scenario({ usage: [claudeUsage(0.40, 0.88)], await_stop: true });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '0.1');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.deepEqual(w.fields(), { status: 'review', provider: 'codex' });
    const first = w.attempts()[0]!;
    assert.equal(first['status'], 'quota_threshold');
    assert.match(String(first['reason']), /seven_day 88% used \(threshold 85%\)/);
    assert.match(readFileSync(w.path('claude.received.txt'), 'utf8'), /quota-threshold\.txt/);
    const saved = JSON.parse(readFileSync(w.path('docs', '.agent-runs', 'usage.json'), 'utf8'));
    assert.equal(saved.claude.windows.seven_day.used, 0.88);
  });

  test('a Codex rollout threshold during a run switches', () => {
    w.scenario('success', { rollout: [codexUsage(86.0, 5.0)], await_stop: true });
    const result = w.invoke('--task', 'task.md', '--start', 'codex', '--usage-poll', '0.1');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['codex', 'claude']);
    assert.equal(w.attempts()[0]!['status'], 'quota_threshold');
  });

  test('an agent ignoring the stop request is stopped after the grace period', () => {
    w.scenario({ usage: [claudeUsage(0.90, 0.10)], mode: 'timeout' });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '0.1', '--quota-grace', '0.3');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.equal(w.attempts()[0]!['status'], 'quota_threshold');
  });

  test('the threshold is configurable by flag and environment', () => {
    w.scenario({ usage: [claudeUsage(0.60, 0.10)], await_stop: true });
    w.env[quota.THRESHOLD_ENV] = '0.5';
    const result = w.invoke('--task', 'task.md', '--usage-poll', '0.1');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    for (const value of ['0', '1.5', 'many']) {
      w.env[quota.THRESHOLD_ENV] = value;
      assert.equal(w.invoke('--task', 'task.md').returncode, 2, value);
    }
    assert.equal(w.invoke('--task', 'task.md', '--quota-threshold', '0').returncode, 2);
  });

  test('finished work after the threshold keeps the review gate', () => {
    w.scenario({ usage: [claudeUsage(0.90, 0.10)] });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '5');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'review');
  });

  test('an agent setting waiting_for_quota switches', () => {
    w.scenario({ mode: 'success', set_status: 'waiting_for_quota' });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.equal(w.attempts()[0]!['reason'], 'agent set waiting_for_quota');
  });

  // QA 005 finding 2: a damaged usage cache is ignored with a warning, also under --dry-run.
  test('a damaged usage cache is ignored', () => {
    w.scenario();
    for (const content of ['not json', '[1, 2]', '{"claude": []}', '{"claude": {"windows": {"five_hour": "x"}}}',
      '{"claude": {"windows": {"five_hour": {"used": "high"}}}}']) {
      usageCache(content);
      const dry = w.invoke('--task', 'task.md', '--dry-run');
      assert.equal(dry.returncode, 0, dry.stderr);
      assert.match(dry.stderr, /Ignoring unreadable usage cache/, content);
    }
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
  });

  // QA 005 finding 3: usage seen only after a failed run does not relabel the failure.
  test('a failure without a stop request keeps the real outcome', () => {
    w.scenario({ usage: [claudeUsage(0.95, 0.10)], mode: 'failure' });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '5');
    assert.equal(result.returncode, 1, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'blocked');
    assert.equal(w.attempts()[0]!['status'], 'failed');
    assert.ok(!('reason' in w.attempts()[0]!));
  });

  // QA 007: a threshold stop request must not hide an ordinary terminal failure.
  test('a failure after a stop request keeps the real outcome', () => {
    w.scenario({ usage: [claudeUsage(0.95, 0.10)], mode: 'failure', await_stop: true });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '0.05', '--quota-grace', '5');
    assert.match(result.stdout, /asked the agent to checkpoint and stop/);
    assert.equal(result.returncode, 1, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.equal(w.fields().status, 'blocked');
    assert.equal(w.attempts()[0]!['status'], 'failed');
  });

  // QA 005 finding 4: a cached window without a reset time cannot block a provider forever.
  test('a cached window without a reset time expires', () => {
    w.scenario();
    usageCache({ claude: { windows: { five_hour: { used: 0.95, resets_at: null } } } });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['claude']);
    assert.ok(!result.stdout.includes('skipped'));
  });
});



describe('attempt isolation and Codex approval review', () => {
  for (const first of ['claude', 'codex']) {
    test(first + ' threshold marker cannot stop the alternate provider', () => {
      const crossing = { usage: [first === 'claude' ? claudeUsage(0.40, 0.88) : codexUsage(88, 10)], await_stop: true };
      const alternate = { check_stop_on_start: true };
      w.scenario(first === 'claude' ? crossing : alternate, first === 'codex' ? crossing : alternate);
      const result = w.invoke('--task', 'task.md', '--start', first, '--usage-poll', '0.1');
      assert.equal(result.returncode, 0, result.stderr);
      assert.deepEqual(w.calls(), first === 'claude' ? ['claude', 'codex'] : ['codex', 'claude']);
      assert.equal(w.fields().status, 'review');
      assert.deepEqual(w.attempts().map((attempt) => attempt['status']), ['quota_threshold', 'success']);
    });
  }

  test('an alternate permission failure after a threshold is not both quotas exhausted', () => {
    w.scenario({ usage: [claudeUsage(0.40, 0.88)], await_stop: true }, { mode: 'failure', check_stop_on_start: true });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '0.1');
    assert.equal(result.returncode, 1, result.stderr);
    assert.deepEqual(w.calls(), ['claude', 'codex']);
    assert.equal(w.fields().status, 'blocked');
    assert.deepEqual(w.attempts().map((attempt) => attempt['status']), ['quota_threshold', 'failed']);
  });

  test('Codex defaults to sandbox mode without automatic approval review', () => {
    w.scenario();
    const result = w.invoke('--task', 'task.md', '--start', 'codex');
    assert.equal(result.returncode, 0, result.stderr);
    const argv = JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8'));
    assert.ok(argv.includes('workspace-write'));
    assert.ok(!argv.includes('--approve-for-me'));
    assert.ok(!argv.includes('--dangerously-bypass-approvals-and-sandbox'));
  });

  test('Codex auto mode adds only the supported approval review flag', () => {
    w.scenario();
    const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode', 'auto');
    assert.equal(result.returncode, 0, result.stderr);
    const argv = JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8'));
    assert.ok(argv.includes('--approve-for-me'));
    assert.ok(!argv.includes('--sandbox'));
    assert.ok(!argv.includes('--dangerously-bypass-approvals-and-sandbox'));
  });

  test('Codex mode comes from settings and an explicit flag wins', () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({ codex_mode: 'auto' }));
    let result = w.invoke('--task', 'task.md', '--start', 'codex');
    assert.equal(result.returncode, 0, result.stderr);
    assert.ok(JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8')).includes('--approve-for-me'));
    taskState(w.path('task.md'), 'in_progress', 'codex');
    result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode', 'sandbox');
    assert.equal(result.returncode, 0, result.stderr);
    assert.ok(!JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8')).includes('--approve-for-me'));
  });

  test('an installed Codex without automatic approval support refuses auto before model start', () => {
    w.scenario('success', { approve_for_me: false });
    const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode', 'auto');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /does not list.*--approve-for-me/);
    assert.deepEqual(w.calls(), []);
  });

  test('a failed Codex help probe refuses auto before model start', () => {
    w.scenario('success', { help_exit: 1 });
    const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode', 'auto');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /does not list.*--approve-for-me/);
    assert.deepEqual(w.calls(), []);
  });

  test('Codex bypass and unknown modes are refused from settings', () => {
    w.scenario();
    for (const mode of ['dangerously-bypass-approvals-and-sandbox', 'danger-full-access', 'trust', '']) {
      writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({ codex_mode: mode }));
      const result = w.invoke('--task', 'task.md', '--start', 'codex');
      assert.equal(result.returncode, 1);
      assert.match(result.stderr, /Unsupported Codex.*bypass modes are refused/);
      assert.deepEqual(w.calls(), []);
    }
  });
});

describe('Codex mode boundaries', () => {
  test('CLI auto overrides the sandbox setting', () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({ codex_mode: 'sandbox' }));
    const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode', 'auto');
    assert.equal(result.returncode, 0, result.stderr);
    assert.ok(JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8')).includes('--approve-for-me'));
  });

  test('similarly named options and prose do not advertise auto support', () => {
    for (const exec_help of ['Options:\n  --approve-for-me-later', 'This version lacks --approve-for-me support.']) {
      w.scenario('success', { exec_help });
      const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode', 'auto');
      assert.equal(result.returncode, 1, result.stderr);
      assert.match(result.stderr, /does not list.*--approve-for-me/);
      assert.deepEqual(w.calls(), []);
    }
  });

  test('CLI bypass and unknown modes are refused', () => {
    w.scenario();
    for (const mode of ['dangerously-bypass-approvals-and-sandbox', 'danger-full-access', 'trust']) {
      const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-mode=' + mode);
      assert.equal(result.returncode, 1);
      assert.match(result.stderr, /Unsupported Codex.*bypass modes are refused/);
      assert.deepEqual(w.calls(), []);
    }
  });

  test('PowerShell forwards Codex auto mode', { skip: !WINDOWS && 'the PowerShell launcher is Windows-only' }, () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({
      claude_cli: w.path('claude.mjs'), codex_cli: w.path('codex.mjs'),
    }));
    const result = spawnSync('powershell', ['-NoLogo', '-NoProfile', '-File',
      join(REPOSITORY, 'scripts', 'run_task.ps1'), '-Task', 'task.md', '-Workspace', w.workspace,
      '-Start', 'codex', '-CodexMode', 'auto'], {
      cwd: w.workspace, env: w.env, encoding: 'utf8', timeout: 30000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8')).includes('--approve-for-me'));
  });
});
