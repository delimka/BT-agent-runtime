// Hash the Git state the checks examined, so a later edit is detected.
// Covers HEAD, the index and changed or untracked files; ignored and excluded files are not inputs.
// Docs: references/runner.md, section "Verification gate". Task: docs/backlog/V003-fingerprint.md.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { byCodePoint, canonical, sha256 } from '../common/digest.ts';

export const VERSION = 1;
const GIT_TIMEOUT_MS = 120_000;

/** The workspace cannot be fingerprinted reliably; verification must fail closed. */
export class FingerprintError extends Error {}

export interface Fingerprint {
  repository: string;
  head: string;
  digest: string;
  index: string;
  worktree: Record<string, string>; // path -> content state, for reporting differences.
}

export function fingerprintRecord(value: Fingerprint) {
  return { repository: value.repository, head: value.head, digest: value.digest };
}

function git(args: string[], cwd: string) {
  const result = spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    ...args], { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw new FingerprintError('Git could not inspect the workspace: ' + result.error.name);
  return { status: result.status, stdout: result.stdout };
}

const decode = (raw: Buffer) => raw.toString('utf8');

export function repositoryRoot(workspace: string): string {
  const result = git(['rev-parse', '--show-toplevel'], workspace);
  if (result.status !== 0) throw new FingerprintError('Verification needs a Git workspace.');
  return realpathSync.native(resolve(decode(result.stdout).trim()));
}

/** Glob match where '*' and '?' also match '/', as Python's fnmatchcase does. */
function globToRegExp(pattern: string): RegExp {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end === -1) source += '\\[';
      else {
        let body = pattern.slice(i + 1, end).replace(/\\/g, '\\\\');
        if (body.startsWith('!')) body = '^' + body.slice(1);
        source += '[' + body + ']';
        i = end;
      }
    } else source += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp('^' + source + '$', 's');
}

export function excluded(path: string, patterns: readonly string[]): boolean {
  const parts = path.split('/');
  for (const pattern of patterns) {
    if (pattern.endsWith('/')) {
      // A directory pattern matches any parent directory of the path.
      const expression = globToRegExp(pattern.slice(0, -1));
      for (let depth = 1; depth < parts.length; depth++) {
        if (expression.test(parts.slice(0, depth).join('/'))) return true;
      }
    } else if (globToRegExp(pattern).test(path)) return true;
  }
  return false;
}

/** Escape glob characters so a path matches only itself (Python's glob.escape). */
export function escapeGlob(path: string): string {
  return path.replace(/([*?[])/g, '[$1]');
}

function content(path: string): string {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new FingerprintError('Could not read a workspace input: ' + (error as Error).name);
  }
  if (info.isSymbolicLink()) return 'link:' + createHash('sha256').update(readlinkSync(path)).digest('hex');
  if (info.isDirectory()) {
    throw new FingerprintError('A changed submodule or nested repository cannot be fingerprinted: ' +
      path.split(/[\\/]/).pop() + '; commit it or exclude it in the manifest.');
  }
  if (!info.isFile()) throw new FingerprintError('Unsupported file type in the workspace: ' + path);
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch (error) {
    throw new FingerprintError('Could not read a workspace input: ' + (error as Error).name);
  }
  const executable = process.platform !== 'win32' && (info.mode & 0o111) !== 0;
  return (executable ? 'exec:' : 'file:') + createHash('sha256').update(data).digest('hex');
}

/** Paths from `git status --porcelain=v1 -z`; a rename or copy contributes both names. */
function statusPaths(raw: Buffer): string[] {
  const entries = splitNul(raw);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry.length) continue;
    if (entry.length < 4 || entry[2] !== 0x20) throw new FingerprintError('Unexpected Git status output.');
    paths.push(decode(entry.subarray(3)));
    if (entry[0] === 0x52 || entry[0] === 0x43) { // R or C
      const source = entries[++i];
      if (!source?.length) throw new FingerprintError('Unexpected Git rename output.');
      paths.push(decode(source));
    }
  }
  return paths;
}

function splitNul(raw: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      parts.push(raw.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < raw.length) parts.push(raw.subarray(start));
  return parts;
}

