// commit_task_branch: commit listed files on the task branch, with hooks, without push or history rewrite.
// Docs: docs/plans/mcp-capability-broker.md, section 3.1.

import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  type Context, Refusal, checkBranch, checkHookSafety, checkNoOperation, checkRepository, git, gitPath, isProtected,
  literal, quote,
} from './git.ts';
import { checkPathLinks, checkPathSyntax } from './paths.ts';
import { runChild, tailOf } from './process.ts';

export const MAX_PATHS = 200;
export const MAX_MESSAGE = 5000;
export const MAX_SUBJECT = 100;
export const OUTPUT_TAIL_BYTES = 4096;

export interface CommitArguments {
  paths: string[];
  message: string;
}

export function checkMessage(message: string): void {
  if (message.length < 1 || message.length > MAX_MESSAGE) {
    throw new Refusal('INVALID_ARGUMENTS', 'message must be 1-' + MAX_MESSAGE + ' characters.');
  }
  if (message.includes('\0')) throw new Refusal('INVALID_ARGUMENTS', 'message may not contain NUL.');
  const subject = message.split('\n')[0]!.trim();
  if (subject.length < 1 || subject.length > MAX_SUBJECT) {
    throw new Refusal('INVALID_ARGUMENTS', 'The first line of message must be 1-' + MAX_SUBJECT + ' characters.');
  }
}

function author(context: Context): { name: string; email: string } {
  if (context.policy.author) return context.policy.author;
  // The owner's global identity; repository-local config is never used for the author.
  const read = (key: string) => git(context, ['config', '--global', '--get', key]).stdout.trim();
  const name = read('user.name');
  const email = read('user.email');
  if (!name || !email) {
    throw new Refusal('AUTHOR_UNKNOWN', 'No author identity: set author in the policy or user.name and user.email globally.');
  }
  return { name, email };
}

function checkPaths(context: Context, paths: string[]): string[] {
  if (paths.length < 1 || paths.length > MAX_PATHS) {
    throw new Refusal('INVALID_ARGUMENTS', 'paths must list 1-' + MAX_PATHS + ' files.');
  }
  const unique = [...new Set(paths)];
  for (const path of unique) {
    checkPathSyntax(path);
    checkPathLinks(context.repository, path);
    if (isProtected(context, path)) throw new Refusal('PATH_PROTECTED', 'Path is protected by the policy: ' + quote(path) + '.');
  }
  const ignored = git(context, ['check-ignore', '-z', '--stdin'], unique.join('\0') + '\0');
  const listed = ignored.stdout.split('\0').filter(Boolean);
  if (listed.length) throw new Refusal('PATH_IGNORED', 'Path is ignored by Git: ' + quote(listed[0]) + '.');
  for (const path of unique) {
    const full = join(context.repository, path);
    if (existsSync(full)) {
      if (!statSync(full).isFile()) throw new Refusal('PATH_INVALID', 'Path must name a file: ' + quote(path) + '.');
    } else if (git(context, ['ls-files', '--error-unmatch', '--', literal(path)]).status !== 0) {
      throw new Refusal('PATH_INVALID', 'Path matches no file and no tracked deletion: ' + quote(path) + '.');
    }
  }
  return unique;
}

function checkStaged(context: Context, paths: string[]): void {
  const staged = git(context, ['diff', '--cached', '--no-renames', '--name-only', '-z']);
  if (staged.status !== 0) throw new Refusal('GIT_FAILED', 'Git could not list staged changes.');
  const allowed = new Set(paths);
  const outside = staged.stdout.split('\0').filter((path) => path && !allowed.has(path));
  if (outside.length) {
    throw new Refusal('STAGED_OUTSIDE_LIST', 'The index has staged changes outside paths: ' + quote(outside[0]) + '.');
  }
}

