// Read and validate the owner's check list; refuse a manifest that agents could edit. Runs nothing.
// Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V001-manifest.md.

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { sha256 } from '../common/digest.ts';
import { isObject, JsonError, type JsonValue, parseStrictJson } from '../common/json.ts';
import { inside } from '../common/paths.ts';

export const SCHEMA = 'agent-handoff/verification-manifest';
export const VERSION = 1;
export const MAX_BYTES = 256 * 1024;
export const MAX_CHECKS = 64;
export const MAX_ARGS = 256;
export const MAX_ARG_LENGTH = 4096;
export const MAX_EXCLUDES = 256;
export const MAX_TIMEOUT_SECONDS = 24 * 3600;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TOP_FIELDS = new Set(['schema', 'version', 'checks', 'exclude']);
const CHECK_FIELDS = new Set(['id', 'argv', 'cwd', 'timeout_seconds', 'expect_exit_code']);
const REQUIRED_CHECK_FIELDS = ['id', 'argv', 'timeout_seconds'];

/** The manifest is missing, untrusted or malformed; verification must fail closed. */
export class ManifestError extends Error {}

export interface Check {
  id: string;
  argv: string[];
  cwd: string; // Relative to the verify root, POSIX separators.
  timeoutSeconds: number;
  expectExitCode: number;
}

export interface Manifest {
  path: string;
  digest: string; // sha256 of the exact bytes parsed.
  checks: Check[];
  exclude: string[]; // Root-relative glob patterns; a trailing '/' names a directory.
}

function relativePath(value: unknown, what: string, allowDot = true): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.length > MAX_ARG_LENGTH) {
    throw new ManifestError(what + ' must be a non-empty string.');
  }
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new ManifestError(what + ' must be a relative path with forward slashes: ' + JSON.stringify(value) + '.');
  }
  const parts = value.replace(/\/+$/, '').split('/');
  if (parts.includes('..') || (!allowDot && parts.length === 1 && parts[0] === '.')) {
    throw new ManifestError(what + ' may not leave the workspace: ' + JSON.stringify(value) + '.');
  }
  return value;
}

function unknownFields(raw: object, allowed: Set<string>): string[] {
  return Object.keys(raw).filter((key) => !allowed.has(key)).sort();
}

function parseCheck(raw: JsonValue, index: number): Check {
  const where = 'Check ' + (index + 1);
  if (!isObject(raw)) throw new ManifestError(where + ' must be an object.');
  const unknown = unknownFields(raw, CHECK_FIELDS);
  if (unknown.length) throw new ManifestError(where + ' has unknown fields: ' + unknown.join(', ') + '.');
  const missing = REQUIRED_CHECK_FIELDS.filter((key) => !(key in raw)).sort();
  if (missing.length) throw new ManifestError(where + ' is missing: ' + missing.join(', ') + '.');
  const id = raw['id'];
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new ManifestError(where + ' id must match [A-Za-z0-9][A-Za-z0-9_.-]{0,63}.');
  }
  const argv = raw['argv'];
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > MAX_ARGS) {
    throw new ManifestError(where + ' argv must be a list of 1-' + MAX_ARGS + ' strings; shell strings are not accepted.');
  }
  for (const argument of argv) {
    if (typeof argument !== 'string' || argument.includes('\0') || argument.length > MAX_ARG_LENGTH) {
      throw new ManifestError(where + ' argv entries must be strings without NUL characters.');
    }
  }
  const program = argv[0] as string;
  if (!program.trim()) throw new ManifestError(where + ' argv[0] must name a program.');
  if (!isAbsolute(program) && (program.includes('/') || program.includes('\\'))) {
    // A relative program path is resolved from the check's cwd and must stay under the verify root.
    relativePath(program, where + ' argv[0]', false);
  }
  const cwd = relativePath(raw['cwd'] ?? '.', where + ' cwd');
  const timeout = raw['timeout_seconds'];
  const seconds = typeof timeout === 'bigint' ? Number(timeout) : timeout;
  if (typeof seconds !== 'number' || !(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)) {
    throw new ManifestError(where + ' timeout_seconds must be greater than 0 and at most ' + MAX_TIMEOUT_SECONDS + '.');
  }
  const expected = raw['expect_exit_code'] ?? 0n;
  if (typeof expected !== 'bigint' || expected < -(2n ** 31n) || expected >= 2n ** 32n) {
    throw new ManifestError(where + ' expect_exit_code must be an integer.');
  }
  return { id, argv: argv as string[], cwd, timeoutSeconds: seconds, expectExitCode: Number(expected) };
}

