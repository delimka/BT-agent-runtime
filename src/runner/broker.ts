// Prepare the capability broker for Codex attempts: validate the policy, repository, task branch and log
// directory before any model starts, build the `-c` overrides, and copy the broker log into the run directory.
// Docs: references/runner.md, section "Capability broker".

import { cpSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { insideAnyRoot, resolvePath, samePath } from '../common/paths.ts';
import { loadPolicy, type Policy, repositoryAllowed, toolTimeout } from '../broker/policy.ts';
import { removeTemp } from '../broker/main.ts';
import { codexOverrides } from '../broker/registration.ts';
import * as gate from '../verification/gate.ts';
import type { Manifest } from '../verification/manifest.ts';
import type { CodexMode } from './providers.ts';
import { RunnerError, git } from './state.ts';

export const LOG_DIRECTORY = 'broker';

export interface BrokerSetup {
  policyPath: string;
  policy: Policy;
  repository: string;
  branch: string;
  baseCommit: string;
  logRoot: string;
}

export interface BrokerRequest {
  policy: string | null;
  logDir: string | null;
  codexMode: CodexMode;
  workspace: string;
  writeDirs: string[];
  verifyRoot: string | null; // Explicit --verify-root, already resolved.
  create: boolean; // False for --dry-run, which changes no state.
}

/** Null when no broker policy was given. Throws RunnerError for anything that must stop the run first. */
export function prepareBroker(request: BrokerRequest): BrokerSetup | null {
  if (request.policy === null) {
    if (request.logDir !== null) throw new RunnerError('--broker-log-dir requires --broker-policy.');
    return null;
  }
  if (request.logDir === null) throw new RunnerError('--broker-policy requires --broker-log-dir.');
  if (request.codexMode !== 'auto') {
    // Experiment 2026-12-14: codex exec cancels every MCP tool call unless --approve-for-me routes it to review.
    throw new RunnerError('The capability broker needs --codex-mode auto: codex exec cancels MCP tool calls ' +
      'without --approve-for-me.');
  }
  const roots = gate.untrustedRoots(request.workspace, request.writeDirs);
  const policy = loadPolicy(request.policy, roots);
  if (request.writeDirs.length > 0 && request.verifyRoot === null) {
    throw new RunnerError('With --write-dir, name the repository the broker works in with --verify-root.');
  }
  const top = git(['rev-parse', '--show-toplevel'], request.verifyRoot ?? request.workspace);
  if (top.status !== 0) throw new RunnerError('The broker repository is not a Git repository.');
  const repository = realpathSync.native(resolve(top.stdout.trim()));
  if (!repositoryAllowed(policy, repository)) throw new RunnerError('The broker repository is not on the policy allow list: ' + repository);
  const head = git(['symbolic-ref', '-q', 'HEAD'], repository);
  const ref = head.stdout.trim();
  const branch = head.status === 0 && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  if (branch === null || !policy.branchPattern.test(branch) || branch === policy.baseRef) {
    throw new RunnerError('The broker repository must be on a task branch matching the policy branch_pattern; ' +
      'found ' + (branch === null ? 'a detached HEAD' : JSON.stringify(branch)) + '.');
  }
  const base = git(['rev-parse', '--verify', '-q', 'refs/heads/' + policy.baseRef + '^{commit}'], repository);
  if (base.status !== 0) throw new RunnerError('The policy base_ref ' + JSON.stringify(policy.baseRef) + ' does not exist.');
  const logRoot = resolvePath(request.logDir);
  if (insideAnyRoot(resolve(request.logDir), logRoot, roots)) {
    throw new RunnerError('--broker-log-dir must be outside the workspace, repository and every --write-dir, ' +
      'where agents cannot edit it.');
  }
  if (request.create) mkdirSync(logRoot, { recursive: true, mode: 0o700 });
  return { policyPath: policy.path, policy, repository, branch, baseCommit: base.stdout.trim(), logRoot };
}

export function brokerLogDir(setup: BrokerSetup, runId: string): string {
  return join(setup.logRoot, runId);
}

/** The Codex `-c` overrides that register the broker for one attempt. */
export function brokerOverrides(setup: BrokerSetup, runId: string, workspace: string, writeDirs: string[],
  manifest: Manifest | null): string[] {
  try {
    return codexOverrides({
      policy: setup.policyPath, policyDigest: setup.policy.digest, repository: setup.repository, workspace, writeDirs,
      branch: setup.branch, baseCommit: setup.baseCommit, logDir: brokerLogDir(setup, runId),
      manifest: manifest ? { path: manifest.path, digest: manifest.digest } : null,
      toolTimeoutSeconds: toolTimeout(setup.policy),
    });
  } catch (error) {
    throw new RunnerError((error as Error).message);
  }
}

/**
 * Copy the primary broker log into the run directory as evidence; the primary copy stays with the owner. The run
 * directory is agent-writable, so the copy goes only into a fresh folder of a run directory that is no link.
 */
export function copyBrokerLog(setup: BrokerSetup, runId: string, runDir: string): void {
  const target = join(runDir, LOG_DIRECTORY);
  const refuse = (reason: string) => console.error('codex: broker log not copied: ' + reason + '; it stays in ' +
    brokerLogDir(setup, runId) + '.');
  // The broker's temp directory is scratch space, not evidence; it ends with the attempt.
  removeTemp(brokerLogDir(setup, runId));
  try {
    if (!lstatSync(runDir).isDirectory() || !samePath(realpathSync.native(runDir), resolve(runDir))) {
      return refuse('the run directory is a link');
    }
    if (existsLink(target)) return refuse(JSON.stringify(target) + ' already exists');
    cpSync(brokerLogDir(setup, runId), target, { recursive: true, force: false, errorOnExist: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; // The broker never started.
    console.error('codex: broker log could not be copied: ' + (error as Error).message);
  }
}

/** Whether anything, a dangling link included, exists at `path`. */
function existsLink(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
