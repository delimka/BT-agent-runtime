// Find programs on PATH the way Windows and POSIX actually run them, never in the current directory.

import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';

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

/** Resolve a program name or path to a real file. A relative path with a separator is taken from `cwd`. */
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
