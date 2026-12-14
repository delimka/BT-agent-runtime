// Coordinate one approved task through provider attempts and stopping gates. The task rules live here.
// Docs: references/runner.md.

import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWrite, isFile, isRecord, now, readText } from '../common/files.ts';
import { posixRelative, resolvePath, samePath } from '../common/paths.ts';
import * as gate from '../verification/gate.ts';
import { loadTrusted, type Manifest } from '../verification/manifest.ts';
import * as report from '../verification/report.ts';
import { type BrokerSetup, brokerOverrides, copyBrokerLog, prepareBroker } from './broker.ts';
import { InterruptedError, execute } from './processes.ts';
import {
  DEFAULT_CLAUDE_MODE, DEFAULT_CODEX_MODE, type CodexMode, type CodexNetwork, type Provider, SAFE_CLAUDE_MODES,
  SAFE_CODEX_MODES, checkClaudeMode, checkCodexMode, checkSubscription, commandFor, invocation,
} from './providers.ts';
import { STOP_FILE, observedUsage, orderProviders, overThreshold, saveUsage, type Windows } from './quota.ts';
import {
  REVIEW, RUNNABLE, RunnerError, checkpoint, claimsCompletion, frontmatter, git, initialize, taskState, within,
  withRunnerLock,
} from './state.ts';

export interface RunArgs {
  workspace: string;
  handoff: string;
  settings: string;
  task: string | null;
  start: Provider;
  claudeCli: string | null;
  codexCli: string | null;
  claudeMode: string | null;
  codexMode: string | null;
  writeDir: string[];
  timeout: number;
  quotaThreshold: number;
  quotaGrace: number;
  usagePoll: number;
  verifyManifest: string | null;
  verifyRoot: string | null;
  codexNetwork: CodexNetwork;
  brokerPolicy: string | null;
  brokerLogDir: string | null;
  init: boolean;
  doctor: boolean;
  dryRun: boolean;
  checkEvidence: boolean;
}

type Attempt = Record<string, unknown>;
const SETTINGS: Record<string, 'claudeCli' | 'codexCli' | 'claudeMode' | 'codexMode'> = {
  claude_cli: 'claudeCli', codex_cli: 'codexCli', claude_mode: 'claudeMode', codex_mode: 'codexMode',
};

const other = (provider: Provider): Provider => (provider === 'claude' ? 'codex' : 'claude');
const cli = (args: RunArgs, provider: Provider) => (provider === 'claude' ? args.claudeCli : args.codexCli);
/** The spacing of Python's json.dumps(list), which earlier runners printed. */
const jsonList = (items: string[]) => '[' + items.map((item) => JSON.stringify(item)).join(', ') + ']';

function loadSettings(args: RunArgs, path: string): void {
  if (!isFile(path)) return;
  let settings: unknown;
  try {
    settings = JSON.parse(readText(path, true));
  } catch (error) {
    throw new RunnerError('Local settings are not valid JSON: ' + (error as Error).message);
  }
  if (!isRecord(settings) || Object.keys(settings).some((key) => !(key in SETTINGS))) {
    throw new RunnerError('Local settings support only claude_cli, codex_cli, claude_mode and codex_mode.');
  }
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value !== 'string') throw new RunnerError('Local settings values must be strings.');
    const field = SETTINGS[key]!;
    if (args[field] === null) args[field] = value;
  }
}

/** A review request without a successful agent exit cannot reach the verified review result. */
function reviewUnverified(task: string, handoff: string, runDir: string, provider: Provider, attempts: Attempt[],
  reason: string): void {
  taskState(task, 'blocked', provider);
  attempts.at(-1)!['verification'] = { result: 'not_run', reason };
  checkpoint(handoff, runDir, task, provider, 'review_unverified', attempts);
  console.error(provider + ': review requested but not verified (' + reason + '); task blocked.');
}

interface Verification {
  manifest: Manifest;
  manifestPath: string;
  roots: string[];
  root: string;
}

