// Runner side of the capability broker and the network-closed Codex sandbox: argv, environment and refusals
// before any model starts. Fake CLIs only; no model, account or network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { SCHEMA as POLICY_SCHEMA } from '../src/broker/policy.ts';
import { codexOverrides, ENTRY, tomlLiteral } from '../src/broker/registration.ts';
import { type BrokerSetup, copyBrokerLog } from '../src/runner/broker.ts';
import { CODEX_CLOSED_NETWORK } from '../src/runner/providers.ts';
import { RunnerWorkspace } from './runner-helpers.ts';

const BRANCH = 'task/012-broker';
let w: RunnerWorkspace;
let owner: string;

function gitIn(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
    ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function writePolicy(changes: object = {}): string {
  const path = join(owner, 'policy.json');
  writeFileSync(path, JSON.stringify({
    schema: POLICY_SCHEMA, version: 1, repositories: [w.workspace], branch_pattern: 'task/[0-9]{3}-[a-z0-9-]+',
    author: { name: 'Broker', email: 'broker@example.invalid' }, tools: { commit_task_branch: { timeout_seconds: 30 } },
    ...changes,
  }));
  return path;
}

const brokerArgs = (...extra: string[]) => ['--task', 'task.md', '--start', 'codex', '--codex-mode', 'auto',
  '--broker-policy', join(owner, 'policy.json'), '--broker-log-dir', join(owner, 'logs'), ...extra];
const codexArgv = (): string[] => JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8'));
const runDirs = () => readdirSync(w.path('docs', '.agent-runs'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => w.path('docs', '.agent-runs', entry.name));

beforeEach(() => {
  w = new RunnerWorkspace();
  owner = realpathSync.native(mkdtempSync(join(tmpdir(), 'broker owner ')));
  gitIn(w.workspace, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  gitIn(w.workspace, 'add', '-A');
  gitIn(w.workspace, 'commit', '-q', '--no-verify', '-m', 'Base');
  gitIn(w.workspace, 'checkout', '-q', '-b', BRANCH);
  writePolicy();
});
afterEach(() => {
  w.cleanup();
  rmSync(owner, { recursive: true, force: true, maxRetries: 5 });
});

describe('network-closed Codex runs', () => {
  test('Codex runs are network-closed by default with temp files in the run directory', () => {
    w.scenario();
    const result = w.invoke('--task', 'task.md', '--start', 'codex');
    assert.equal(result.returncode, 0, result.stderr);
    const argv = codexArgv();
    const at = argv.indexOf(CODEX_CLOSED_NETWORK[1]!);
    assert.deepEqual(argv.slice(at - 1, at + 5), CODEX_CLOSED_NETWORK);
    assert.deepEqual(CODEX_CLOSED_NETWORK.filter((_, index) => index % 2 === 1), [
      'sandbox_workspace_write.network_access=false', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      'sandbox_workspace_write.exclude_slash_tmp=true']);
    assert.ok(!argv.some((arg) => arg.startsWith('mcp_servers.')));
    const env = JSON.parse(readFileSync(w.path('codex.env.json'), 'utf8'));
    const [runDir] = runDirs();
    assert.equal(env.TEMP, join(runDir!, 'tmp'));
    assert.equal(env.TMP, env.TEMP);
    assert.equal(env.TMPDIR, env.TEMP);
    assert.ok(existsSync(env.TEMP));
    const ignored = spawnSync('git', ['check-ignore', '-q', relative(w.workspace, join(env.TEMP, 'x.txt'))],
      { cwd: w.workspace });
    assert.equal(ignored.status, 0, 'the agent temp directory is Git-ignored');
    const attempt = w.attempts().at(-1)!;
    assert.equal(attempt['codex_network'], 'closed');
    assert.equal(attempt['broker'], false);
    assert.deepEqual(attempt['codex_config_overrides'], ['model_provider="openai"', 'forced_login_method="chatgpt"',
      ...CODEX_CLOSED_NETWORK.filter((_, index) => index % 2 === 1)]);
  });

  test('the owner can allow network for one run, and the record says so', () => {
    w.scenario();
    const result = w.invoke('--task', 'task.md', '--start', 'codex', '--codex-network', 'allowed');
    assert.equal(result.returncode, 0, result.stderr);
    assert.ok(!codexArgv().some((arg) => arg.startsWith('sandbox_workspace_write.')));
    const env = JSON.parse(readFileSync(w.path('codex.env.json'), 'utf8'));
    assert.equal(env.TEMP, w.env['TEMP'] ?? null);
    assert.equal(w.attempts().at(-1)!['codex_network'], 'allowed');
    assert.deepEqual(w.attempts().at(-1)!['codex_config_overrides'], ['model_provider="openai"',
      'forced_login_method="chatgpt"']);
  });

  test('Claude runs keep their environment and get no Codex overrides', () => {
    w.scenario();
    const result = w.invoke('--task', 'task.md', '--start', 'claude');
    assert.equal(result.returncode, 0, result.stderr);
    const argv = JSON.parse(readFileSync(w.path('claude.argv.json'), 'utf8'));
    assert.ok(!argv.some((arg: string) => arg.includes('sandbox_workspace_write') || arg.includes('mcp_servers')));
    assert.equal(JSON.parse(readFileSync(w.path('claude.env.json'), 'utf8')).TEMP, w.env['TEMP'] ?? null);
    assert.equal(w.attempts().at(-1)!['codex_network'], undefined);
  });

  test('an unknown network choice is a usage error', () => {
    const result = w.invoke('--task', 'task.md', '--codex-network', 'open');
    assert.equal(result.returncode, 2);
    assert.match(result.stderr, /invalid choice: 'open'/);
  });
});

describe('broker registration', () => {
  test('the broker needs automatic approval review and refuses to start without it', () => {
    w.scenario();
    const argv = brokerArgs().filter((arg) => arg !== '--codex-mode' && arg !== 'auto');
    const result = w.invoke(...argv);
    assert.equal(result.returncode, 1);
    assert.match(result.stderr, /needs --codex-mode auto.*--approve-for-me/);
    assert.deepEqual(w.calls(), []);
  });

  test('unsafe broker configuration stops the run before any model starts', () => {
    w.scenario();
    const inside = w.path('policy.json');
    writeFileSync(inside, readFileSync(join(owner, 'policy.json')));
    const cases: [string[], RegExp][] = [
      [brokerArgs().slice(0, -2), /--broker-policy requires --broker-log-dir/],
      [['--task', 'task.md', '--broker-log-dir', join(owner, 'logs')], /--broker-log-dir requires --broker-policy/],
      [brokerArgs('--broker-log-dir', w.path('logs')), /--broker-log-dir must be outside/],
      [[...brokerArgs(), '--broker-policy', inside], /policy must be outside/],
    ];
    for (const [argv, pattern] of cases) {
      const result = w.invoke(...argv);
      assert.equal(result.returncode, 1, argv.join(' '));
      assert.match(result.stderr, pattern);
    }
    writePolicy({ repositories: [owner] });
    let result = w.invoke(...brokerArgs());
    assert.match(result.stderr, /not on the policy allow list/);
    writePolicy();
    gitIn(w.workspace, 'checkout', '-q', 'main');
    result = w.invoke(...brokerArgs());
    assert.match(result.stderr, /must be on a task branch.*"main"/);
    gitIn(w.workspace, 'checkout', '-q', BRANCH);
    writePolicy({ base_ref: 'trunk' });
    result = w.invoke(...brokerArgs());
    assert.match(result.stderr, /base_ref "trunk" does not exist/);
    assert.deepEqual(w.calls(), []);
    assert.ok(!existsSync(join(owner, 'logs', 'x')));
  });

  test('a quote in a broker path stops the run before the task status or any state changes', () => {
    w.scenario();
    const quoted = join(owner, "o'brien");
    mkdirSync(quoted);
    writeFileSync(join(quoted, 'policy.json'), readFileSync(join(owner, 'policy.json')));
    const task = readFileSync(w.path('task.md'), 'utf8');
    for (const extra of [[], ['--dry-run']]) {
      const argv = [...brokerArgs(...extra), '--broker-policy', join(quoted, 'policy.json')];
      const result = w.invoke(...argv);
      assert.equal(result.returncode, 1, result.stderr);
      assert.match(result.stderr, /cannot be passed to Codex/);
    }
    assert.equal(readFileSync(w.path('task.md'), 'utf8'), task);
    assert.deepEqual(w.calls(), []);
    assert.ok(!existsSync(w.path('docs', '.agent-runs')) || runDirs().length === 0, 'no run directory');
  });

  test('the broker log is not copied into a run directory or target that is a link', () => {
    const setup = { logRoot: join(owner, 'logs') } as BrokerSetup;
    mkdirSync(join(owner, 'logs', 'run1'), { recursive: true });
    writeFileSync(join(owner, 'logs', 'run1', 'calls.jsonl'), '{}\n');
    mkdirSync(join(owner, 'logs', 'run1', 'tmp'));
    writeFileSync(join(owner, 'logs', 'run1', 'tmp', 'scratch.txt'), 'x');
    const elsewhere = join(owner, 'elsewhere');
    mkdirSync(elsewhere);
    const runDir = w.path('run1');
    mkdirSync(runDir);
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(elsewhere, join(runDir, 'broker'), type);
    const errors: string[] = [];
    const original = console.error;
    console.error = (message: string) => errors.push(message);
    try {
      copyBrokerLog(setup, 'run1', runDir);
      const linkedRun = w.path('run2');
      symlinkSync(runDir, linkedRun, type);
      copyBrokerLog(setup, 'run1', linkedRun);
      rmSync(join(runDir, 'broker'));
      copyBrokerLog(setup, 'run1', runDir);
    } finally {
      console.error = original;
    }
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.equal(errors.length, 2, errors.join('\n'));
    assert.match(errors[0]!, /already exists/);
    assert.match(errors[1]!, /run directory is a link/);
    assert.equal(readFileSync(join(runDir, 'broker', 'calls.jsonl'), 'utf8'), '{}\n');
    assert.ok(!existsSync(join(owner, 'logs', 'run1', 'tmp')));
    assert.ok(!existsSync(join(runDir, 'broker', 'tmp')));
  });

  test('a dry run prints the Codex registration through -c overrides only', () => {
    w.scenario();
    const result = w.invoke(...brokerArgs('--dry-run'));
    assert.equal(result.returncode, 0, result.stderr);
    const codex = result.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
      .find((argv) => argv.includes('exec'))!;
    assert.ok(!codex.includes('--trust'));
    assert.ok(codex.includes('--approve-for-me'));
    const overrides = codex.filter((arg) => arg.startsWith('mcp_servers.broker.'));
    // No env entries: the broker sets its own temp directory instead of trusting Codex to pass one.
    assert.deepEqual(overrides.map((arg) => arg.slice(0, arg.indexOf('='))), ['mcp_servers.broker.command',
      'mcp_servers.broker.args', 'mcp_servers.broker.startup_timeout_sec', 'mcp_servers.broker.tool_timeout_sec']);
    assert.ok(overrides.every((arg) => !arg.includes('"')), 'TOML literal strings only');
    assert.match(overrides[1]!, /--policy-digest', 'sha256:[0-9a-f]{64}'/);
    assert.match(overrides[1]!, new RegExp("'--branch', '" + BRANCH + "'"));
    assert.equal(overrides[3], 'mcp_servers.broker.tool_timeout_sec=90');
    assert.ok(!existsSync(join(owner, 'logs')), 'a dry run creates no log directory');
  });

  test('Codex starts the broker from the overrides; it commits and its log reaches the run directory', () => {
    writeFileSync(w.path('feature.txt'), 'new work\n');
    w.scenario('success', { broker: true, broker_calls: [
      { name: 'commit_task_branch', arguments: { paths: ['feature.txt'], message: 'Add feature' } }] });
    const result = w.invoke(...brokerArgs());
    assert.equal(result.returncode, 0, result.stderr);
    const session = JSON.parse(readFileSync(w.path('codex.broker.json'), 'utf8'));
    assert.equal(session.status, 0, session.stderr);
    const byId = new Map(session.responses.map((response: { id: number }) => [response.id, response]));
    assert.equal((byId.get(0) as { error: { code: number } }).error.code, -32601);
    assert.deepEqual((byId.get(2) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name),
      ['commit_task_branch']);
    const commit = JSON.parse((byId.get(10) as { result: { content: { text: string }[] } }).result.content[0]!.text);
    assert.equal(commit.commit, gitIn(w.workspace, 'rev-parse', 'HEAD'));
    assert.equal(gitIn(w.workspace, 'log', '-1', '--format=%s'), 'Add feature');
    const [runDir] = runDirs();
    const runId = runDir!.split(/[\\/]/).pop()!;
    const primary = readFileSync(join(owner, 'logs', runId, 'calls.jsonl'), 'utf8');
    assert.match(primary, /"outcome":"OK"/);
    assert.equal(readFileSync(join(runDir!, 'broker', 'calls.jsonl'), 'utf8'), primary);
    assert.ok(!existsSync(join(owner, 'logs', runId, 'tmp')), 'the broker temp directory ends with the attempt');
    assert.ok(!existsSync(join(runDir!, 'broker', 'tmp')));
    assert.equal(w.attempts().at(-1)!['broker'], true);
  });
});

describe('Windows PowerShell shims', () => {
  test('broker overrides with spaces in paths survive an npm .ps1 shim', { skip: process.platform !== 'win32' && 'npm .ps1 shims and PowerShell are Windows-only' }, () => {
    // npm installs codex.cmd beside codex.ps1; the runner starts the .ps1 through PowerShell, which forwards $args.
    // The stdin branch is what npm's generated shim does, so the prompt reaches the CLI.
    writeFileSync(w.path('codex.ps1'), ['$node = "' + process.execPath + '"',
      'if ($MyInvocation.ExpectingInput) { $input | & $node "$PSScriptRoot/codex.mjs" $args }',
      'else { & $node "$PSScriptRoot/codex.mjs" $args }', 'exit $LASTEXITCODE', ''].join('\r\n'));
    writeFileSync(w.path('feature.txt'), 'new work\n');
    w.scenario('success', { broker: true, broker_calls: [
      { name: 'commit_task_branch', arguments: { paths: ['feature.txt'], message: 'Through the shim' } }] });
    const dry = w.invoke(...brokerArgs('--dry-run'));
    assert.equal(dry.returncode, 0, dry.stderr);
    const printed = dry.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
      .find((argv) => argv.includes('exec'))!;
    const args = printed.slice(printed.indexOf('exec'));
    assert.notEqual(args.at(-1), '-', 'the prompt goes through stdin only');
    assert.match(w.workspace + owner, / /, 'the test paths contain spaces');
    mkdirSync(join(owner, 'logs'), { recursive: true });
    const result = spawnSync('powershell', ['-NoLogo', '-NoProfile', '-File', w.path('codex.ps1'), ...args],
      { cwd: w.workspace, env: w.env, input: 'prompt', encoding: 'utf8', timeout: 90000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(codexArgv(), args.map((arg) => arg.replaceAll('"', ''))); // PowerShell 5.1 drops double quotes.
    const session = JSON.parse(readFileSync(w.path('codex.broker.json'), 'utf8'));
    assert.equal(session.status, 0, session.stderr);
    assert.equal(gitIn(w.workspace, 'log', '-1', '--format=%s'), 'Through the shim');
  });

  test('the runner starts Codex through an npm .ps1 shim and the prompt arrives on stdin', { skip: process.platform !== 'win32' && 'npm .ps1 shims and PowerShell are Windows-only' }, () => {
    writeFileSync(w.path('codex.ps1'), ['$node = "' + process.execPath + '"',
      'if ($MyInvocation.ExpectingInput) { $input | & $node "$PSScriptRoot/codex.mjs" $args }',
      'else { & $node "$PSScriptRoot/codex.mjs" $args }', 'exit $LASTEXITCODE', ''].join('\r\n'));
    writeFileSync(w.path('codex.cmd'), '@echo off\r\n');
    w.scenario();
    const result = w.run(['--workspace', w.workspace, '--claude-cli', w.path('claude.mjs'), '--codex-cli', w.path('codex.cmd'),
      '--task', 'task.md', '--start', 'codex']);
    assert.equal(result.returncode, 0, result.stdout + result.stderr);
    assert.ok(codexArgv().includes('exec'));
    assert.match(readFileSync(w.path('codex.received.txt'), 'utf8'), /Continue only the approved task/);
    assert.deepEqual(w.calls(), ['codex']);
  });

  test('PowerShell forwards the network and broker options', { skip: process.platform !== 'win32' && 'npm .ps1 shims and PowerShell are Windows-only' }, () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({
      claude_cli: w.path('claude.mjs'), codex_cli: w.path('codex.mjs'),
    }));
    const result = spawnSync('powershell', ['-NoLogo', '-NoProfile', '-File',
      join(ENTRY, '..', '..', 'scripts', 'run_task.ps1'), '-Task', 'task.md', '-Workspace', w.workspace,
      '-Start', 'codex', '-CodexMode', 'auto', '-CodexNetwork', 'allowed', '-BrokerPolicy', join(owner, 'policy.json'),
      '-BrokerLogDir', join(owner, 'logs')], { cwd: w.workspace, env: w.env, encoding: 'utf8', timeout: 60000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    const argv = codexArgv();
    assert.ok(!argv.some((arg) => arg.startsWith('sandbox_workspace_write.')));
    assert.ok(argv.some((arg) => arg.startsWith('mcp_servers.broker.command=')));
  });
});

describe('registration values', () => {
  test('TOML literal strings refuse quotes and control characters', () => {
    assert.equal(tomlLiteral('a b'), "'a b'");
    assert.throws(() => tomlLiteral("it's"), /cannot be passed/);
    assert.throws(() => tomlLiteral('a\nb'), /cannot be passed/);
  });

  test('the server argv carries every runner-fixed value', () => {
    const overrides = codexOverrides({ policy: '/owner/policy.json', policyDigest: 'sha256:' + '0'.repeat(64),
      repository: '/repo', workspace: '/work', writeDirs: ['/repo'], branch: BRANCH, baseCommit: 'a'.repeat(40),
      logDir: '/owner/logs/run', manifest: { path: '/owner/manifest.json', digest: 'sha256:' + '1'.repeat(64) },
      toolTimeoutSeconds: 120.5, env: { TEMP: '/tmp' } });
    const args = overrides[3]!;
    for (const flag of ['--policy', '--policy-digest', '--repository', '--workspace', '--write-dir', '--branch',
      '--base-commit', '--log-dir', '--manifest', '--manifest-digest']) {
      assert.ok(args.includes("'" + flag + "'"), flag);
    }
    assert.ok(args.includes(tomlLiteral(ENTRY).slice(1, -1)));
    assert.equal(overrides[7], 'mcp_servers.broker.tool_timeout_sec=121');
    assert.equal(overrides[9], "mcp_servers.broker.env.TEMP='/tmp'");
  });
});