/** Lock files Git leaves beside the index when it is stopped: index.lock and next-index-<pid>.lock. */
function indexLocks(indexPath: string): Set<string> {
  const name = basename(indexPath);
  try {
    return new Set(readdirSync(dirname(indexPath)).filter((entry) => entry === name + '.lock' ||
      /^next-index-\d+\.lock$/.test(entry)));
  } catch {
    return new Set();
  }
}

const revParse = (context: Context, ref: string) => {
  const result = git(context, ['rev-parse', '--verify', '-q', ref]);
  return result.status === 0 ? result.stdout.trim() : null;
};

export async function commitTaskBranch(context: Context, args: CommitArguments, callDir: string,
  timeoutSeconds: number): Promise<Record<string, unknown>> {
  checkMessage(args.message);
  checkRepository(context);
  const branch = checkBranch(context);
  checkNoOperation(context);
  const paths = checkPaths(context, args.paths);
  checkStaged(context, paths);
  checkHookSafety(context);
  const identity = author(context);
  const before = revParse(context, 'HEAD');
  if (before === null) throw new Refusal('GIT_FAILED', 'The task branch has no commit to build on.');
  const indexPath = gitPath(context, 'index');
  const savedIndex = existsSync(indexPath) ? readFileSync(indexPath) : null;
  // A lock that exists now belongs to someone else and is never removed; Git refuses to work while it stays.
  const locksBefore = indexLocks(indexPath);
  const restoreIndex = () => {
    if (savedIndex === null) rmSync(indexPath, { force: true });
    else writeFileSync(indexPath, savedIndex);
  };
  const specs = paths.map(literal);
  const added = git(context, ['add', '--', ...specs]);
  if (added.status !== 0) {
    restoreIndex();
    throw new Refusal('GIT_FAILED', 'git add failed: ' + quote(added.stderr.trim()) + '.');
  }
  if (git(context, ['diff', '--cached', '--quiet', 'HEAD', '--', ...specs]).status === 0) {
    restoreIndex();
    throw new Refusal('NOTHING_TO_COMMIT', 'The listed paths have no changes to commit.');
  }
  // Narrow the race between the checks above and Git reading the files and running the hooks. A process the agent
  // left running can still change them after this point; see the design note, section 2.1.
  try {
    for (const path of paths) checkPathLinks(context.repository, path);
    checkHookSafety(context);
  } catch (error) {
    restoreIndex();
    throw error;
  }
  const output = join(callDir, 'git-commit.log');
  const result = await runChild([context.gitProgram, '-c', 'core.fsmonitor=false', '-c', 'user.name=' + identity.name,
    '-c', 'user.email=' + identity.email, 'commit', '-F', '-', '--', ...specs],
  { cwd: context.repository, env: context.env, timeoutSeconds, outputFile: output, input: args.message });
  if (result.timedOut || result.exitCode !== 0) {
    // runChild stopped the whole process tree, so a lock created during this call has no owner left.
    for (const lock of indexLocks(indexPath)) {
      if (!locksBefore.has(lock)) rmSync(join(dirname(indexPath), lock), { force: true });
    }
    const after = revParse(context, 'HEAD');
    if (after === before) restoreIndex();
    const tail = tailOf(output, OUTPUT_TAIL_BYTES);
    if (result.timedOut) {
      throw new Refusal('TIMEOUT', 'git commit (with hooks) did not finish within ' + timeoutSeconds + ' seconds.',
        { output_tail: tail });
    }
    throw new Refusal('HOOK_FAILED', 'git commit failed, most likely in a hook; nothing was committed' +
      (result.startError ? ' (' + result.startError + ')' : '') + '.', { exit_code: result.exitCode, output_tail: tail });
  }
  const commit = revParse(context, 'HEAD');
  const parent = revParse(context, 'HEAD^');
  if (commit === null || parent !== before) {
    throw new Refusal('GIT_FAILED', 'The new commit does not sit on the previous HEAD; inspect the branch.');
  }
  const listed = git(context, ['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', commit]);
  return { commit, branch, files: listed.stdout.split('\0').filter(Boolean) };
}
