// Runner test setup: a Git workspace with fake provider CLIs, driven through the real entry point.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REFUSED_ENV_FLAGS, REFUSED_ENV_VALUES } from '../src/runner/providers.ts';
import { THRESHOLD_ENV } from '../src/runner/quota.ts';
import { END, START, frontmatter, type TaskFields } from '../src/runner/state.ts';

export const ENTRY = fileURLToPath(new URL('../src/run-task.ts', import.meta.url));
export const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
export const TASK = '---\nstatus: in_progress\nprovider: claude\n---\n\n# Task\n\nKeep this handoff.\n';
export const LATER = Math.trunc(Date.now() / 1000) + 3600;

export interface Result {
  returncode: number | null;
  stdout: string;
  stderr: string;
}

type Case = string | Record<string, unknown>;
const asCase = (value: Case) => (typeof value === 'string' ? { mode: value } : value);

export function claudeUsage(fiveHour: number, sevenDay: number, reset = LATER) {
  return { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: {
    five_hour: { utilization: fiveHour, resetsAt: reset, status: 'allowed' },
    seven_day: { utilization: sevenDay, resetsAt: reset, status: 'allowed' } } } };
}

export function codexUsage(primary: number, secondary: number, reset = LATER) {
  return { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: {
    primary: { used_percent: primary, window_minutes: 300, resets_at: reset },
    secondary: { used_percent: secondary, window_minutes: 10080, resets_at: reset },
    credits: { has_credits: false } } } };
}

export class RunnerWorkspace {
  readonly root: string;
  readonly workspace: string;
  env: NodeJS.ProcessEnv;

  constructor(prefix = 'handoff work & ', nested = false) {
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
    this.workspace = nested ? join(this.root, 'work') : this.root;
    mkdirSync(this.workspace, { recursive: true });
    spawnSync('git', ['init', '-q', this.workspace]);
    writeFileSync(this.path('task.md'), TASK);
    for (const provider of ['claude', 'codex']) copyFileSync(FAKE_CLI, this.path(provider + '.mjs'));
    this.env = { ...process.env };
    for (const name of [...REFUSED_ENV_FLAGS, ...REFUSED_ENV_VALUES, THRESHOLD_ENV]) delete this.env[name];
    this.env['CODEX_HOME'] = this.path('codex-home'); // Never read the real account's Codex usage in tests.
    const initialized = this.invoke('--init');
    assert.equal(initialized.returncode, 0, initialized.stderr);
  }

  path(...parts: string[]): string {
    return join(this.workspace, ...parts);
  }

  run(argv: string[], cwd?: string, entry = ENTRY): Result {
    const result = spawnSync(process.execPath, [entry, ...argv], { cwd, env: this.env, encoding: 'utf8', timeout: 90000 });
    if (result.error) throw result.error;
    return { returncode: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  invoke(...args: string[]): Result {
    return this.run(['--workspace', this.workspace, '--claude-cli', this.path('claude.mjs'),
      '--codex-cli', this.path('codex.mjs'), ...args]);
  }

  scenario(claude: Case = 'success', codex: Case = 'success'): void {
    writeFileSync(this.path('scenario.json'), JSON.stringify({ claude: asCase(claude), codex: asCase(codex) }));
  }

  fields(): TaskFields {
    return { ...frontmatter(this.path('task.md')) };
  }

  calls(): string[] {
    const path = this.path('calls.txt');
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
  }

  shared(): string {
    return readFileSync(this.path('docs', 'HANDOFF.md'), 'utf8');
  }

  attempts(): Record<string, unknown>[] {
    const shared = this.shared();
    const block = shared.slice(shared.indexOf(START), shared.indexOf(END));
    return JSON.parse(block.slice(block.indexOf('{'), block.lastIndexOf('}') + 1)).attempts;
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }
}
