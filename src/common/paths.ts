// Path containment checks.

import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** True if `path` is `root` or below it (case-insensitive on Windows). Resolve both first when links matter. */
export function inside(path: string, root: string): boolean {
  const rest = relative(root, path);
  return rest === '' || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep));
}

/** Absolute path with links resolved as far as the path exists, like Python's Path.resolve(). */
export function resolvePath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(resolvePath(parent), basename(absolute));
  }
}

/** `path` relative to `root` with forward slashes, as Git and the shared handoff name it. */
export function posixRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

/** Same location; Windows paths compare without case. */
export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * True if `given` (as written) or `real` (its resolved target) lies in any of `roots`, each compared both as
 * given and resolved. Used to keep owner files out of every agent-writable location.
 */
export function insideAnyRoot(given: string, real: string, roots: string[]): boolean {
  for (const root of roots) {
    let resolvedRoot = resolve(root);
    try {
      resolvedRoot = realpathSync.native(resolvedRoot);
    } catch {
      // A missing root cannot contain the real path; the literal check still applies.
    }
    if (inside(given, resolve(root)) || inside(given, resolvedRoot) || inside(real, resolvedRoot)) return true;
  }
  return false;
}
