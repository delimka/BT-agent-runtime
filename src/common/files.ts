// Atomic file replacement and UTC timestamps. Shared by the runner and verification.
// Docs: README.md, section "Code".

import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync,
  writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const REPLACE_RETRIES = [0.05, 0.1, 0.2, 0.4, 0.8];

/** UTC time with seconds and an explicit offset, e.g. 2026-12-11T13:51:51+00:00. */
export function now(): string {
  return new Date().toISOString().slice(0, 19) + '+00:00';
}

export function sleepSync(seconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
}

/** Write `text` to a temporary file beside `path`, flush it, then replace `path` in one step. */
export function atomicWrite(path: string, text: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const temporary = join(directory, '.' + basename(path) + '.' + randomBytes(6).toString('hex'));
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeSync(fd, text, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (const delay of [...REPLACE_RETRIES, null]) {
      try {
        renameSync(temporary, path);
        break;
      } catch (error) {
        // Sync clients and editors can hold the target briefly on Windows.
        const code = (error as NodeJS.ErrnoException).code;
        if (delay === null || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) throw error;
        sleepSync(delay);
      }
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Read UTF-8 text with universal newlines (CRLF and CR become LF), like Python's read_text. */
export function readText(path: string, stripBom = false): string {
  const text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n');
  return stripBom && text.startsWith('\uFEFF') ? text.slice(1) : text;
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
