// Agent config v0: one owner-written permission profile that both providers' launch arguments come from.
// Docs: references/runner.md (Permission profile).

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { sha256 } from '../common/digest.ts';
import { isRecord } from '../common/files.ts';
import { resolvePath } from '../common/paths.ts';
import { type CodexMode, NETWORKS, type Network, type Permissions, type Provider } from './providers.ts';
import { RunnerError } from './state.ts';

export const AGENT_CONFIG_SCHEMA = 'bt-agent-config/0';

/** One approval setting, mapped to each provider's own mode. */
export const APPROVALS = {
  edits: { claude: 'acceptEdits', codex: 'sandbox' },
  auto: { claude: 'auto', codex: 'auto' },
} as const satisfies Record<string, { claude: string; codex: CodexMode }>;
export type Approval = keyof typeof APPROVALS;

/** `start`: the listed order, skipping a provider whose usage is known to be over the threshold.
 * `headroom`: the provider with more weekly headroom first. */
export const ORDERS = ['start', 'headroom'] as const;
export type Order = typeof ORDERS[number];

export interface AgentConfig {
  name: string;
  path: string;
  digest: string;
  providers: Provider[];
  order: Order;
  quotaThreshold: number | null;
  approval: Approval;
  network: Network;
  writeDirs: string[];
}

const TOP_LEVEL = ['schema', 'name', 'providers', 'order', 'quota_threshold', 'permissions'];
const PERMISSIONS = ['approval', 'network', 'write_dirs'];

function refuse(path: string, problem: string): never {
  throw new RunnerError('Agent config ' + path + ': ' + problem);
}

function onlyKeys(path: string, record: Record<string, unknown>, allowed: string[], where: string): void {
  const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) refuse(path, 'unknown ' + where + ' ' + unknown.join(', ') + '.');
}

function choice<T extends string>(path: string, value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    refuse(path, field + ' must be one of ' + allowed.join(', ') + '.');
  }
  return value as T;
}

/** Load and check a profile. Write directories are relative to the profile's folder and must exist. */
export function loadAgentConfig(file: string): AgentConfig {
  const path = resolvePath(resolve(file));
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    refuse(path, 'cannot be read.');
  }
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString('utf8').replace(/^﻿/, ''));
  } catch (error) {
    refuse(path, 'is not valid JSON (' + (error as Error).message + ').');
  }
  if (!isRecord(data)) refuse(path, 'must be a JSON object.');
  onlyKeys(path, data, TOP_LEVEL, 'field');
  if (data['schema'] !== AGENT_CONFIG_SCHEMA) refuse(path, 'schema must be "' + AGENT_CONFIG_SCHEMA + '".');
  const name = data['name'];
  if (typeof name !== 'string' || !name.trim() || name.length > 100) refuse(path, 'name must be 1-100 characters.');
  const providers = data['providers'];
  if (!Array.isArray(providers) || providers.length < 1 || providers.length > 2 ||
    new Set(providers).size !== providers.length) {
    refuse(path, 'providers must list claude, codex or both, once each.');
  }
  const listed = providers.map((item) => choice(path, item, ['claude', 'codex'] as const, 'each provider'));
  const order = data['order'] === undefined ? 'start' : choice(path, data['order'], ORDERS, 'order');
  let quotaThreshold: number | null = null;
  if (data['quota_threshold'] !== undefined) {
    const value = data['quota_threshold'];
    if (typeof value !== 'number' || !(value > 0 && value <= 1)) refuse(path, 'quota_threshold must be in (0, 1].');
    quotaThreshold = value;
  }
  const permissions = data['permissions'];
  if (!isRecord(permissions)) refuse(path, 'permissions must be an object.');
  onlyKeys(path, permissions, PERMISSIONS, 'permissions field');
  const approval = choice(path, permissions['approval'], Object.keys(APPROVALS) as Approval[], 'permissions.approval');
  const network = choice(path, permissions['network'], NETWORKS, 'permissions.network');
  const dirs = permissions['write_dirs'] ?? [];
  if (!Array.isArray(dirs) || dirs.some((item) => typeof item !== 'string' || !item.trim())) {
    refuse(path, 'permissions.write_dirs must be a list of folder paths.');
  }
  const writeDirs = (dirs as string[]).map((item) => {
    let real: string;
    try {
      real = realpathSync.native(resolve(dirname(path), item));
    } catch {
      refuse(path, 'write_dirs entry does not exist: ' + item);
    }
    if (!statSync(real).isDirectory()) refuse(path, 'write_dirs entry is not a folder: ' + item);
    return real;
  });
  return { name: name.trim(), path, digest: sha256(bytes), providers: listed, order, quotaThreshold, approval, network,
    writeDirs };
}

/** The launch permissions a profile gives both providers. */
export function permissionsFor(config: AgentConfig): Permissions {
  const modes = APPROVALS[config.approval];
  return { writeDirs: config.writeDirs, network: config.network, claudeMode: modes.claude, codexMode: modes.codex };
}
