// Run events, the visible switch, the shared permission profile and hidden child processes.
// Fake CLIs only; no model, account or network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newProcessGroup, processGroupFor } from '../src/common/processes.ts';
import { AGENT_CONFIG_SCHEMA, loadAgentConfig, permissionsFor } from '../src/runner/profile.ts';
import { JsonlTail, progressFromEvent } from '../src/runner/progress.ts';
import { CLAUDE_CLOSED_NETWORK, CODEX_CLOSED_NETWORK, invocation } from '../src/runner/providers.ts';
import { RUN_EVENTS_FILE, RUN_EVENTS_SCHEMA } from '../src/runner/run-events.ts';
import { RunnerWorkspace, claudeUsage } from './runner-helpers.ts';

const SOURCE = fileURLToPath(new URL('../src', import.meta.url));
type Event = Record<string, unknown> & { type: string };

let w: RunnerWorkspace;
beforeEach(() => { w = new RunnerWorkspace(); });
afterEach(() => w.cleanup());

function runEvents(): Event[] {
  const runs = w.path('docs', '.agent-runs');
  const [run] = readdirSync(runs, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  assert.ok(run, 'no run directory');
  return readFileSync(join(runs, run.name, RUN_EVENTS_FILE), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as Event);
}

const ofType = (events: Event[], type: string) => events.filter((event) => event.type === type);

function writeProfile(fields: Record<string, unknown>, name = 'agent.json'): string {
  const path = w.path(name);
  writeFileSync(path, JSON.stringify({ schema: AGENT_CONFIG_SCHEMA, name: 'test', providers: ['claude', 'codex'],
    permissions: { approval: 'edits', network: 'closed' }, ...fields }));
  return path;
}

describe('run events', () => {
  test('a quota switch is written as ordered events with one visible switch line', () => {
    w.scenario('quota');
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    assert.match(result.stdout, /^switch: claude stopped \(usage limit reached\); codex continues\.$/m);
    const events = runEvents();
    assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1));
    assert.ok(events.every((event) => event['schema'] === RUN_EVENTS_SCHEMA && typeof event['time'] === 'string'));
    assert.deepEqual(events.filter((event) => event.type !== 'progress' && event.type !== 'quota').map((event) => event.type), [
      'run.started', 'attempt.started', 'attempt.finished', 'provider.switched', 'attempt.started', 'attempt.finished',
      'run.finished']);
    const [started] = ofType(events, 'run.started');
    assert.equal(started!['task'], 'task.md');
    assert.deepEqual(started!['providers'], ['claude', 'codex']);
    assert.equal(started!['profile'], null);
    assert.deepEqual(started!['permissions'], { approval: null, claude_mode: 'acceptEdits', codex_mode: 'sandbox',
      network: 'closed', write_dirs: [] });
    assert.deepEqual(ofType(events, 'attempt.finished').map((event) => [event['provider'], event['outcome']]),
      [['claude', 'quota'], ['codex', 'success']]);
    const [switched] = ofType(events, 'provider.switched');
    assert.deepEqual({ ...switched, schema: 0, seq: 0, time: 0 }, { schema: 0, seq: 0, time: 0, type: 'provider.switched',
      from: 'claude', to: 'codex', reason: 'quota', detail: 'usage limit reached' });
    const [finished] = ofType(events, 'run.finished');
    assert.equal(finished!['exit_code'], 0);
    assert.equal(finished!['status'], 'review');
    assert.equal(finished!['provider'], 'codex');
    assert.equal(finished!['final_message'], 'A test includes usage limit reached text.');
    assert.match(String(finished!['output_file']), /codex\.jsonl$/);
    assert.deepEqual(finished!['commits'], []);
    assert.ok(ofType(events, 'progress').some((event) => event['provider'] === 'codex' && event['kind'] === 'message'));
  });

  test('a usage threshold during a run is a quota_threshold switch with the window and percentage', () => {
    w.scenario({ usage: [claudeUsage(0.40, 0.88)], await_stop: true });
    const result = w.invoke('--task', 'task.md', '--usage-poll', '0.1');
    assert.equal(result.returncode, 0, result.stderr);
    assert.match(result.stdout, /^switch: claude stopped \(seven_day 88% used \(threshold 85%\)\); codex continues\.$/m);
    const events = runEvents();
    const [switched] = ofType(events, 'provider.switched');
    assert.equal(switched!['reason'], 'quota_threshold');
    assert.ok(ofType(events, 'quota').some((event) => event['provider'] === 'claude' && event['window'] === 'seven_day' &&
      event['used'] === 0.88));
  });

  test('both quotas end with run.finished and exit 75, without a switch after the last provider', () => {
    w.scenario('quota', 'quota');
    assert.equal(w.invoke('--task', 'task.md').returncode, 75);
    const events = runEvents();
    assert.equal(ofType(events, 'provider.switched').length, 1);
    const [finished] = ofType(events, 'run.finished');
    assert.equal(finished!['exit_code'], 75);
    assert.equal(finished!['status'], 'waiting_for_quota');
  });

  test('commits are the ones made during the run, not older history that reached HEAD', () => {
    const git = (args: string[], env: NodeJS.ProcessEnv = process.env) => {
      const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
        { cwd: w.workspace, env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git(['commit', '-q', '--allow-empty', '-m', 'start']);
    // History committed before the run, pulled into the shared checkout while the run works.
    const old = { ...process.env, GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z' };
    git(['checkout', '-q', '-b', 'pulled'], old);
    git(['commit', '-q', '--allow-empty', '-m', 'pulled earlier'], old);
    git(['checkout', '-q', '-'], old);
    w.scenario({ git: [['merge', '-q', '--ff-only', 'pulled'], ['commit', '-q', '--allow-empty', '-m', 'made in the run']] });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 0, result.stderr);
    const [finished] = ofType(runEvents(), 'run.finished');
    const commits = finished!['commits'] as { sha: string; subject: string }[];
    assert.deepEqual(commits.map((commit) => commit.subject), ['made in the run']);
    assert.equal(commits[0]!.sha, git(['rev-parse', 'HEAD']));
  });

  test('a refused login after the run started is run.failed', () => {
    w.scenario({ mode: 'success', auth: 'console' });
    const result = w.invoke('--task', 'task.md');
    assert.equal(result.returncode, 1);
    const events = runEvents();
    assert.equal(events.at(-1)!.type, 'run.failed');
    assert.equal(events.at(-1)!['exit_code'], 1);
    assert.match(String(events.at(-1)!['error']), /subscription login could not be verified/);
  });
});

describe('run folder chosen by the caller', () => {
  test('--run-id names the folder; an existing one or a bad name is refused', () => {
    w.scenario();
    assert.equal(w.invoke('--task', 'task.md', '--run-id', 'backlog-42-abc').returncode, 0);
    assert.ok(readFileSync(w.path('docs', '.agent-runs', 'backlog-42-abc', RUN_EVENTS_FILE), 'utf8').includes('run.finished'));
    writeFileSync(w.path('task.md'), readFileSync(w.path('task.md'), 'utf8').replace(/status: \w+/, 'status: in_progress'));
    const again = w.invoke('--task', 'task.md', '--run-id', 'backlog-42-abc');
    assert.equal(again.returncode, 1);
    assert.match(again.stderr, /already exists/);
    for (const bad of ['short', '../escape-run', 'a'.repeat(65)]) {
      assert.equal(w.invoke('--task', 'task.md', '--run-id', bad).returncode, 2, bad);
    }
  });
});

describe('progress from provider output', () => {
  test('Claude text and tool calls, Codex messages, commands and edits', () => {
    assert.deepEqual(progressFromEvent({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Reading the task.' },
      { type: 'tool_use', name: 'Bash', input: { command: 'pnpm   lint\n' } },
      { type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }), [
      { kind: 'message', text: 'Reading the task.' },
      { kind: 'tool', text: 'Bash: pnpm lint' },
      { kind: 'tool', text: 'Read: src/a.ts' }]);
    assert.deepEqual(progressFromEvent({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } }),
      [{ kind: 'tool', text: 'shell: git status' }]);
    assert.deepEqual(progressFromEvent({ type: 'item.completed', item: { type: 'file_change',
      changes: [{ path: 'a.ts', kind: 'update' }, { path: 'b.ts', kind: 'add' }] } }), [{ kind: 'tool', text: 'edit: a.ts, b.ts' }]);
    assert.deepEqual(progressFromEvent({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }),
      [{ kind: 'message', text: 'Done.' }]);
    // Results, usage and unknown events are not progress.
    for (const event of [{ type: 'result', subtype: 'success' }, { type: 'rate_limit_event' }, 'text', null,
      { type: 'item.completed', item: { type: 'command_execution', command: 'x' } }]) {
      assert.deepEqual(progressFromEvent(event), []);
    }
  });

  test('a partial last line waits for the next read', () => {
    const path = w.path('out.jsonl');
    const tail = new JsonlTail(path);
    assert.deepEqual(tail.read(), []);
    writeFileSync(path, '{"a":1}\n{"b":');
    assert.deepEqual(tail.read(), [{ a: 1 }]);
    appendFileSync(path, '2}\nnot json\n');
    assert.deepEqual(tail.read(), [{ b: 2 }]);
    assert.deepEqual(tail.read(), []);
  });
});

describe('permission profile (agent config v0)', () => {
  test('both providers launch arguments come from the same profile', () => {
    mkdirSync(w.path('app'));
    const auto = loadAgentConfig(writeProfile({ permissions: { approval: 'auto', network: 'closed', write_dirs: ['app'] } }));
    const permissions = permissionsFor(auto);
    const claude = invocation('claude', ['claude'], permissions);
    const codex = invocation('codex', ['codex'], permissions);
    assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'auto');
    assert.ok(codex.includes('--approve-for-me') && !codex.includes('--sandbox'));
    const close = (argv: string[], part: string[]) => argv.join('\0').includes(part.join('\0'));
    assert.ok(close(claude, CLAUDE_CLOSED_NETWORK) && close(codex, CODEX_CLOSED_NETWORK));
    for (const argv of [claude, codex]) assert.equal(argv[argv.indexOf('--add-dir') + 1], auto.writeDirs[0]);

    const open = permissionsFor(loadAgentConfig(writeProfile({ permissions: { approval: 'edits', network: 'allowed' } })));
    const claudeOpen = invocation('claude', ['claude'], open);
    const codexOpen = invocation('codex', ['codex'], open);
    assert.equal(claudeOpen[claudeOpen.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.equal(codexOpen[codexOpen.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(!close(claudeOpen, CLAUDE_CLOSED_NETWORK) && !close(codexOpen, CODEX_CLOSED_NETWORK));
    assert.ok(!claudeOpen.includes('--add-dir') && !codexOpen.includes('--add-dir'));
  });

  test('a profile run uses its providers and records its name and digest', () => {
    w.scenario();
    const profile = writeProfile({ name: 'codex only', providers: ['codex'] });
    const result = w.invoke('--task', 'task.md', '--profile', profile);
    assert.equal(result.returncode, 0, result.stderr);
    assert.deepEqual(w.calls(), ['codex']);
    const [started] = ofType(runEvents(), 'run.started');
    const recorded = started!['profile'] as Record<string, string>;
    assert.equal(recorded['name'], 'codex only');
    assert.match(recorded['digest']!, /^sha256:[0-9a-f]{64}$/);
    assert.equal((started!['permissions'] as Record<string, unknown>)['approval'], 'edits');
  });

  test('flags the profile decides are refused', () => {
    w.scenario();
    const profile = writeProfile({ quota_threshold: 0.9 });
    for (const flags of [['--network', 'allowed'], ['--claude-mode', 'auto'], ['--write-dir', '.'],
      ['--quota-threshold', '0.5'], ['--order', 'headroom']]) {
      const result = w.invoke('--task', 'task.md', '--profile', profile, ...flags);
      assert.equal(result.returncode, 1, flags.join(' '));
      assert.match(result.stderr, new RegExp('remove ' + flags[0]));
    }
    assert.deepEqual(w.calls(), []);
  });

  test('--start moves a listed provider to the front and refuses an unlisted one', () => {
    w.scenario();
    assert.equal(w.invoke('--task', 'task.md', '--profile', writeProfile({}), '--start', 'codex').returncode, 0);
    assert.deepEqual(w.calls(), ['codex']);
    writeFileSync(w.path('task.md'), readFileSync(w.path('task.md'), 'utf8').replace(/status: \w+/, 'status: in_progress'));
    const result = w.invoke('--task', 'task.md', '--profile', writeProfile({ providers: ['claude'] }, 'one.json'),
      '--start', 'codex');
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /does not list/);
  });

  test('a malformed profile is refused before any model starts', () => {
    w.scenario();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ schema: 'other' }, /schema must be/],
      [{ extra: true }, /unknown field extra/],
      [{ providers: [] }, /providers must list/],
      [{ providers: ['claude', 'claude'] }, /providers must list/],
      [{ providers: ['gemini'] }, /each provider must be one of/],
      [{ order: 'random' }, /order must be one of/],
      [{ quota_threshold: 0 }, /quota_threshold/],
      [{ permissions: { approval: 'bypass', network: 'closed' } }, /permissions.approval/],
      [{ permissions: { approval: 'edits', network: 'open' } }, /permissions.network/],
      [{ permissions: { approval: 'edits', network: 'closed', sandbox: 'none' } }, /unknown permissions field sandbox/],
      [{ permissions: { approval: 'edits', network: 'closed', write_dirs: ['missing'] } }, /does not exist: missing/],
    ];
    for (const [fields, problem] of cases) {
      const result = w.invoke('--task', 'task.md', '--profile', writeProfile(fields));
      assert.equal(result.returncode, 1, JSON.stringify(fields));
      assert.match(result.stderr, problem);
    }
    writeFileSync(w.path('broken.json'), '{');
    assert.match(w.invoke('--task', 'task.md', '--profile', w.path('broken.json')).stderr, /not valid JSON/);
    assert.deepEqual(w.calls(), []);
  });
});

