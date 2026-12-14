// Read and validate the owner's broker policy; refuse a policy that agents could edit. Runs nothing.
// Docs: docs/plans/mcp-capability-broker.md, references/runner.md section "Capability broker".

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { sha256 } from '../common/digest.ts';
import { isObject, JsonError, type JsonValue, parseStrictJson } from '../common/json.ts';
import { insideAnyRoot, samePath } from '../common/paths.ts';

export const SCHEMA = 'agent-handoff/broker-policy';
export const VERSION = 1;
export const MAX_BYTES = 64 * 1024;
export const TOOL_NAMES = ['commit_task_branch', 'add_dependency', 'run_trusted_checks'] as const;
export type ToolName = typeof TOOL_NAMES[number];
export const PACKAGE_MANAGERS = ['pnpm', 'npm', 'yarn'] as const;
export type PackageManager = typeof PACKAGE_MANAGERS[number];

const DEFAULT_TIMEOUTS: Record<ToolName, number> = {
  commit_task_branch: 120, add_dependency: 300, run_trusted_checks: 1800,
};
const MAX_TIMEOUT_SECONDS = 24 * 3600;
const TOP_FIELDS = new Set(['schema', 'version', 'repositories', 'branch_pattern', 'base_ref', 'protected_paths',
  'git_config', 'git_dir_hooks', 'environment', 'author', 'tools']);
const TOOL_FIELDS: Record<ToolName, Set<string>> = {
  commit_task_branch: new Set(['timeout_seconds']),
  add_dependency: new Set(['timeout_seconds', 'registry', 'lockfile_registries', 'commands']),
  run_trusted_checks: new Set(['timeout_seconds']),
};
const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HOOK_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const CONFIG_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.\-_]{0,199}$/;

/** The policy is missing, untrusted or malformed; the broker must not start or must refuse the call. */
export class PolicyError extends Error {}

export interface ToolPolicy {
  timeoutSeconds: number;
}

export interface DependencyPolicy extends ToolPolicy {
  registry: string; // The registry every install uses, from the command line.
  lockfileRegistries: string[]; // Further registry URLs a lockfile entry may already resolve to.
  commands: Partial<Record<PackageManager, string[]>>; // argv prefix per manager; default: the name on PATH.
}

export interface Policy {
  path: string;
  digest: string;
  repositories: string[]; // Absolute, as written; compared by real path.
  branchPattern: RegExp;
  baseRef: string;
  protectedPaths: string[]; // Repository-relative, POSIX separators; a trailing '/' names a directory.
  gitConfig: Record<string, string>; // Expected repository-local values for keys outside the safe set.
  gitDirHooks: Record<string, string>; // Allowed hook name -> sha256 digest of its bytes.
  environment: string[];
  author: { name: string; email: string } | null;
  tools: {
    commit_task_branch?: ToolPolicy;
    add_dependency?: DependencyPolicy;
    run_trusted_checks?: ToolPolicy;
  };
}

function unknownFields(raw: object, allowed: Set<string>): string[] {
  return Object.keys(raw).filter((key) => !allowed.has(key)).sort();
}

function text(value: JsonValue | undefined, what: string, max = 4096): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.length > max) {
    throw new PolicyError(what + ' must be a non-empty string.');
  }
  return value;
}

function list(value: JsonValue | undefined, what: string, max: number): JsonValue[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new PolicyError(what + ' must be a list of at most ' + max + ' items.');
  return value;
}

function relativePath(value: JsonValue, what: string): string {
  const path = text(value, what);
  if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path) || path.includes(':')) {
    throw new PolicyError(what + ' must be a relative path with forward slashes: ' + JSON.stringify(path) + '.');
  }
  const parts = path.replace(/\/$/, '').split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new PolicyError(what + ' must name a path inside the repository: ' + JSON.stringify(path) + '.');
  }
  return path;
}

function timeout(raw: { [key: string]: JsonValue }, tool: ToolName): number {
  const value = raw['timeout_seconds'] ?? BigInt(DEFAULT_TIMEOUTS[tool]);
  const seconds = typeof value === 'bigint' ? Number(value) : value;
  if (typeof seconds !== 'number' || !(seconds > 0 && seconds <= MAX_TIMEOUT_SECONDS)) {
    throw new PolicyError(tool + ' timeout_seconds must be greater than 0 and at most ' + MAX_TIMEOUT_SECONDS + '.');
  }
  return seconds;
}

