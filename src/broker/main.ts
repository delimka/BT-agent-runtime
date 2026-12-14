// Start the broker from the argv the runner fixed: validate the policy, log directory and repository, then serve
// MCP over stdio. Exit 2 when the start-up arguments are unusable. Docs: docs/plans/mcp-capability-broker.md.

import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveExecutable } from '../common/executables.ts';
import { insideAnyRoot } from '../common/paths.ts';
import { untrustedRoots } from '../verification/gate.ts';
import { type Context } from './git.ts';
import { loadPolicy, PolicyError } from './policy.ts';
import { cleanEnvironment } from './process.ts';
import { serve } from './protocol.ts';
import { Broker } from './server.ts';

export interface BrokerOptions {
  policy: string;
  policyDigest: string;
  repository: string;
  workspace: string;
  writeDirs: string[];
  branch: string;
  baseCommit: string;
  logDir: string;
  manifest: string | null;
  manifestDigest: string | null;
}

const FLAGS: Record<string, keyof BrokerOptions> = {
  '--policy': 'policy', '--policy-digest': 'policyDigest', '--repository': 'repository', '--workspace': 'workspace',
  '--write-dir': 'writeDirs', '--branch': 'branch', '--base-commit': 'baseCommit', '--log-dir': 'logDir',
  '--manifest': 'manifest', '--manifest-digest': 'manifestDigest',
};

export class StartupError extends Error {}

export const TEMP_DIRECTORY = 'tmp';
const TEMP_VARIABLES = ['TEMP', 'TMP', 'TMPDIR'];

/** Remove the broker's temp directory; the runner also does this when the attempt ends, in case the broker was stopped. */
export function removeTemp(logDir: string): void {
  try {
    rmSync(join(logDir, TEMP_DIRECTORY), { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A file still open by a stopped child; the next run's broker starts with whatever is left.
  }
}

/** `env` with every temp variable pointing at `temp`, whatever the parent passed. */
export function withTemp(env: NodeJS.ProcessEnv, temp: string): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!TEMP_VARIABLES.includes(name.toUpperCase())) result[name] = value;
  for (const name of TEMP_VARIABLES) result[name] = temp;
  return result;
}

export function parseArguments(argv: string[]): BrokerOptions {
  const options: Partial<BrokerOptions> & { writeDirs: string[] } = { writeDirs: [], manifest: null, manifestDigest: null };
  for (let index = 0; index < argv.length; index += 2) {
    const field = FLAGS[argv[index]!];
    const value = argv[index + 1];
    if (field === undefined || value === undefined) throw new StartupError('Unknown or incomplete argument: ' + argv[index]);
    if (field === 'writeDirs') options.writeDirs.push(value);
    else (options as Record<string, unknown>)[field] = value;
  }
  for (const field of ['policy', 'policyDigest', 'repository', 'workspace', 'branch', 'baseCommit', 'logDir'] as const) {
    if (!options[field]) throw new StartupError('Missing argument for ' + field + '.');
  }
  if ((options.manifest === null) !== (options.manifestDigest === null)) {
    throw new StartupError('--manifest and --manifest-digest go together.');
  }
  if (!/^[0-9a-f]{40,64}$/.test(options.baseCommit!)) throw new StartupError('--base-commit must be a full commit id.');
  return options as BrokerOptions;
}

/** Everything checked before the first request; a failure stops the broker, so the CLI shows no tools. */
export function buildContext(options: BrokerOptions, source: NodeJS.ProcessEnv = process.env): Context {
  const real = (path: string) => realpathSync.native(resolve(path));
  const workspace = real(options.workspace);
  const writeDirs = options.writeDirs.map(real);
  const roots = untrustedRoots(workspace, writeDirs);
  let policy;
  try {
    policy = loadPolicy(options.policy, roots);
  } catch (error) {
    if (error instanceof PolicyError) throw new StartupError(error.message);
    throw error;
  }
  if (policy.digest !== options.policyDigest) throw new StartupError('Broker policy changed since the runner started.');
  const logDir = resolve(options.logDir);
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
  if (insideAnyRoot(logDir, real(logDir), roots)) {
    throw new StartupError('Broker log directory must be outside the workspace, repository and every --write-dir.');
  }
  const gitProgram = resolveExecutable('git', logDir);
  if (gitProgram === null) throw new StartupError('git was not found on PATH.');
  // The inherited temp directory may be the agent's (Codex may not pass the registration's env): children of the
  // broker use one inside the owner's log directory instead.
  const temp = join(real(logDir), TEMP_DIRECTORY);
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  return {
    policy, repository: real(options.repository), workspace, writeDirs, branch: options.branch,
    baseCommit: options.baseCommit, logDir: real(logDir), manifest: options.manifest, manifestDigest: options.manifestDigest,
    env: withTemp(cleanEnvironment(policy.environment, source), temp), gitProgram,
  };
}

export async function main(argv: string[]): Promise<number> {
  let context: Context;
  try {
    context = buildContext(parseArguments(argv));
  } catch (error) {
    if (!(error instanceof StartupError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    process.stderr.write('broker: ' + (error as Error).message + '\n');
    return 2;
  }
  // Trusted checks inherit this process's environment.
  Object.assign(process.env, withTemp({}, context.env['TEMP']!));
  const broker = new Broker(context, context.repository);
  broker.log({ event: 'started', pid: process.pid, policy_digest: context.policy.digest, branch: context.branch,
    base_commit: context.baseCommit, tools: Object.keys(context.policy.tools) });
  await serve(process.stdin, process.stdout, (request) => broker.handle(request),
    (error) => broker.log({ event: 'invalid_message', code: error.code, reason: error.message }));
  removeTemp(context.logDir);
  broker.log({ event: 'stopped' });
  return 0;
}