describe('network for both providers', () => {
  test('closed by default for Claude too; --network allowed opens both', () => {
    w.scenario();
    const claudeArgv = () => JSON.parse(readFileSync(w.path('claude.argv.json'), 'utf8')) as string[];
    assert.equal(w.invoke('--task', 'task.md').returncode, 0);
    assert.ok(claudeArgv().join('\0').includes(CLAUDE_CLOSED_NETWORK.join('\0')));
    writeFileSync(w.path('task.md'), readFileSync(w.path('task.md'), 'utf8').replace(/status: \w+/, 'status: in_progress'));
    assert.equal(w.invoke('--task', 'task.md', '--network', 'allowed').returncode, 0);
    assert.ok(!claudeArgv().includes('--disallowedTools'));
  });
});

describe('hidden child processes', () => {
  test('process-group options hide the console window', () => {
    assert.equal(newProcessGroup().windowsHide, true);
    for (const program of ['powershell.exe', 'pwsh', 'node', 'C:\\tools\\claude.exe']) {
      assert.equal(processGroupFor(program).windowsHide, true, program);
    }
  });

  test('every spawn call in the sources sets windowsHide', () => {
    const files = readdirSync(SOURCE, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => join(entry.parentPath, entry.name));
    let calls = 0;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\(/g)) {
        let depth = 0;
        let end = match.index + match[0].length - 1;
        for (; end < text.length; end++) {
          if (text[end] === '(') depth++;
          if (text[end] === ')' && --depth === 0) break;
        }
        const call = text.slice(match.index, end + 1);
        assert.match(call, /windowsHide: true|processGroupFor\(|newProcessGroup\(/, file + ': ' + call.slice(0, 80));
        calls++;
      }
    }
    assert.ok(calls >= 6, 'expected the known spawn sites, found ' + calls);
  });
});