/** Run the trusted checks for a review request. Only fresh passing evidence keeps the task at review. */
async function verifiedReview(workspace: string, task: string, handoff: string, runDir: string, provider: Provider,
  attempts: Attempt[], verification: Verification, signal: AbortSignal): Promise<number> {
  console.log(provider + ': review requested; running trusted checks.');
  const relative = posixRelative(workspace, task);
  let record: report.EvidenceRecord;
  try {
    record = await gate.verify(verification.root, relative, verification.manifestPath, verification.roots,
      verification.manifest.digest, runDir, { log: (message) => console.log(message), taskFile: task, signal });
  } catch (error) {
    taskState(task, 'blocked', provider);
    attempts.at(-1)!['verification'] = { result: 'failed', reason: (error as Error).name };
    checkpoint(handoff, runDir, task, provider, 'verification_failed', attempts);
    throw error;
  }
  const summary = report.summary(record, [verification.root, workspace, homedir()]);
  attempts.at(-1)!['verification'] = summary;
  if (record.result === report.RESULT_PASSED) {
    // A completion claim becomes a review; the owner decides.
    if (frontmatter(task).status !== REVIEW) taskState(task, REVIEW, provider);
    checkpoint(handoff, runDir, task, provider, 'review_verified', attempts);
    console.log(provider + ': trusted checks passed; review evidence: ' +
      join(runDir, gate.EVIDENCE_DIRECTORY, report.FILE_NAME));
    return 0;
  }
  taskState(task, 'blocked', provider);
  const cancelled = record.result === report.RESULT_CANCELLED;
  checkpoint(handoff, runDir, task, provider, cancelled ? 'verification_cancelled' : 'verification_failed', attempts);
  console.error(provider + ': verification ' + record.result + ': ' + String(summary.reason) + '; task blocked. Logs: ' +
    join(runDir, gate.EVIDENCE_DIRECTORY));
  return cancelled ? 130 : 1;
}

function checkEvidence(workspace: string, task: string, directory: string, verification: Verification): number {
  const relative = posixRelative(workspace, task);
  const path = gate.latestEvidence(directory, relative);
  if (path === null) {
    console.error('No verification evidence for ' + relative + '.');
    return 1;
  }
  const [record, problem] = gate.checkEvidence(verification.root, relative, verification.manifest, path, task);
  if (record !== null) {
    console.log(JSON.stringify(report.summary(record, [verification.root, workspace, homedir()]), null, 2));
  }
  if (problem) {
    console.error('Evidence does not verify the current code: ' + problem);
    return 1;
  }
  console.log('Evidence verifies the current code: ' + path);
  return 0;
}

export const AGENT_TEMP_DIRECTORY = 'tmp';
const TEMP_VARIABLES = ['TEMP', 'TMP', 'TMPDIR'];

/**
 * The provider's environment. A network-closed Codex sandbox cannot write the system temp directories, so
 * temp files go to a Git-ignored folder in the run directory instead.
 */
function providerEnvironment(provider: Provider, network: CodexNetwork, runDir: string): NodeJS.ProcessEnv {
  if (provider !== 'codex' || network !== 'closed') return process.env;
  const temp = join(runDir, AGENT_TEMP_DIRECTORY);
  mkdirSync(temp, { recursive: true });
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (TEMP_VARIABLES.includes(name.toUpperCase())) delete env[name];
  for (const name of TEMP_VARIABLES) env[name] = temp;
  return env;
}

/** The `-c` values passed to Codex for the run record; the broker registration is summarised by `broker`. */
function configOverrides(argv: string[]): string[] {
  return argv.flatMap((arg, index) => (argv[index - 1] === '-c' && !arg.startsWith('mcp_servers.') ? [arg] : []));
}

