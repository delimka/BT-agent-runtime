// Run one broker child process: argv only, clean environment, timeout with process-tree stop, output to a file.
// Docs: docs/plans/mcp-capability-broker.md, section 3.

import { spawn } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import { resolveExecutable } from '../common/executables.ts';
import { exited, newProcessGroup, terminateTree, waitForExit } from '../common/processes.ts';

export const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
// cmd.exe interprets these inside a batch file's command line; refuse rather than quote them.
const BATCH_METACHARACTERS = /[%^&|<>"!\r\n]/;
// Variables every child needs to find programs, the owner's home and a temporary directory.
const BASE_ENVIRONMENT = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES',
  'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'LANG', 'LC_ALL', 'USER', 'USERNAME', 'LOGNAME', 'SHELL',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];

/** The owner's allow list applied to `source`; Git variables never pass, so the repository cannot be redirected. */
export function cleanEnvironment(extra: string[], source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = new Set([...BASE_ENVIRONMENT, ...extra].map((name) => name.toUpperCase()));
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toUpperCase()) && !/^GIT_/i.test(name)) result[name] = value;
  }
  result['GIT_TERMINAL_PROMPT'] = '0';
  return result;
}

export interface ChildResult {
  exitCode: number | null; // null when the process did not finish by itself.
  timedOut: boolean;
  startError: string | null;
  outputBytes: number;
}

export interface ChildOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSeconds: number;
  outputFile: string;
  input?: string;
}

/** Program and arguments as Node can start them; batch files go through cmd.exe with refused metacharacters. */
export function prepare(argv: string[], cwd: string): { command: string; args: string[]; verbatim: boolean } | string {
  const executable = resolveExecutable(argv[0]!, cwd);
  if (executable === null) return 'Executable not found: ' + argv[0];
  const args = argv.slice(1);
  if (process.platform === 'win32' && ['.bat', '.cmd'].includes(extname(executable).toLowerCase())) {
    if (args.some((argument) => BATCH_METACHARACTERS.test(argument)) || /[%!\r\n]/.test(executable)) {
      return 'Batch-file arguments may not contain cmd.exe metacharacters.';
    }
    const line = [executable, ...args].map((part) => (/[\s()]/.test(part) ? '"' + part + '"' : part)).join(' ');
    return { command: process.env['ComSpec'] ?? 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true };
  }
  return { command: executable, args, verbatim: false };
}

/** Run `argv` to completion or timeout. Never throws for an ordinary failure. */
export async function runChild(argv: string[], options: ChildOptions): Promise<ChildResult> {
  const result: ChildResult = { exitCode: null, timedOut: false, startError: null, outputBytes: 0 };
  const prepared = prepare(argv, options.cwd);
  if (typeof prepared === 'string') {
    result.startError = prepared;
    return result;
  }
  // Not append mode: MSYS programs (Git hooks on Windows) cannot write to an append-only handle.
  const output = openSync(options.outputFile, 'w');
  try {
    const child = spawn(prepared.command, prepared.args, {
      ...newProcessGroup(), cwd: options.cwd, env: options.env, windowsVerbatimArguments: prepared.verbatim,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', output, output],
    });
    const spawnError = await new Promise<Error | null>((done) => {
      child.once('spawn', () => done(null));
      child.once('error', (error) => done(error));
    });
    if (spawnError) {
      result.startError = 'Could not start ' + argv[0] + ': ' + ((spawnError as NodeJS.ErrnoException).code ?? spawnError.name);
      return result;
    }
    child.on('error', () => {});
    if (options.input !== undefined) {
      child.stdin!.on('error', () => {});
      child.stdin!.end(options.input, 'utf8');
    }
    const deadline = performance.now() + options.timeoutSeconds * 1000;
    while (!exited(child)) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        result.timedOut = true;
        await terminateTree(child);
        break;
      }
      if (fstatSync(output).size > OUTPUT_LIMIT_BYTES) {
        await terminateTree(child);
        break;
      }
      await waitForExit(child, Math.min(0.2, remaining / 1000));
    }
    await waitForExit(child, 15);
    if (!result.timedOut) result.exitCode = child.exitCode;
    result.outputBytes = fstatSync(output).size;
  } finally {
    closeSync(output);
  }
  return result;
}

/** The last `bytes` of a file as text; '' when it cannot be read. */
export function tailOf(path: string, bytes: number): string {
  try {
    const fd = openSync(path, 'r');
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, bytes);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      return (size > length ? '[...]\n' : '') + buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}
