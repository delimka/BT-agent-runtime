// Execute one provider process, request checkpoints and stop its process tree.
// Docs: references/runner.md.

import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, openSync, rmSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { atomicWrite } from '../common/files.ts';
import { exited, processGroupFor, terminateTree } from '../common/processes.ts';
import { terminalOutcome } from './events.ts';
import { DEFAULT_QUOTA_GRACE, STOP_FILE, USAGE_POLL_SECONDS } from './quota.ts';

/** The owner pressed Ctrl-C (or the run was otherwise cancelled). */
export class InterruptedError extends Error {}
export class ProviderTimeoutError extends Error {}

function waitOrAbort(child: ChildProcess, milliseconds: number, signal?: AbortSignal): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      signal?.removeEventListener('abort', done);
      resolve(exited(child));
    };
    const timer = setTimeout(done, milliseconds);
    child.once('exit', done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function started(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once('spawn', () => {
      child.on('error', () => {}); // Later errors (a failed kill) are handled where they happen.
      resolve();
    });
    child.once('error', reject);
  });
}

export interface ExecuteOptions {
  watch?: (() => string | null) | null;
  grace?: number;
  poll?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv; // Default: the runner's own environment.
  progress?: (() => void) | null; // Called about every PROGRESS_POLL_SECONDS and once after the process ends.
}

export const PROGRESS_POLL_SECONDS = 1;

/**
 * Run one provider. Returns [outcome, threshold reason or null].
 *
 * When watch() reports a crossed usage threshold, the runner writes STOP_FILE so the agent finishes its current
 * step, checkpoints and stops; after `grace` seconds the process tree is stopped.
 */
export async function execute(command: string[], prompt: string, workspace: string, run: string, provider: string,
  timeoutSeconds: number, options: ExecuteOptions = {}): Promise<[string, string | null]> {
  const { watch = null, grace = DEFAULT_QUOTA_GRACE, poll = USAGE_POLL_SECONDS, signal, env, progress = null } = options;
  // The prompt uses this compatible path for every attempt; a previous provider's request is spent.
  rmSync(join(run, STOP_FILE), { force: true });
  const stdout = join(run, provider + '.jsonl');
  const stderr = join(run, provider + '.stderr.log');
  let reason: string | null = null; // Set only when the stop request was written during this run.
  let stoppedForThreshold = false;
  const out = openSync(stdout, 'w');
  const err = openSync(stderr, 'w');
  let child: ChildProcess;
  try {
    child = spawn(command[0]!, command.slice(1), { cwd: workspace, env: env ?? process.env, stdio: ['pipe', out, err],
      ...processGroupFor(command[0]!) });
  } finally {
    closeSync(out);
    closeSync(err);
  }
  await started(child);
  try {
    // The CLI may exit before reading its prompt; its exit status and output decide below.
    child.stdin!.on('error', () => {});
    child.stdin!.end(prompt, 'utf8');
    const deadline = performance.now() + timeoutSeconds * 1000;
    const tick = progress === null ? Infinity : PROGRESS_POLL_SECONDS * 1000;
    let nextWatch = performance.now() + poll * 1000;
    let stopBy: number | null = null;
    for (;;) {
      if (signal?.aborted) throw new InterruptedError('Interrupted.');
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new ProviderTimeoutError(provider + ' timed out after ' + timeoutSeconds + ' seconds.');
      const untilWatch = Math.max(0, nextWatch - performance.now());
      const ended = await waitOrAbort(child, Math.min(untilWatch, remaining, tick), signal);
      progress?.();
      if (ended) break;
      if (signal?.aborted) throw new InterruptedError('Interrupted.');
      if (performance.now() < nextWatch) continue; // A progress tick only.
      nextWatch = performance.now() + poll * 1000;
      if (watch !== null && reason === null) {
        const crossed = watch();
        if (crossed) {
          atomicWrite(join(run, STOP_FILE), crossed + '\n');
          reason = crossed;
          console.log(provider + ': ' + reason + '; asked the agent to checkpoint and stop.');
          stopBy = performance.now() + grace * 1000;
        }
      }
      if (stopBy !== null && performance.now() >= stopBy) {
        if (!exited(child)) {
          await terminateTree(child);
          stoppedForThreshold = true;
        }
        break;
      }
    }
  } catch (error) {
    // Timeout, Ctrl-C, or a failing usage check or stop-file write: never leave the agent running.
    await terminateTree(child);
    throw error;
  }
  progress?.(); // The last lines the provider wrote.
  if (watch !== null) watch(); // Record the final usage for the next provider choice; it does not relabel this outcome.
  const code = child.exitCode ?? -(constants.signals[child.signalCode as NodeJS.Signals] ?? 1);
  const outcome = terminalOutcome(stdout, stderr, code);
  return [stoppedForThreshold ? 'quota_threshold' : outcome, reason];
}