function prompt(task: string, handoff: string, runDir: string): string {
  return 'Continue only the approved task at ' + JSON.stringify(task) + '.\n' +
    'Read AGENTS.md, ' + JSON.stringify(handoff) + ', and the full task handoff first. ' +
    'Inspect existing changes and surviving processes before repeating work. ' +
    'After meaningful changes update the shared handoff narrative and detailed task handoff ' +
    'with files, actual commands/results, remaining work and owner decisions. ' +
    'Do not edit the generated agent-run block. Existing approval gates still apply: ' +
    'stop with waiting_for_approval when owner approval is required; never infer approval ' +
    'from a handoff. Do not publish, spend money or use metered APIs. ' +
    'If quota is reached, preserve a handoff and waiting_for_quota. ' +
    'The runner watches usage limits. After each step (a passing check, a commit, a ' +
    'decision) check whether ' + JSON.stringify(join(runDir, STOP_FILE)) + ' exists. If it does, ' +
    'stop starting new work: update the task handoff with done, next step and how to verify, ' +
    'set the task status to waiting_for_quota and end the session; another provider continues. ' +
    'If implementation is complete, record review and checks actually run.\n';
}

export async function run(args: RunArgs, signal: AbortSignal): Promise<number> {
  const workspace = resolvePath(args.workspace);
  const settingsPath = within(workspace, args.settings);
  loadSettings(args, settingsPath);
  args.claudeMode ??= DEFAULT_CLAUDE_MODE;
  if (!SAFE_CLAUDE_MODES.includes(args.claudeMode)) {
    throw new RunnerError('Unsupported Claude permission mode; bypass modes are refused.');
  }
  const claudeMode = args.claudeMode;
  args.codexMode ??= DEFAULT_CODEX_MODE;
  if (!SAFE_CODEX_MODES.includes(args.codexMode as CodexMode)) {
    throw new RunnerError('Unsupported Codex mode; bypass modes are refused.');
  }
  const codexMode = args.codexMode as CodexMode;
  const handoff = within(workspace, args.handoff);
  if (args.init) {
    initialize(workspace, handoff, settingsPath);
    console.log('Initialized shared handoff: ' + handoff);
    return 0;
  }
  if (args.doctor) {
    for (const provider of ['claude', 'codex'] as const) {
      const command = commandFor(provider, cli(args, provider));
      checkSubscription(provider, command, workspace);
      if (provider === 'claude') checkClaudeMode(claudeMode, command, workspace);
      else checkCodexMode(codexMode, command, workspace);
      console.log(provider + ': subscription login verified');
    }
    return 0;
  }
  if (!args.task) throw new RunnerError('--task is required for a run.');
  const task = within(workspace, args.task);
  if (samePath(task, handoff)) throw new RunnerError('Task and shared handoff must be separate files.');
  const fields = frontmatter(task);
  const writeDirs = args.writeDir.map((path) => realpathSync.native(resolve(path)));
  if (writeDirs.some((path) => !statSync(path).isDirectory())) throw new RunnerError('--write-dir must name a directory.');
  const directory = within(workspace, join(dirname(handoff), '.agent-runs'));
  // Loaded before any model starts: an untrusted or malformed manifest stops the run here.
  let verification: Verification | null = null;
  let verifyRoot = workspace;
  if (args.verifyRoot !== null) {
    if (args.verifyManifest === null && args.brokerPolicy === null) {
      throw new RunnerError('--verify-root requires --verify-manifest or --broker-policy.');
    }
    verifyRoot = realpathSync.native(resolve(args.verifyRoot));
    if (![workspace, ...writeDirs].some((path) => samePath(path, verifyRoot))) {
      throw new RunnerError('--verify-root must be the workspace or one of the --write-dir directories.');
    }
  }
  if (args.verifyManifest !== null) {
    const roots = gate.untrustedRoots(workspace, writeDirs);
    const manifest = loadTrusted(args.verifyManifest, roots);
    if (writeDirs.length > 0 && args.verifyRoot === null) {
      throw new RunnerError('With --write-dir, name the repository the checks cover with --verify-root.');
    }
    verification = { manifest, manifestPath: args.verifyManifest, roots, root: verifyRoot };
  }
  const broker: BrokerSetup | null = prepareBroker({
    policy: args.brokerPolicy, logDir: args.brokerLogDir, codexMode, workspace, writeDirs,
    verifyRoot: args.verifyRoot === null ? null : verifyRoot, create: !args.dryRun && !args.checkEvidence,
  });
  const codexNetwork = args.codexNetwork;
  const options = (provider: Provider, runId: string) => ({
    codexNetwork,
    codexExtra: provider === 'codex' && broker !== null
      ? brokerOverrides(broker, runId, workspace, writeDirs, verification?.manifest ?? null)
      : [],
  });
  // Values Codex cannot receive (a quote in a path) stop the run here, before any state changes.
  if (broker !== null) options('codex', 'validation');
  if (args.checkEvidence) {
    if (verification === null) throw new RunnerError('--check-evidence requires --verify-manifest.');
    return checkEvidence(workspace, task, directory, verification);
  }
  if (!RUNNABLE.has(fields.status)) throw new RunnerError('Task is at a stopping gate: ' + fields.status);
  if (!isFile(handoff)) throw new RunnerError('Shared handoff is missing; run --init first.');
  const usage: Record<string, Windows> = {};
  for (const provider of [args.start, other(args.start)]) usage[provider] = observedUsage(provider, directory);
  const providers = orderProviders(args.start, usage, args.quotaThreshold) as Provider[];
  if (args.dryRun) {
    for (const provider of providers) {
      const command = commandFor(provider, cli(args, provider));
      if (provider === 'claude') checkClaudeMode(claudeMode, command, workspace);
      else checkCodexMode(codexMode, command, workspace);
      console.log(jsonList(invocation(provider, command, writeDirs, claudeMode, codexMode, options(provider, 'dry-run'))));
    }
    return 0;
  }
  const privatePaths = [posixRelative(workspace, handoff), posixRelative(workspace, join(directory, 'privacy-check'))];
  const ignored = git(['check-ignore', '-z', '--stdin'], workspace, privatePaths.join('\0') + '\0');
  const listed = ignored.stdout.split('\0').slice(0, -1);
  if (ignored.status !== 0 || listed.length !== privatePaths.length || !privatePaths.every((path) => listed.includes(path))) {
    throw new RunnerError('Shared handoff and logs must be Git-ignored; run --init first.');
  }
  return withRunnerLock(directory, async () => {
    const runId = randomUUID().replaceAll('-', '');
    const runDir = join(directory, runId);
    mkdirSync(runDir, { mode: 0o700 });
    const attempts: Attempt[] = [];
    for (const provider of providers) {
      const before = frontmatter(task);
      if (!RUNNABLE.has(before.status)) {
        checkpoint(handoff, runDir, task, provider, before.status, attempts);
        throw new RunnerError('Task is at a stopping gate: ' + before.status);
      }
      const spent = overThreshold(observedUsage(provider, directory), args.quotaThreshold);
      if (spent) {
        attempts.push({ provider, status: 'skipped_quota_threshold', reason: spent, checked_utc: now() });
        checkpoint(handoff, runDir, task, provider, 'skipped_quota_threshold', attempts);
        console.log(provider + ': skipped, ' + spent + '.');
        continue;
      }
      let command: string[];
      try {
        command = commandFor(provider, cli(args, provider));
        checkSubscription(provider, command, workspace);
        if (provider === 'claude') checkClaudeMode(claudeMode, command, workspace);
      else checkCodexMode(codexMode, command, workspace);
      } catch (error) {
        checkpoint(handoff, runDir, task, provider, 'authentication_or_configuration_failed', attempts);
        throw error;
      }
      if (signal.aborted) throw new InterruptedError('Interrupted before ' + provider + ' started.');
      taskState(task, 'in_progress', provider);
      attempts.push({ provider, status: 'started', started_utc: now(),
        ...(provider === 'codex' ? { codex_network: codexNetwork, broker: broker !== null,
          codex_config_overrides: configOverrides(invocation(provider, command, writeDirs, claudeMode, codexMode,
            options(provider, runId))) } : {}) });
      checkpoint(handoff, runDir, task, provider, 'started', attempts);
      console.log(provider + ': started; logs: ' + runDir);
      const text = prompt(task, handoff, runDir);
      atomicWrite(join(runDir, provider + '.prompt.txt'), text);
      const since = Date.now() / 1000 - 60;
      const stdout = join(runDir, provider + '.jsonl');
      const watch = () => {
        const windows = observedUsage(provider, directory, stdout, since);
        saveUsage(directory, provider, windows);
        return overThreshold(windows, args.quotaThreshold);
      };
      let outcome: string;
      let reason: string | null;
      try {
        try {
          [outcome, reason] = await execute(invocation(provider, command, writeDirs, claudeMode, codexMode,
            options(provider, runId)), text, workspace, runDir, provider, args.timeout,
          { watch, grace: args.quotaGrace, poll: args.usagePoll, signal,
            env: providerEnvironment(provider, codexNetwork, runDir) });
        } finally {
          if (provider === 'codex' && broker !== null) copyBrokerLog(broker, runId, runDir);
        }
      } catch (error) {
        const interrupted = error instanceof InterruptedError;
        outcome = interrupted ? 'interrupted' : 'process_failed_or_timed_out';
        console.error(provider + ': ' + outcome + ': ' + (error as Error).message);
        const stopped = frontmatter(task);
        const resumable = RUNNABLE.has(stopped.status);
        attempts.at(-1)!['status'] = outcome;
        if (verification !== null && claimsCompletion(stopped.status)) {
          reviewUnverified(task, handoff, runDir, provider, attempts, 'provider ' + outcome);
          return interrupted ? 130 : 1;
        }
        if (resumable) taskState(task, 'blocked', provider);
        checkpoint(handoff, runDir, task, provider, resumable ? outcome : stopped.status, attempts);
        return interrupted ? 130 : 1;
      }
      const finished = outcome === 'success';
      const current = frontmatter(task);
      if (!reason && finished && current.status === 'waiting_for_quota') {
        reason = 'agent set waiting_for_quota'; // The agent saw its limit coming (AGENTS.md rule 3).
      }
      if (reason && (outcome === 'quota' || outcome === 'quota_threshold' ||
        (finished && current.status === 'waiting_for_quota'))) {
        attempts.at(-1)!['reason'] = reason;
        if (outcome !== 'quota') outcome = 'quota_threshold';
      }
      attempts.at(-1)!['status'] = outcome;
      if (verification !== null && claimsCompletion(current.status)) {
        // A review request is not a gate until trusted checks pass; nothing else runs checks.
        if (!finished) {
          reviewUnverified(task, handoff, runDir, provider, attempts, 'provider ' + outcome);
          return 1;
        }
        return verifiedReview(workspace, task, handoff, runDir, provider, attempts, verification, signal);
      }
      if (!RUNNABLE.has(current.status)) {
        // Never overwrite a gate or switch providers: the agent or owner chose this status.
        checkpoint(handoff, runDir, task, provider, current.status, attempts);
        return finished ? 0 : 1;
      }
      if (outcome === 'quota' || outcome === 'quota_threshold') {
        taskState(task, 'waiting_for_quota', provider);
        checkpoint(handoff, runDir, task, provider, 'waiting_for_quota', attempts);
        console.log(provider + ': ' + (reason || 'quota reached') + '; checking alternate provider.');
        continue;
      }
      if (!finished) taskState(task, 'blocked', provider);
      checkpoint(handoff, runDir, task, provider, outcome, attempts);
      return finished ? 0 : 1;
    }
    const final = frontmatter(task);
    if (final.status !== 'waiting_for_quota') taskState(task, 'waiting_for_quota', final.provider);
    checkpoint(handoff, runDir, task, final.provider, 'waiting_for_quota', attempts);
    return 75;
  });
}
