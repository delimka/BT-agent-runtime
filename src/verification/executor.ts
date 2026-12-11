// Run one check without a shell, with a timeout and output limit, and record its outcome.
// Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V002-executor.md.

import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, realpathSync,
  statSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { inside } from '../common/paths.ts';
import { exited, newProcessGroup, terminateTree, waitForExit } from '../common/processes.ts';
import type { Check } from './manifest.ts';

export const OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
export const DIAGNOSTIC_BYTES = 4096;
export const POLL_SECONDS = 0.1;
// cmd.exe interprets these inside a batch file's command line; refuse rather than quote them.
const BATCH_METACHARACTERS = /[%^&|<>"!\r\n]/;

export const PASSED = 'passed';
export const FAILED = 'failed';
export const MISSING_EXECUTABLE = 'missing_executable';
export const START_FAILED = 'start_failed';
export const TIMED_OUT = 'timed_out';
export const OUTPUT_LIMIT = 'output_limit_exceeded';
export const CANCELLED = 'cancelled';

/** One check's outcome. Field names match the evidence format. */
export interface CheckResult {
  id: string;
  argv: string[];
  executable: string; // Resolved program, or '' when it could not be resolved.
  cwd: string;
  timeout_seconds: number;
  expect_exit_code: number;
  outcome: string;
  exit_code: number | null; // null when the process did not finish by itself.
  duration_seconds: number;
  log: string; // Log file name inside the private log directory.
  output_bytes: number;
  diagnostics: string; // Bounded tail of the output or the runner's own explanation; private.
}

export interface RunOptions {
  outputLimit?: number;
  poll?: number;
  signal?: AbortSignal; // Abort to cancel: the check's process tree is stopped and the outcome is `cancelled`.
}

function candidates(path: string): string[] {
  if (process.platform !== 'win32') return [path];
  // Windows runs only PATHEXT types; an extensionless `npm` beside `npm.cmd` is a shell script.
  const extensions = (process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    .map((item) => item.toLowerCase());
  if (extensions.includes(extname(path).toLowerCase())) return [path];
  return extensions.map((extension) => path + extension);
}

function runnable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find the program without consulting the runner's current directory. */
export function resolveExecutable(program: string, cwd: string): string | null {
  const roots = isAbsolute(program) || program.includes('/') || program.includes('\\')
    ? [isAbsolute(program) ? program : join(cwd, program)]
    : (process.env['PATH'] ?? process.env['Path'] ?? '').split(delimiter)
      .filter((directory) => directory && isAbsolute(directory)).map((directory) => join(directory, program));
  for (const root of roots) {
    for (const candidate of candidates(root)) {
      if (runnable(candidate)) return realpathSync.native(candidate);
    }
  }
  return null;
}

function tail(log: string, size: number): string {
  try {
    const fd = openSync(log, 'r');
    try {
      const length = Math.min(size, DIAGNOSTIC_BYTES);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

const delay = (seconds: number, signal?: AbortSignal) => new Promise<void>((done) => {
  const timer = setTimeout(done, seconds * 1000);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    done();
  }, { once: true });
});

/** Run one manifest check in `root`. Never throws for an ordinary failure. */
export async function runCheck(check: Check, root: string, logDir: string, index: number,
  options: RunOptions = {}): Promise<CheckResult> {
  const outputLimit = options.outputLimit ?? OUTPUT_LIMIT_BYTES;
  const poll = options.poll ?? POLL_SECONDS;
  mkdirSync(logDir, { recursive: true });
  const logName = String(index + 1).padStart(2, '0') + '-' + check.id + '.log';
  const log = join(logDir, logName);
  const result: CheckResult = {
    id: check.id, argv: [...check.argv], executable: '', cwd: check.cwd, timeout_seconds: check.timeoutSeconds,
    expect_exit_code: check.expectExitCode, outcome: START_FAILED, exit_code: null, duration_seconds: 0,
    log: logName, output_bytes: 0, diagnostics: '',
  };
  const explain = (outcome: string, message: string) => {
    result.outcome = outcome;
    result.diagnostics = message;
    writeFileSync(log, message + '\n', 'utf8');
    return result;
  };
  const top = realpathSync.native(resolve(root));
  let cwd: string | null = null;
  try {
    cwd = realpathSync.native(resolve(top, check.cwd));
  } catch {
    // Missing directory: reported below.
  }
  if (cwd === null || !statSync(cwd).isDirectory() || !inside(cwd, top)) {
    return explain(START_FAILED, 'Check cwd is missing or leaves the workspace: ' + check.cwd);
  }
  const executable = resolveExecutable(check.argv[0]!, cwd);
  if (executable === null) return explain(MISSING_EXECUTABLE, 'Executable not found: ' + check.argv[0]);
  result.executable = executable;
  let command = executable;
  let args = check.argv.slice(1);
  let verbatim = false;
  if (process.platform === 'win32' && ['.bat', '.cmd'].includes(extname(executable).toLowerCase())) {
    // Node starts batch files only through cmd.exe; arguments are refused rather than escaped.
    if (args.some((argument) => BATCH_METACHARACTERS.test(argument)) || /[%!\r\n]/.test(executable)) {
      return explain(START_FAILED, 'Batch-file arguments may not contain cmd.exe metacharacters; run the real executable.');
    }
    const line = [executable, ...args].map((part) => (/[\s()]/.test(part) ? '"' + part + '"' : part)).join(' ');
    command = process.env['ComSpec'] ?? 'cmd.exe';
    args = ['/d', '/s', '/c', '"' + line + '"'];
    verbatim = true;
  }
  const started = performance.now();
  const output = openSync(log, 'w');
  let outcome: string | null = null;
  try {
    let child: ChildProcess;
    try {
      child = spawn(command, args, { ...newProcessGroup(), cwd, stdio: ['ignore', output, output],
        windowsVerbatimArguments: verbatim });
    } catch (error) {
      return explain(START_FAILED, 'Check could not start: ' + (error as Error).name);
    }
    const spawnError = await new Promise<NodeJS.ErrnoException | null>((done) => {
      child.once('spawn', () => done(null));
      child.once('error', (error) => done(error));
    });
    if (spawnError) {
      return explain(spawnError.code === 'ENOENT' ? MISSING_EXECUTABLE : START_FAILED,
        'Check could not start: ' + (spawnError.code ?? spawnError.name));
    }
    const deadline = started + check.timeoutSeconds * 1000;
    try {
      while (!exited(child)) {
        if (options.signal?.aborted) outcome = CANCELLED;
        else if (fstatSync(output).size > outputLimit) outcome = OUTPUT_LIMIT;
        else if (performance.now() >= deadline) outcome = TIMED_OUT;
        if (outcome) {
          await terminateTree(child);
          break;
        }
        const exitedNow = waitForExit(child, Math.max(0, Math.min(poll, (deadline - performance.now()) / 1000)));
        await Promise.race([exitedNow, delay(poll, options.signal)]);
      }
    } catch (error) {
      await terminateTree(child);
      throw error;
    }
    await waitForExit(child, 15);
    result.duration_seconds = Math.round(performance.now() - started) / 1000;
    let size = fstatSync(output).size;
    if (outcome === null && size > outputLimit) outcome = OUTPUT_LIMIT; // Finished between polls but too large.
    if (size > outputLimit) {
      ftruncateSync(output, outputLimit);
      size = outputLimit;
    }
    result.output_bytes = size;
    if (outcome === null) {
      // A signal death is reported as a negative code, as POSIX subprocess libraries do.
      result.exit_code = child.exitCode ?? -(osConstants.signals[child.signalCode!] ?? 1);
      outcome = result.exit_code === check.expectExitCode ? PASSED : FAILED;
    }
    result.outcome = outcome;
  } finally {
    closeSync(output);
  }
  result.diagnostics = tail(log, result.output_bytes);
  return result;
}