/** Tracked paths marked assume-unchanged or skip-worktree: Git would not report their edits. */
function hiddenEntries(top: string, skipped: (path: string) => boolean): string[] {
  const listed = git(['ls-files', '-v', '-z'], top);
  if (listed.status !== 0) throw new FingerprintError('Git could not list index flags.');
  const hidden: string[] = [];
  for (const entry of splitNul(listed.stdout)) {
    if (entry.length > 2) {
      const tag = String.fromCharCode(entry[0]!);
      const path = decode(entry.subarray(2));
      if ((tag !== tag.toUpperCase() || tag === 'S') && !skipped(path)) hidden.push(path);
    }
  }
  return hidden;
}

/** Private ignore rules outside the tree (info/exclude, core.excludesFile) decide what is an input. */
function ignoreRules(top: string): string {
  const digest = createHash('sha256');
  const found = git(['rev-parse', '--git-path', 'info/exclude'], top);
  const configured = git(['config', '--path', '--get', 'core.excludesFile'], top);
  for (const result of [found, configured]) {
    const name = result.status === 0 ? decode(result.stdout).trim() : '';
    digest.update(Buffer.concat([Buffer.from(name, 'utf8'), Buffer.from([0])]));
    const path = isAbsolute(name) ? name : join(top, name);
    if (name && existsSync(path) && statSync(path).isFile()) digest.update(readFileSync(path));
    digest.update(Buffer.from([0]));
  }
  return digest.digest('hex');
}

/** Fingerprint the repository containing `workspace`; `exclude` is relative to `workspace`. */
export function computeFingerprint(workspace: string, manifestDigest: string, exclude: readonly string[]): Fingerprint {
  const root = realpathSync.native(resolve(workspace));
  const top = repositoryRoot(root);
  const prefix = root === top ? '' : relative(top, root).split('\\').join('/') + '/';
  const skipped = (path: string) => exclude.length > 0 && path.startsWith(prefix) &&
    excluded(path.slice(prefix.length), exclude);
  const hidden = hiddenEntries(top, skipped);
  if (hidden.length) {
    throw new FingerprintError('Git hides edits to ' + hidden.slice(0, 5).join(', ') + ' (assume-unchanged or ' +
      'skip-worktree); clear the flag with git update-index or exclude the path.');
  }
  const headResult = git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], top);
  const head = headResult.status === 0 ? decode(headResult.stdout).trim() : 'unborn';
  const listed = git(['ls-files', '--stage', '-z'], top);
  if (listed.status !== 0) throw new FingerprintError('Git could not list the index.');
  const index = createHash('sha256');
  for (const entry of splitNul(listed.stdout).sort(Buffer.compare)) {
    const tab = entry.indexOf(0x09);
    if (entry.length && !skipped(decode(entry.subarray(tab + 1)))) index.update(Buffer.concat([entry, Buffer.from([0])]));
  }
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], top);
  if (status.status !== 0) throw new FingerprintError('Git could not report workspace status.');
  const worktree: Record<string, string> = {};
  for (const path of [...new Set(statusPaths(status.stdout))].sort(byCodePoint)) {
    if (!skipped(path)) worktree[path] = content(join(top, path));
  }
  const indexDigest = index.digest('hex');
  const material = { version: VERSION, repository: top, head, index: indexDigest, worktree,
    ignore_rules: ignoreRules(top), manifest: manifestDigest, exclude: [...exclude].sort(byCodePoint) };
  return { repository: top, head, digest: sha256(canonical(material)), index: indexDigest, worktree };
}

/** Human-readable list of what changed between two fingerprints of the same workspace. */
export function differences(before: Fingerprint, after: Fingerprint): string[] {
  const changed: string[] = [];
  if (before.repository !== after.repository) changed.push('repository');
  if (before.head !== after.head) changed.push('HEAD');
  if (before.index !== after.index) changed.push('index');
  for (const path of [...new Set([...Object.keys(before.worktree), ...Object.keys(after.worktree)])].sort(byCodePoint)) {
    if (before.worktree[path] !== after.worktree[path]) changed.push(path);
  }
  if (!changed.length && before.digest !== after.digest) changed.push('manifest or exclusions');
  return changed;
}