function stringMap(value: JsonValue | undefined, what: string, key: RegExp): Record<string, string> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new PolicyError(what + ' must be an object.');
  const result: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) {
    if (!key.test(name)) throw new PolicyError(what + ' has an invalid key: ' + JSON.stringify(name) + '.');
    if (typeof item !== 'string' || item.includes('\0') || item.includes('\n')) {
      throw new PolicyError(what + ' values must be single-line strings.');
    }
    result[name] = item;
  }
  return result;
}

function parseTools(value: JsonValue | undefined): Policy['tools'] {
  if (!isObject(value)) throw new PolicyError('Policy tools must be an object naming the enabled tools.');
  const unknown = unknownFields(value, new Set(TOOL_NAMES));
  if (unknown.length) throw new PolicyError('Policy tools has unknown tools: ' + unknown.join(', ') + '.');
  const tools: Policy['tools'] = {};
  for (const name of TOOL_NAMES) {
    const raw = value[name];
    if (raw === undefined) continue;
    if (!isObject(raw)) throw new PolicyError('Policy tool ' + name + ' must be an object.');
    const extra = unknownFields(raw, TOOL_FIELDS[name]);
    if (extra.length) throw new PolicyError('Policy tool ' + name + ' has unknown fields: ' + extra.join(', ') + '.');
    if (name !== 'add_dependency') {
      tools[name] = { timeoutSeconds: timeout(raw, name) };
      continue;
    }
    const registryUrl = (value: JsonValue | undefined, what: string): string => {
      const registry = text(value, what, 2048);
      let url: URL;
      try {
        url = new URL(registry);
      } catch {
        throw new PolicyError(what + ' must be an absolute https URL.');
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new PolicyError(what + ' must be an https URL without credentials, query or fragment.');
      }
      return url.href;
    };
    const registry = registryUrl(raw['registry'], 'add_dependency registry');
    const rawExtra = raw['lockfile_registries'] ?? [];
    if (!Array.isArray(rawExtra) || rawExtra.length > 16) {
      throw new PolicyError('add_dependency lockfile_registries must be a list of at most 16 URLs.');
    }
    const lockfileRegistries = rawExtra.map((value) => registryUrl(value, 'add_dependency lockfile_registries entry'));
    const commands: Partial<Record<PackageManager, string[]>> = {};
    const rawCommands = raw['commands'] ?? {};
    if (!isObject(rawCommands)) throw new PolicyError('add_dependency commands must be an object.');
    for (const [manager, argv] of Object.entries(rawCommands)) {
      if (!(PACKAGE_MANAGERS as readonly string[]).includes(manager)) {
        throw new PolicyError('add_dependency commands has an unknown package manager: ' + JSON.stringify(manager) + '.');
      }
      if (!Array.isArray(argv) || argv.length < 1 || argv.length > 16 ||
        argv.some((item) => typeof item !== 'string' || !item || item.includes('\0'))) {
        throw new PolicyError('add_dependency commands.' + manager + ' must be a list of 1-16 strings.');
      }
      if (!isAbsolute(argv[0] as string)) {
        throw new PolicyError('add_dependency commands.' + manager + ' must start with an absolute program path.');
      }
      commands[manager as PackageManager] = argv as string[];
    }
    tools.add_dependency = { timeoutSeconds: timeout(raw, name), registry, lockfileRegistries, commands };
  }
  return tools;
}

