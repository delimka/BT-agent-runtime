// Git queries and the repository checks shared by the mutating tools: allowed repository, task branch,
// no operation in progress, repository-local config and hooks as the owner expects, protected paths unchanged.
// Docs: docs/plans/mcp-capability-broker.md, sections 2.1 and 3.1.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256 } from '../common/digest.ts';
import { inside, insideAnyRoot, posixRelative, samePath } from '../common/paths.ts';
import type { Policy } from './policy.ts';

const GIT_TIMEOUT_MS = 60_000;

/** A tool call is refused for a stated rule. `code` is a stable string; `reason` names the rule and value. */
export class Refusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, reason: string, details: Record<string, unknown> = {}) {
    super(reason);
    this.code = code;
    this.details = details;
  }
}

/** A value echoed in a refusal: JSON-quoted and cut to 200 characters. */
export function quote(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  return JSON.stringify(text.length > 200 ? text.slice(0, 200) + '...' : text);
}

/** Everything the broker knows about its run, fixed by the runner in the server's argv. */
export interface Context {
  policy: Policy;
  repository: string; // Real path of the repository's top level.
  workspace: string;
  writeDirs: string[];
  branch: string; // The task branch the runner expects.
  baseCommit: string; // The policy base ref as resolved by the runner before the model started.
  logDir: string;
  manifest: string | null;
  manifestDigest: string | null;
  env: NodeJS.ProcessEnv; // Clean environment for every child process.
  gitProgram: string; // Absolute path of git, resolved from PATH only (never the repository).
}

export interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function git(context: Pick<Context, 'repository' | 'env' | 'gitProgram'>, args: string[], input?: string): GitResult {
  const result = spawnSync(context.gitProgram, ['-c', 'core.fsmonitor=false', ...args], {
    cwd: context.repository, env: context.env, input, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true,
    maxBuffer: 256 * 1024 * 1024, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw new Refusal('GIT_FAILED', 'Git could not run: ' + result.error.name + '.');
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export const literal = (path: string) => ':(literal)' + path;

/** The real top level of the Git repository around `directory`, or null. */
export function topLevel(directory: string, env: NodeJS.ProcessEnv, program: string): string | null {
  const result = spawnSync(program, ['rev-parse', '--show-toplevel'], {
    cwd: directory, env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) return null;
  try {
    return realpathSync.native(resolve(result.stdout.trim()));
  } catch {
    return null;
  }
}

/** The repository is the one the runner named and it is on the policy's allow list (real paths). */
export function checkRepository(context: Context): void {
  const top = topLevel(context.repository, context.env, context.gitProgram);
  if (top === null || !samePath(top, context.repository)) {
    throw new Refusal('REPOSITORY_NOT_ALLOWED', 'The broker repository is not the top level of a Git repository: ' +
      quote(context.repository) + '.');
  }
  const allowed = context.policy.repositories.some((path) => {
    try {
      return samePath(realpathSync.native(resolve(path)), top);
    } catch {
      return false;
    }
  });
  if (!allowed) throw new Refusal('REPOSITORY_NOT_ALLOWED', 'Repository is not on the policy allow list: ' + quote(top) + '.');
}

/** The branch name HEAD points to, or null for a detached HEAD. */
export function currentBranch(context: Pick<Context, 'repository' | 'env' | 'gitProgram'>): string | null {
  const result = git(context, ['symbolic-ref', '-q', 'HEAD']);
  const ref = result.stdout.trim();
  return result.status === 0 && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

export function checkBranch(context: Context): string {
  const branch = currentBranch(context);
  if (branch === null) throw new Refusal('DETACHED_HEAD', 'HEAD is not on a branch.');
  if (!context.policy.branchPattern.test(branch) || branch === context.policy.baseRef) {
    throw new Refusal('BRANCH_NOT_ALLOWED', 'Branch does not match the policy branch pattern: ' + quote(branch) + '.');
  }
  if (branch !== context.branch) {
    throw new Refusal('BRANCH_NOT_EXPECTED', 'Branch ' + quote(branch) + ' is not the task branch ' +
      quote(context.branch) + ' the runner started on.');
  }
  return branch;
}

export function gitPath(context: Context, name: string): string {
  const result = git(context, ['rev-parse', '--git-path', name]);
  if (result.status !== 0) throw new Refusal('GIT_FAILED', 'Git could not name ' + quote(name) + '.');
  return resolve(context.repository, result.stdout.trim());
}

export function checkNoOperation(context: Context): void {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']) {
    if (existsSync(gitPath(context, name))) {
      throw new Refusal('OPERATION_IN_PROGRESS', 'A Git operation is in progress (' + name + ').');
    }
  }
}

// Repository-local keys that cannot run code or redirect Git. Any other key needs an exact policy expectation.
const SAFE_CONFIG = [
  /^core\.(repositoryformatversion|filemode|logallrefupdates|symlinks|ignorecase|precomposeunicode|autocrlf|eol|safecrlf|longpaths|quotepath)$/,
  /^remote\.[^\n]+\.(url|fetch|pushurl|tagopt|prune)$/, /^branch\.[^\n]+\.(remote|merge|rebase|pushremote)$/,
  /^user\.(name|email)$/, // Ignored: the broker always passes the author on the command line.
];

/** Normalise a config key as Git compares it: section and name without case, subsection as written. */
function configKey(key: string): string {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  if (first === last) return key.toLowerCase();
  return key.slice(0, first).toLowerCase() + key.slice(first, last + 1) + key.slice(last + 1).toLowerCase();
}

export function checkGitConfig(context: Context): void {
  const result = git(context, ['config', '--local', '--no-includes', '--list', '-z']);
  if (result.status !== 0 && result.stdout !== '') throw new Refusal('GIT_FAILED', 'Git could not list local config.');
  const found = new Map<string, string[]>();
  for (const entry of result.stdout.split('\0').filter(Boolean)) {
    const split = entry.indexOf('\n');
    const key = configKey(split === -1 ? entry : entry.slice(0, split));
    found.set(key, [...(found.get(key) ?? []), split === -1 ? 'true' : entry.slice(split + 1)]);
  }
  const expected = new Map(Object.entries(context.policy.gitConfig).map(([key, value]) => [configKey(key), value]));
  for (const [key, values] of found) {
    if (key === 'core.bare' && values.length === 1 && values[0] === 'false') continue;
    if (!expected.has(key) && SAFE_CONFIG.some((pattern) => pattern.test(key))) continue;
    if (values.length !== 1 || expected.get(key) !== values[0]) {
      throw new Refusal('GIT_CONFIG_NOT_ALLOWED', 'Repository-local Git config ' + quote(key) +
        ' differs from the policy expectation.');
    }
  }
  for (const key of expected.keys()) {
    if (!found.has(key)) {
      throw new Refusal('GIT_CONFIG_NOT_ALLOWED', 'Repository-local Git config ' + quote(key) +
        ' is missing; the policy expects it.');
    }
  }
}

/** Repository-relative POSIX path of a protected entry, without its directory marker. */
const bare = (path: string) => path.replace(/\/$/, '');

export function isProtected(context: Context, path: string): boolean {
  // Windows and macOS file systems ignore case by default; the base-ref comparison still catches any change.
  const lower = (value: string) => (['win32', 'darwin'].includes(process.platform) ? value.toLowerCase() : value);
  return context.policy.protectedPaths.some((entry) => {
    const root = lower(bare(entry));
    const candidate = lower(path);
    return candidate === root || candidate.startsWith(root + '/');
  });
}

/** Each listed path matches the base commit in the index and working tree, with no untracked or ignored files. */
export function checkUnchangedFromBase(context: Context, paths: string[], code: string): void {
  if (paths.length === 0) return;
  if (git(context, ['cat-file', '-e', context.baseCommit + '^{commit}']).status !== 0) {
    throw new Refusal('BASE_REF_MISSING', 'The base commit ' + quote(context.baseCommit) + ' is not in the repository.');
  }
  const specs = paths.map((path) => literal(bare(path)));
  for (const cached of [[], ['--cached']]) {
    const diff = git(context, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', ...cached,
      context.baseCommit, '--', ...specs]);
    if (diff.status !== 0) throw new Refusal('GIT_FAILED', 'Git could not compare with the base commit.');
    const changed = diff.stdout.split('\0').filter(Boolean);
    if (changed.length) {
      throw new Refusal(code, 'Path differs from the base ref ' + quote(context.policy.baseRef) + ': ' + quote(changed[0]) + '.');
    }
  }
  const others = git(context, ['ls-files', '--others', '-z', '--', ...specs]);
  const extra = others.stdout.split('\0').filter(Boolean);
  if (others.status !== 0 || extra.length) {
    throw new Refusal(code, 'Path is not in the base ref ' + quote(context.policy.baseRef) + ': ' +
      quote(extra[0] ?? paths[0]) + '.');
  }
}

/**
 * Hooks are code that runs outside the sandbox. Hooks inside the work tree must be protected (and so equal
 * the base ref); hooks in the Git directory must be listed in the policy with their digest; a hooks directory
 * elsewhere must not be agent-writable.
 */
export function checkHooks(context: Context): void {
  const hooks = gitPath(context, 'hooks');
  const gitDir = resolve(context.repository, git(context, ['rev-parse', '--git-common-dir']).stdout.trim());
  let real = hooks;
  try {
    real = realpathSync.native(hooks);
  } catch {
    return; // No hooks directory: no hooks run.
  }
  if (inside(real, context.repository) && !inside(real, gitDir)) {
    const relative = posixRelative(context.repository, real);
    if (!isProtected(context, relative)) {
      throw new Refusal('HOOK_NOT_ALLOWED', 'The hooks directory ' + quote(relative) + ' is in the work tree but ' +
        'not a protected path.');
    }
    checkUnchangedFromBase(context, [relative], 'PROTECTED_PATH_CHANGED');
    return;
  }
  if (!inside(real, gitDir)) {
    if (insideAnyRoot(hooks, real, [context.workspace, ...context.writeDirs])) {
      throw new Refusal('HOOK_NOT_ALLOWED', 'The hooks directory is agent-writable: ' + quote(real) + '.');
    }
    return; // The owner's own hooks directory.
  }
  for (const name of readdirSync(real)) {
    if (name.endsWith('.sample')) continue;
    const path = join(real, name);
    const status = lstatSync(path);
    const expected = context.policy.gitDirHooks[name];
    if (!status.isFile() || expected === undefined || sha256(readFileSync(path)) !== expected) {
      throw new Refusal('HOOK_NOT_ALLOWED', 'Git hook ' + quote(name) + ' is not in the policy with this content.');
    }
  }
}

/** What decides which code Git runs: protected paths (hooks among them), local config and the hooks directory. */
export function checkHookSafety(context: Context): void {
  checkUnchangedFromBase(context, context.policy.protectedPaths, 'PROTECTED_PATH_CHANGED');
  checkGitConfig(context);
  checkHooks(context);
}
