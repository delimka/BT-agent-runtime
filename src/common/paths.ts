// Path containment checks.

import { isAbsolute, relative, sep } from 'node:path';

/** True if `path` is `root` or below it (case-insensitive on Windows). Resolve both first when links matter. */
export function inside(path: string, root: string): boolean {
  const rest = relative(root, path);
  return rest === '' || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep));
}