/** Validate policy bytes. Throws PolicyError for anything unexpected. */
export function parsePolicy(data: Uint8Array, path = '<memory>'): Policy {
  if (data.length > MAX_BYTES) throw new PolicyError('Policy is larger than ' + MAX_BYTES + ' bytes.');
  let raw: JsonValue;
  try {
    raw = parseStrictJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data));
  } catch (error) {
    if (error instanceof JsonError) throw new PolicyError('Policy is not valid JSON: ' + error.message + '.');
    if (error instanceof TypeError) throw new PolicyError('Policy must be UTF-8 JSON.');
    throw error;
  }
  if (!isObject(raw)) throw new PolicyError('Policy must be a JSON object.');
  const unknown = unknownFields(raw, TOP_FIELDS);
  if (unknown.length) throw new PolicyError('Policy has unknown fields: ' + unknown.join(', ') + '.');
  if (raw['schema'] !== SCHEMA) throw new PolicyError('Policy schema must be ' + JSON.stringify(SCHEMA) + '.');
  if (raw['version'] !== BigInt(VERSION)) {
    throw new PolicyError('Unsupported policy version; this runtime reads version ' + VERSION + '.');
  }
  const repositories = list(raw['repositories'], 'Policy repositories', 64).map((item) => {
    const path = text(item, 'Policy repository');
    if (!isAbsolute(path)) throw new PolicyError('Policy repositories must be absolute paths.');
    return path;
  });
  if (repositories.length === 0) throw new PolicyError('Policy repositories must list at least one repository.');
  const pattern = text(raw['branch_pattern'], 'Policy branch_pattern', 512);
  let branchPattern: RegExp;
  try {
    branchPattern = new RegExp('^(?:' + pattern + ')$');
  } catch {
    throw new PolicyError('Policy branch_pattern is not a valid regular expression.');
  }
  const baseRef = text(raw['base_ref'] ?? 'main', 'Policy base_ref', 200);
  if (!REF_PATTERN.test(baseRef) || baseRef.includes('..') || baseRef.endsWith('.lock')) {
    throw new PolicyError('Policy base_ref must be a plain branch name.');
  }
  if (branchPattern.test(baseRef)) throw new PolicyError('Policy branch_pattern must not match the base_ref.');
  const protectedPaths = list(raw['protected_paths'], 'Policy protected_paths', 256)
    .map((item) => relativePath(item, 'Protected path'));
  const gitConfig = stringMap(raw['git_config'], 'Policy git_config', CONFIG_KEY_PATTERN);
  const gitDirHooks = stringMap(raw['git_dir_hooks'], 'Policy git_dir_hooks', HOOK_PATTERN);
  for (const digest of Object.values(gitDirHooks)) {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new PolicyError('Policy git_dir_hooks values must be sha256 digests.');
  }
  const environment = list(raw['environment'], 'Policy environment', 128).map((item) => {
    const name = text(item, 'Policy environment name', 128);
    if (!ENV_PATTERN.test(name) || /^GIT_/i.test(name)) {
      throw new PolicyError('Policy environment names must be variable names and may not start with GIT_.');
    }
    return name;
  });
  let author: Policy['author'] = null;
  if (raw['author'] !== undefined) {
    const value = raw['author'];
    if (!isObject(value) || unknownFields(value, new Set(['name', 'email'])).length) {
      throw new PolicyError('Policy author must be an object with name and email.');
    }
    author = { name: text(value['name'], 'Policy author name', 200), email: text(value['email'], 'Policy author email', 200) };
    if (/[<>\n]/.test(author.name + author.email)) throw new PolicyError('Policy author may not contain <, > or newlines.');
  }
  return {
    path, digest: sha256(data), repositories, branchPattern, baseRef, protectedPaths, gitConfig, gitDirHooks,
    environment, author, tools: parseTools(raw['tools']),
  };
}

/** Load a policy that agents cannot edit: it must live outside every agent-writable root. */
/** The repository's real top level is on the policy allow list (each entry compared by real path). */
export function repositoryAllowed(policy: Policy, top: string): boolean {
  return policy.repositories.some((path) => {
    try {
      return samePath(realpathSync.native(resolve(path)), top);
    } catch {
      return false;
    }
  });
}

export function loadPolicy(value: string, untrustedRoots: string[]): Policy {
  const given = resolve(value);
  let resolved: string;
  try {
    resolved = realpathSync.native(given);
  } catch {
    throw new PolicyError('Broker policy not found: ' + given);
  }
  if (insideAnyRoot(given, resolved, untrustedRoots)) {
    throw new PolicyError('Broker policy must be outside the workspace, repository and every --write-dir, ' +
      'where agents cannot edit it: ' + given);
  }
  if (!statSync(resolved).isFile()) throw new PolicyError('Broker policy must be a regular file: ' + given);
  return parsePolicy(readFileSync(resolved), resolved);
}

/** Seconds a CLI should wait for one broker tool call: the longest enabled tool plus a margin. */
export function toolTimeout(policy: Policy): number {
  const seconds = Object.values(policy.tools).map((tool) => tool.timeoutSeconds);
  return Math.ceil(Math.max(60, ...seconds) + 30);
}
