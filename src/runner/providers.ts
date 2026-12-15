// Resolve provider CLIs, verify subscription authentication and build safe invocations.
// Docs: references/runner.md.

import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { resolveExecutable } from '../common/executables.ts';
import { isFile } from '../common/files.ts';
import { resolvePath } from '../common/paths.ts';
import { RunnerError } from './state.ts';

export type Provider = 'claude' | 'codex';
export const SAFE_CLAUDE_MODES = ['acceptEdits', 'auto', 'dontAsk', 'manual', 'default', 'plan'];
export const DEFAULT_CLAUDE_MODE = 'acceptEdits';
export const SAFE_CODEX_MODES = ['sandbox', 'auto'] as const;
export type CodexMode = typeof SAFE_CODEX_MODES[number];
export const DEFAULT_CODEX_MODE: CodexMode = 'sandbox';
export const REFUSED_ENV_FLAGS = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
export const REFUSED_ENV_VALUES = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL'];

/** The argv prefix that starts a provider CLI. npm's .cmd shims run through their .ps1 companion, JavaScript
 * entry points through this Node.js. */
export function commandFor(name: Provider, explicit: string | null = null): string[] {
  let found = explicit || resolveExecutable(name, process.cwd());
  if (!found && name === 'claude' && process.platform === 'win32') {
    const candidate = join(homedir(), '.local', 'bin', 'claude.exe');
    found = isFile(candidate) ? candidate : null;
  }
  if (!found) throw new RunnerError(name + ' CLI not found; supply --' + name + '-cli.');
  let path = resolvePath(found);
  if (!isFile(path)) throw new RunnerError('CLI executable does not exist: ' + path);
  let extension = extname(path).toLowerCase();
  if (extension === '.cmd' || extension === '.bat') {
    path = path.slice(0, -extension.length) + '.ps1';
    extension = '.ps1';
  }
  if (extension === '.ps1') {
    const shell = resolveExecutable('pwsh', process.cwd()) ?? resolveExecutable('powershell', process.cwd());
    if (!shell || !isFile(path)) throw new RunnerError('Windows npm CLI requires its companion .ps1 and PowerShell.');
    return [shell, '-NoLogo', '-NoProfile', '-File', path];
  }
  if (['.js', '.mjs', '.cjs'].includes(extension)) return [process.execPath, path];
  return [path];
}

export function checkEnvironment(): void {
  for (const variable of REFUSED_ENV_FLAGS) {
    if (!['', '0', 'false'].includes((process.env[variable] ?? '').trim().toLowerCase())) {
      throw new RunnerError('Subscription-only runner refuses configured ' + variable + '.');
    }
  }
  for (const variable of REFUSED_ENV_VALUES) {
    if ((process.env[variable] ?? '').trim()) {
      throw new RunnerError('Subscription-only runner refuses configured ' + variable + '.');
    }
  }
}

function capture(command: string[], args: string[], cwd: string) {
  const result = spawnSync(command[0]!, [...command.slice(1), ...args], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30000, windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

export function checkClaudeMode(mode: string, command: string[], workspace: string): void {
  if (mode === 'bypassPermissions' || !SAFE_CLAUDE_MODES.includes(mode)) {
    throw new RunnerError('Unsupported Claude permission mode; bypass modes are refused.');
  }
  const result = capture(command, ['--help'], workspace);
  const found = /--permission-mode\b[^(]*\(choices:([^)]*)\)/.exec(result.stdout);
  const choices = new Set(found ? [...found[1]!.matchAll(/"([^"]+)"/g)].map((item) => item[1]) : []);
  if (result.status !== 0 || !choices.has(mode)) {
    throw new RunnerError('Installed Claude CLI does not list permission mode ' + mode + '.');
  }
}

export function checkCodexMode(mode: CodexMode, command: string[], workspace: string): void {
  if (mode !== 'auto') return;
  const result = capture(command, ['exec', '--help'], workspace);
  // Match a whole option token, never a similarly named flag or a prose substring.
  if (result.status !== 0 || !/^\s*--approve-for-me(?=\s|$)/m.test(result.stdout)) {
    throw new RunnerError('Installed Codex CLI does not list --approve-for-me; auto mode is unavailable.');
  }
}

export function checkSubscription(provider: Provider, command: string[], workspace: string): void {
  checkEnvironment();
  const result = capture(command, provider === 'claude' ? ['auth', 'status'] : ['login', 'status'], workspace);
  let accepted: boolean;
  if (provider === 'claude') {
    let info: unknown = null;
    try {
      info = JSON.parse(result.stdout);
    } catch {
      // Not a login report.
    }
    const record = info as Record<string, unknown> | null;
    accepted = record !== null && typeof record === 'object' && record['loggedIn'] === true &&
      record['authMethod'] === 'claude.ai';
  } else {
    accepted = (result.stdout + result.stderr).toLowerCase().includes('logged in using chatgpt');
  }
  if (result.status !== 0 || !accepted) {
    throw new RunnerError(provider + ' subscription login could not be verified; check CLI login/configuration.');
  }
}

export const NETWORKS = ['closed', 'allowed'] as const;
export type Network = typeof NETWORKS[number];
export const DEFAULT_NETWORK: Network = 'closed';
// Per-run sandbox overrides that ask Codex to close the sandbox network and the temp directories, whatever the
// user's configuration allows; the file is never changed. Codex accepted them on 2026-12-14 (a denied shell write
// was observed); a shell-side connection test under them is still to be recorded in a real run.
export const CODEX_CLOSED_NETWORK = [
  '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
  '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
];
// Claude has no network sandbox the runner can switch on: closed removes its web tools. Its shell commands run
// only under the user's own allow rules (unattended prompts are denied); see references/runner.md.
export const CLAUDE_CLOSED_NETWORK = ['--disallowedTools', 'WebFetch', 'WebSearch'];

/** What one run may do, for both providers. The profile (or the command line) is the single source. */
export interface Permissions {
  writeDirs: string[];
  network: Network;
  claudeMode: string;
  codexMode: CodexMode;
}

export function invocation(provider: Provider, command: string[], permissions: Permissions): string[] {
  // Always explicit, so a user-level bypass default is never inherited.
  const { writeDirs, network, claudeMode, codexMode } = permissions;
  const closed = network === 'closed';
  const result = provider === 'claude'
    ? [...command, '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', claudeMode,
      ...(closed ? CLAUDE_CLOSED_NETWORK : [])]
    : [...command, 'exec', '--json', ...(codexMode === 'auto' ? ['--approve-for-me'] : ['--sandbox', 'workspace-write']),
      '-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"',
      ...(closed ? CODEX_CLOSED_NETWORK : [])];
  // --approve-for-me itself selects workspace-write; Codex refuses combining it with --sandbox.
  for (const path of writeDirs) result.push('--add-dir', path);
  // No prompt argument: `codex exec` reads the prompt from stdin, which the runner always pipes. A bare '-' would
  // be refused by Windows PowerShell -File when Codex is an npm .ps1 shim.
  return result;
}
