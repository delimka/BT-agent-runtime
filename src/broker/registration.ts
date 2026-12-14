// How the runner starts the broker: the fixed server argv and the Codex `-c mcp_servers.broker.*` overrides.
// No user configuration is written. Docs: docs/plans/mcp-capability-broker.md, section 4.

import { fileURLToPath } from 'node:url';

export const SERVER_KEY = 'broker';
export const ENTRY = fileURLToPath(new URL('../broker.ts', import.meta.url));
export const STARTUP_TIMEOUT_SECONDS = 20;

export interface Launch {
  policy: string;
  policyDigest: string;
  repository: string;
  workspace: string;
  writeDirs: string[];
  branch: string;
  baseCommit: string;
  logDir: string;
  manifest: { path: string; digest: string } | null;
  toolTimeoutSeconds: number;
  env?: Record<string, string>; // Extra environment for the server process, e.g. the runner's temp directory.
}

/** The broker's argv; every value comes from the runner, none from the agent. */
export function serverArgv(launch: Launch): string[] {
  return [
    process.execPath, ENTRY, '--policy', launch.policy, '--policy-digest', launch.policyDigest,
    '--repository', launch.repository, '--workspace', launch.workspace,
    ...launch.writeDirs.flatMap((path) => ['--write-dir', path]), '--branch', launch.branch,
    '--base-commit', launch.baseCommit, '--log-dir', launch.logDir,
    ...(launch.manifest ? ['--manifest', launch.manifest.path, '--manifest-digest', launch.manifest.digest] : []),
  ];
}

/**
 * A TOML literal string. Single quotes survive the Windows PowerShell shim and the C runtime's argument
 * parsing, which strip double quotes; values with a single quote or a line break are refused.
 */
export function tomlLiteral(value: string): string {
  if (/['\r\n\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('Broker argument cannot be passed to Codex (quote or control character): ' + JSON.stringify(value));
  }
  return "'" + (process.platform === 'win32' ? value.replaceAll('\\', '/') : value) + "'";
}

/** `-c` overrides that register the broker for one `codex exec` run. */
export function codexOverrides(launch: Launch): string[] {
  const [command, ...args] = serverArgv(launch);
  const prefix = 'mcp_servers.' + SERVER_KEY + '.';
  return [
    '-c', prefix + 'command=' + tomlLiteral(command!),
    '-c', prefix + 'args=[' + args.map(tomlLiteral).join(', ') + ']',
    '-c', prefix + 'startup_timeout_sec=' + STARTUP_TIMEOUT_SECONDS,
    '-c', prefix + 'tool_timeout_sec=' + Math.ceil(launch.toolTimeoutSeconds),
    ...Object.entries(launch.env ?? {}).flatMap(([name, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('Invalid environment name: ' + JSON.stringify(name));
      return ['-c', prefix + 'env.' + name + '=' + tomlLiteral(value)];
    }),
  ];
}
