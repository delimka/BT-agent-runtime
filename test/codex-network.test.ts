// Network-closed Codex sandbox and Windows npm shims: argv, environment and refusals before any model starts.
// Fake CLIs only; no model, account or network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CODEX_CLOSED_NETWORK } from '../src/runner/providers.ts';
import { RunnerWorkspace } from './runner-helpers.ts';

const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));
const WINDOWS_ONLY = process.platform !== 'win32' && 'npm .ps1 shims and PowerShell are Windows-only';
let w: RunnerWorkspace;

const codexArgv = (): string[] => JSON.parse(readFileSync(w.path('codex.argv.json'), 'utf8'));
const runDirs = () => readdirSync(w.path('docs', '.agent-runs'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => w.path('docs', '.agent-runs', entry.name));

beforeEach(() => {
  w = new RunnerWorkspace();
});
afterEach(() => {
  w.cleanup();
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
    assert.ok(!argv.some((arg: string) => arg.includes('sandbox_workspace_write')));
    assert.equal(JSON.parse(readFileSync(w.path('claude.env.json'), 'utf8')).TEMP, w.env['TEMP'] ?? null);
    assert.equal(w.attempts().at(-1)!['codex_network'], undefined);
  });

  test('an unknown network choice is a usage error', () => {
    const result = w.invoke('--task', 'task.md', '--codex-network', 'open');
    assert.equal(result.returncode, 2);
    assert.match(result.stderr, /invalid choice: 'open'/);
  });
});

describe('Windows PowerShell shims', () => {
  test('the runner starts Codex through an npm .ps1 shim and the prompt arrives on stdin', { skip: WINDOWS_ONLY }, () => {
    // npm installs codex.cmd beside codex.ps1; the runner starts the .ps1 through PowerShell, which forwards $args.
    // The stdin branch is what npm's generated shim does, so the prompt reaches the CLI.
    writeFileSync(w.path('codex.ps1'), ['$node = "' + process.execPath + '"',
      'if ($MyInvocation.ExpectingInput) { $input | & $node "$PSScriptRoot/codex.mjs" $args }',
      'else { & $node "$PSScriptRoot/codex.mjs" $args }', 'exit $LASTEXITCODE', ''].join('\r\n'));
    writeFileSync(w.path('codex.cmd'), '@echo off\r\n');
    w.scenario();
    const result = w.run(['--workspace', w.workspace, '--claude-cli', w.path('claude.mjs'), '--codex-cli', w.path('codex.cmd'),
      '--task', 'task.md', '--start', 'codex']);
    assert.equal(result.returncode, 0, result.stdout + result.stderr);
    const argv = codexArgv();
    assert.ok(argv.includes('exec'));
    assert.notEqual(argv.at(-1), '-', 'the prompt goes through stdin only');
    assert.match(readFileSync(w.path('codex.received.txt'), 'utf8'), /Continue only the approved task/);
    assert.deepEqual(w.calls(), ['codex']);
  });

  test('PowerShell forwards the network option', { skip: WINDOWS_ONLY }, () => {
    w.scenario();
    writeFileSync(w.path('docs', 'agent-runner.local.json'), JSON.stringify({
      claude_cli: w.path('claude.mjs'), codex_cli: w.path('codex.mjs'),
    }));
    const result = spawnSync('powershell', ['-NoLogo', '-NoProfile', '-File',
      join(REPOSITORY, 'scripts', 'run_task.ps1'), '-Task', 'task.md', '-Workspace', w.workspace,
      '-Start', 'codex', '-CodexNetwork', 'allowed'], { cwd: w.workspace, env: w.env, encoding: 'utf8', timeout: 60000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!codexArgv().some((arg) => arg.startsWith('sandbox_workspace_write.')));
    assert.equal(w.attempts().at(-1)!['codex_network'], 'allowed');
  });
});