/** Validate manifest bytes. Throws ManifestError for anything unexpected. */
export function parseManifest(data: Uint8Array, path = '<memory>'): Manifest {
  if (data.length > MAX_BYTES) throw new ManifestError('Manifest is larger than ' + MAX_BYTES + ' bytes.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw new ManifestError('Manifest must be UTF-8 JSON.');
  }
  let raw: JsonValue;
  try {
    raw = parseStrictJson(text);
  } catch (error) {
    if (!(error instanceof JsonError)) throw error;
    const message = error.message.startsWith('repeats the key') ? 'Manifest ' + error.message + '.' :
      error.message.startsWith('Numbers must be finite') ? 'Manifest numbers must be finite.' :
      'Manifest is not valid JSON: ' + error.message + '.';
    throw new ManifestError(message);
  }
  if (!isObject(raw)) throw new ManifestError('Manifest must be a JSON object.');
  const unknown = unknownFields(raw, TOP_FIELDS);
  if (unknown.length) throw new ManifestError('Manifest has unknown fields: ' + unknown.join(', ') + '.');
  if (raw['schema'] !== SCHEMA) throw new ManifestError('Manifest schema must be ' + JSON.stringify(SCHEMA) + '.');
  if (raw['version'] !== BigInt(VERSION)) {
    throw new ManifestError('Unsupported manifest version; this runtime reads version ' + VERSION + '.');
  }
  const checks = raw['checks'];
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > MAX_CHECKS) {
    throw new ManifestError('Manifest needs 1-' + MAX_CHECKS + ' checks.');
  }
  const parsed = checks.map(parseCheck);
  const ids = parsed.map((check) => check.id);
  const duplicates = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))].sort();
  if (duplicates.length) throw new ManifestError('Manifest repeats check ids: ' + duplicates.join(', ') + '.');
  const exclude = raw['exclude'] ?? [];
  if (!Array.isArray(exclude) || exclude.length > MAX_EXCLUDES) {
    throw new ManifestError('Manifest exclude must be a list of at most ' + MAX_EXCLUDES + ' patterns.');
  }
  const patterns = exclude.map((pattern) => relativePath(pattern, 'Exclude pattern', false));
  if (new Set(patterns).size !== patterns.length) throw new ManifestError('Manifest repeats an exclude pattern.');
  return { path, digest: sha256(data), checks: parsed, exclude: patterns };
}

/**
 * Load a manifest that agents cannot edit: it must live outside every agent-writable root. Both the path as
 * given and its resolved target are checked; the digest covers the exact bytes that were parsed.
 */
export function loadTrusted(value: string, untrustedRoots: string[]): Manifest {
  const given = resolve(value);
  let resolved: string;
  try {
    resolved = realpathSync.native(given);
  } catch {
    throw new ManifestError('Verification manifest not found: ' + given);
  }
  for (const root of untrustedRoots) {
    let real = resolve(root);
    try {
      real = realpathSync.native(real);
    } catch {
      // A missing root cannot contain the manifest's real path; the literal check still applies.
    }
    if (inside(given, resolve(root)) || inside(given, real) || inside(resolved, real)) {
      throw new ManifestError('Verification manifest must be outside the workspace, repository and every ' +
        '--write-dir, where agents cannot edit it: ' + given);
    }
  }
  if (!statSync(resolved).isFile()) throw new ManifestError('Verification manifest must be a regular file: ' + given);
  let data: Buffer;
  try {
    data = readFileSync(resolved);
  } catch (error) {
    throw new ManifestError('Verification manifest could not be read: ' + (error as Error).message);
  }
  return parseManifest(data, resolved);
}
