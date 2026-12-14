// Path arguments from the agent: relative, forward slashes, no escape by name, link or reparse point.
// Docs: docs/plans/mcp-capability-broker.md, section 2.1.

import { lstatSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { samePath } from '../common/paths.ts';
import { quote, Refusal } from './git.ts';

export const MAX_PATH_LENGTH = 4096;

/** Refuse a path argument that is not a plain repository-relative POSIX path. Returns it unchanged. */
export function checkPathSyntax(path: string): string {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) throw new Refusal('PATH_INVALID', 'Path must be 1-4096 characters.');
  if (/[\u0000-\u001f]/.test(path)) throw new Refusal('PATH_INVALID', 'Path contains a control character: ' + quote(path) + '.');
  if (path.startsWith('-')) throw new Refusal('PATH_INVALID', 'Path may not start with "-": ' + quote(path) + '.');
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) {
    throw new Refusal('PATH_OUTSIDE_REPOSITORY', 'Path must be relative to the repository: ' + quote(path) + '.');
  }
  if (path.includes('\\')) throw new Refusal('PATH_INVALID', 'Path must use forward slashes: ' + quote(path) + '.');
  // A colon names an alternate data stream on Windows and a pathspec magic prefix in Git.
  if (path.includes(':')) throw new Refusal('PATH_INVALID', 'Path may not contain ":": ' + quote(path) + '.');
  const parts = path.split('/');
  if (parts.includes('..')) throw new Refusal('PATH_OUTSIDE_REPOSITORY', 'Path may not contain "..": ' + quote(path) + '.');
  if (parts.some((part) => part === '' || part === '.')) {
    throw new Refusal('PATH_INVALID', 'Path has an empty or "." segment: ' + quote(path) + '.');
  }
  // Windows drops trailing dots and spaces, so "a." would name "a".
  if (parts.some((part) => /[. ]$/.test(part))) {
    throw new Refusal('PATH_INVALID', 'Path segments may not end with a dot or space: ' + quote(path) + '.');
  }
  if (parts.some((part) => part.toLowerCase() === '.git')) {
    throw new Refusal('PATH_GIT_DIR', 'Path is inside the Git directory: ' + quote(path) + '.');
  }
  return path;
}

/**
 * Every existing component of `path` below `root` must be a plain file or directory (no symlink, junction or
 * other reparse point) and the real path must be the same path inside `root`. A missing tail is allowed (a
 * deletion); its existing parents are still checked.
 */
export function checkPathLinks(root: string, path: string): void {
  let current = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let status;
    try {
      status = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Refusal('PATH_INVALID', 'Path cannot be inspected: ' + quote(path) + '.');
    }
    if (status.isSymbolicLink()) {
      throw new Refusal('PATH_LINK', 'Path goes through a link or reparse point: ' + quote(parts.slice(0, index + 1).join('/')) + '.');
    }
    if (index < parts.length - 1 && !status.isDirectory()) return; // A file in the middle: Git reports the path missing.
    let real: string;
    try {
      real = realpathSync.native(current);
    } catch {
      throw new Refusal('PATH_LINK', 'Path cannot be resolved: ' + quote(path) + '.');
    }
    const rest = relative(root, real);
    // A reparse point that lstat does not report still changes the resolved name.
    if (rest.startsWith('..') || !samePath(resolve(root, rest), resolve(current)) ||
      rest.split(sep).some((segment) => segment.toLowerCase() === '.git')) {
      throw new Refusal('PATH_LINK', 'Path resolves elsewhere: ' + quote(parts.slice(0, index + 1).join('/')) + '.');
    }
  }
}
