// Shared test setup: throwaway Git repositories and an owner directory outside them for trusted files.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA, VERSION } from '../src/verification/manifest.ts';

export const CHECK_SCRIPT = fileURLToPath(new URL('./fixtures/check.mjs', import.meta.url));

export function manifestData(checks: object[], extra: object = {}) {
  return { schema: SCHEMA, version: VERSION, checks, ...extra };
}

export const encode = (data: unknown) => Buffer.from(JSON.stringify(data), 'utf8');

export class GitWorkspace {
  readonly root: string;
  readonly workspace: string;
  readonly owner: string;
  readonly marker: string;

  constructor(prefix = 'verification & ') {
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
    this.workspace = join(this.root, 'work');
    this.owner = join(this.root, 'owner');
    mkdirSync(this.workspace);
    mkdirSync(this.owner);
    execFileSync('git', ['init', '-q', this.workspace]);
    for (const [key, value] of [['user.email', 'test@example.invalid'], ['user.name', 'Test'], ['core.autocrlf', 'false']]) {
      this.git('config', key!, value!);
    }
    this.marker = join(this.owner, 'checks-ran.txt');
  }

  git(...args: string[]): void {
    execFileSync('git', args, { cwd: this.workspace, stdio: 'ignore' });
  }

  check(id: string, action: string, args: string[] = [], extra: object = {}): object {
    return { id, argv: [process.execPath, CHECK_SCRIPT, action, this.marker, ...args], timeout_seconds: 30, ...extra };
  }

  writeManifest(checks: object[], name = 'manifest.json', extra: object = {}): string {
    const path = join(this.owner, name);
    writeFileSync(path, encode(manifestData(checks, extra)));
    return path;
  }

  ran(): string[] {
    return existsSync(this.marker) ? readFileSync(this.marker, 'utf8').split('\n').filter(Boolean) : [];
  }

  cleanup(): void {
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5 });
  }
}
