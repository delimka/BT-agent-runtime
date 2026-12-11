// Task front matter, private run checkpoints, the runner lock and workspace initialization.
// Docs: references/runner.md.

import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, now, readText } from '../common/files.ts';
import { inside, posixRelative, resolvePath } from '../common/paths.ts';

export const START = '<!-- agent-run:start -->';
export const END = '<!-- agent-run:end -->';
// Allowlist: every other status (review, waiting_for_approval, parked, custom gates...) stops the runner.
export const RUNNABLE = new Set(['todo', 'in_progress', 'waiting_for_quota']);
// An agent's request for review; with a verification manifest it stands only after trusted checks pass.
export const REVIEW = 'review';
// Completion claims an agent might write instead; with a manifest they are review requests too, so no spelling
// skips the checks. Other stops (waiting_for_approval, blocked, custom gates) never run checks.
export const COMPLETION_CLAIMS = new Set(['review', 'in_review', 'ready_for_review', 'done', 'complete', 'completed',
  'finished', 'approved', 'accepted', 'verified', 'passed', 'ready']);
const TEMPLATE = fileURLToPath(new URL('../../assets/HANDOFF.md', import.meta.url));

/** A refused request or configuration: the message is shown and the runner exits with 1. */
export class RunnerError extends Error {}

export interface TaskFields {
  status: string;
  provider: string;
}

export function claimsCompletion(status: string): boolean {
  return COMPLETION_CLAIMS.has(status.toLowerCase().replaceAll('-', '_'));
}

function parseTask(path: string) {
  const text = readText(path, true);
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/d.exec(text);
  if (!match) throw new RunnerError('Task needs YAML front matter.');
  const fields: Record<string, string> = {};
  for (const field of ['status', 'provider']) {
    const found = [...match[1]!.matchAll(new RegExp('^' + field + ':\\s*([\\p{L}\\p{N}_-]+)[ \\t]*(?:#.*)?$', 'gmu'))];
    if (found.length !== 1) throw new RunnerError('Task needs exactly one unquoted ' + field + ' field.');
    fields[field] = found[0]![1]!;
  }
  const [start, end] = match.indices![1]!;
  return { text, header: match[1]!, start, end, fields: fields as unknown as TaskFields };
}

export function frontmatter(path: string): TaskFields {
  return parseTask(path).fields;
}

export function taskState(path: string, status: string, provider: string): void {
  const { text, header, start, end } = parseTask(path);
  let updated = header;
  for (const [key, value] of [['status', status], ['provider', provider]] as const) {
    updated = updated.replace(new RegExp('^' + key + ':[^\\n]*', 'gm'), () => key + ': ' + value);
  }
  atomicWrite(path, text.slice(0, start) + updated + text.slice(end));
}

export function within(workspace: string, value: string): string {
  const path = resolvePath(resolve(workspace, value));
  if (!inside(path, workspace)) throw new RunnerError('Task and shared handoff must stay inside the workspace.');
  return path;
}

export function git(args: string[], cwd: string, input?: string) {
  const result = spawnSync('git', args, { cwd, input, timeout: 15000, windowsHide: true });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.toString('utf8') };
}

export function initialize(workspace: string, handoff: string, settingsPath: string): void {
  const relative = posixRelative(workspace, handoff);
  const logs = posixRelative(workspace, join(dirname(handoff), '.agent-runs'));
  const tracked = git(['ls-files', '--', relative, logs], workspace);
  if (tracked.status !== 0 || tracked.stdout.trim()) {
    throw new RunnerError('Use a Git workspace with an untracked private handoff/log location.');
  }
  if (!existsSync(handoff)) atomicWrite(handoff, readText(TEMPLATE));
  const ignore = join(workspace, '.gitignore');
  let text = existsSync(ignore) ? readText(ignore) : '';
  for (const entry of ['/' + relative, '/' + logs + '/', '/' + posixRelative(workspace, settingsPath)]) {
    if (!text.split('\n').includes(entry)) text = text.replace(/\n+$/, '') + '\n' + entry + '\n';
  }
  atomicWrite(ignore, text);
}

const count = (text: string, part: string) => text.split(part).length - 1;

export function checkpoint(handoff: string, run: string, task: string, provider: string, status: string,
  attempts: object[]): void {
  let text = readText(handoff);
  const record = { updated_utc: now(), task, provider, status, run_directory: run, attempts };
  const block = START + '\n```json\n' + JSON.stringify(record, null, 2) + '\n```\n' + END;
  if (count(text, START) !== count(text, END) || count(text, START) > 1) {
    throw new RunnerError('Shared handoff has malformed generated markers.');
  }
  if (text.includes(START)) {
    const begin = text.indexOf(START);
    const finish = text.indexOf(END) + END.length;
    if (finish <= begin) throw new RunnerError('Shared handoff markers are out of order.');
    text = text.slice(0, begin) + block + text.slice(finish);
  } else {
    text = text.replace(/\s+$/, '') + '\n\n' + block + '\n';
  }
  atomicWrite(handoff, text);
  atomicWrite(join(run, 'state.json'), JSON.stringify(record, null, 2) + '\n');
}

/** Hold the per-workspace runner lock while `body` runs; a second runner is refused, not queued. */
export async function withRunnerLock<T>(directory: string, body: () => Promise<T>): Promise<T> {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'runner.lock');
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new RunnerError('A runner lock exists; inspect ' + path + ' before retrying.');
    }
    throw error;
  }
  try {
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, started_utc: now() }));
    } finally {
      closeSync(fd);
    }
    return await body();
  } finally {
    rmSync(path, { force: true });
  }
}
