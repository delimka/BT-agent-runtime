// Broker test setup: a Git repository on a task branch, an owner directory outside it with the policy and
// logs, and a broker driven in process or through its real stdio entry point.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/common/digest.ts';
import { type BrokerOptions, buildContext } from '../src/broker/main.ts';
import { ENTRY } from '../src/broker/registration.ts';
import { Broker } from '../src/broker/server.ts';
import { SCHEMA as POLICY_SCHEMA } from '../src/broker/policy.ts';
import { manifestData } from './helpers.ts';

export const FAKE_PM = fileURLToPath(new URL('./fixtures/fake-pm.mjs', import.meta.url));
export const CHECK_SCRIPT = fileURLToPath(new URL('./fixtures/check.mjs', import.meta.url));
export const BRANCH = 'task/001-broker-test';
const IDENTITY = ['-c', 'user.name=Base', '-c', 'user.email=base@example.invalid', '-c', 'core.autocrlf=false',
  '-c', 'commit.gpgsign=false'];

export interface CallResult {
  isError: boolean;
  body: Record<string, unknown>;
}

export class BrokerRepo {
  readonly root: string;
  readonly repo: string;
  readonly owner: string;
  readonly logDir: string;
  readonly policyPath: string;
  readonly pmDir: string;
  baseCommit = '';
  policy: Record<string, unknown>;
  manifest: string | null = null;

  constructor() {
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), 'broker & ')));
    this.repo = join(this.root, 'repo');
    this.owner = join(this.root, 'owner');
    this.logDir = join(this.owner, 'logs');
    this.pmDir = join(this.owner, 'pm');
    mkdirSync(this.repo);
    mkdirSync(this.pmDir, { recursive: true });
    copyFileSync(FAKE_PM, join(this.pmDir, 'fake-pm.mjs'));
    this.pmScenario({});
    this.policyPath = join(this.owner, 'policy.json');
    execFileSync('git', ['init', '-q', this.repo]);
    this.git('symbolic-ref', 'HEAD', 'refs/heads/main');
    this.write('README.md', 'base\n');
    this.write('.gitignore', 'ignored.txt\nnode_modules/\n');
    this.write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.0', packageManager: 'pnpm@9.15.0',
      dependencies: { 'left-pad': '1.3.0' } }, null, 2) + '\n');
    this.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n\npackages:\n  left-pad@1.3.0:\n    resolution: {integrity: sha512-a}\n");
    this.write('.githooks/pre-commit', '#!/bin/sh\nexit 0\n');
    this.commitAll('Base');
    this.baseCommit = this.out('rev-parse', 'HEAD');
    this.git('checkout', '-q', '-b', BRANCH);
    const pm = [process.execPath, join(this.pmDir, 'fake-pm.mjs')];
    this.policy = {
      schema: POLICY_SCHEMA, version: 1, repositories: [this.repo], branch_pattern: 'task/[0-9]{3}-[a-z0-9-]+',
      protected_paths: ['.githooks/'], author: { name: 'Broker', email: 'broker@example.invalid' },
      tools: {
        commit_task_branch: { timeout_seconds: 30 },
        add_dependency: { registry: 'https://registry.example.invalid/', timeout_seconds: 30,
          commands: { pnpm: pm, npm: pm, yarn: pm } },
        run_trusted_checks: { timeout_seconds: 60 },
      },
    };
    this.writePolicy();
  }

  git(...args: string[]): void {
    execFileSync('git', [...IDENTITY, ...args], { cwd: this.repo, stdio: 'ignore' });
  }

  out(...args: string[]): string {
    return execFileSync('git', [...IDENTITY, ...args], { cwd: this.repo, encoding: 'utf8' }).trim();
  }

  commitAll(message: string): void {
    this.git('add', '-A');
    this.git('commit', '-q', '--no-verify', '-m', message);
  }

  write(path: string, text: string): void {
    const full = join(this.repo, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
  }

  read(path: string): string {
    return readFileSync(join(this.repo, path), 'utf8');
  }

  writePolicy(changes: Record<string, unknown> = {}): void {
    this.policy = { ...this.policy, ...changes };
    writeFileSync(this.policyPath, JSON.stringify(this.policy));
  }

  pmScenario(scenario: object): void {
    writeFileSync(join(this.pmDir, 'pm-scenario.json'), JSON.stringify(scenario));
  }

  pmCalls(): { args: string[]; registry: string | null }[] {
    const path = join(this.pmDir, 'pm-calls.jsonl');
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  }

  writeManifest(checks: object[]): void {
    this.manifest = join(this.owner, 'manifest.json');
    writeFileSync(this.manifest, JSON.stringify(manifestData(checks)));
  }

  options(extra: Partial<BrokerOptions> = {}): BrokerOptions {
    return {
      policy: this.policyPath, policyDigest: sha256(readFileSync(this.policyPath)), repository: this.repo,
      workspace: this.repo, writeDirs: [], branch: BRANCH, baseCommit: this.baseCommit, logDir: this.logDir,
      manifest: this.manifest, manifestDigest: this.manifest ? sha256(readFileSync(this.manifest)) : null, ...extra,
    };
  }

  broker(extra: Partial<BrokerOptions> = {}): Broker {
    const context = buildContext(this.options(extra));
    return new Broker(context, context.repository);
  }

  logRecords(): Record<string, unknown>[] {
    const path = join(this.logDir, 'calls.jsonl');
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }
}

let nextId = 1;

/** Call a tool in process and decode its JSON text result. */
export async function call(broker: Broker, name: string, args: unknown = {}): Promise<CallResult> {
  const result = await broker.handle({ id: nextId++, method: 'tools/call', params: { name, arguments: args } }) as {
    content: { text: string }[]; isError: boolean };
  return { isError: result.isError, body: JSON.parse(result.content[0]!.text) };
}

export async function refused(broker: Broker, name: string, args: unknown, code: string): Promise<CallResult> {
  const result = await call(broker, name, args);
  assert.equal(result.isError, true, JSON.stringify(result.body));
  assert.equal(result.body['code'], code, JSON.stringify(result.body));
  return result;
}

/** Drive the real stdio entry point: write each line, collect every response line until stdin closes. */
export function session(argv: string[], lines: string[], env: NodeJS.ProcessEnv = process.env):
  Promise<{ responses: Record<string, unknown>[]; code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRY, ...argv], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({
      responses: stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)), code, stderr,
    }));
    child.stdin.end(lines.join('\n') + '\n');
  });
}

export function argvOf(options: BrokerOptions): string[] {
  return [
    '--policy', options.policy, '--policy-digest', options.policyDigest, '--repository', options.repository,
    '--workspace', options.workspace, ...options.writeDirs.flatMap((path) => ['--write-dir', path]),
    '--branch', options.branch, '--base-commit', options.baseCommit, '--log-dir', options.logDir,
    ...(options.manifest ? ['--manifest', options.manifest, '--manifest-digest', options.manifestDigest!] : []),
  ];
}
