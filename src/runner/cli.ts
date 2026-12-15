// Command line for one approved file-backed task with bounded Claude/Codex quota fallback.
// Flags and exit codes are a compatibility contract, unchanged from the earlier Python runner.
// Docs: references/runner.md.

import { type RunArgs, run } from './application.ts';
import { InterruptedError } from './processes.ts';
import { DEFAULT_QUOTA_GRACE, DEFAULT_QUOTA_THRESHOLD, THRESHOLD_ENV, USAGE_POLL_SECONDS } from './quota.ts';

const USAGE = [
  'usage: run-task [-h] [--workspace WORKSPACE] [--handoff HANDOFF] [--settings SETTINGS] [--task TASK]',
  '                [--start {claude,codex}] [--claude-cli CLAUDE_CLI] [--codex-cli CODEX_CLI]',
  '                [--claude-mode CLAUDE_MODE] [--codex-mode {sandbox,auto}] [--write-dir WRITE_DIR] [--timeout TIMEOUT]',
  '                [--quota-threshold QUOTA_THRESHOLD] [--quota-grace QUOTA_GRACE] [--usage-poll USAGE_POLL]',
  '                [--verify-manifest VERIFY_MANIFEST] [--verify-root VERIFY_ROOT]',
  '                [--profile PROFILE] [--order {start,headroom}] [--network {closed,allowed}] [--run-id RUN_ID]',
  '                [--init | --doctor | --dry-run | --check-evidence]',
].join('\n');
const HELP = [
  USAGE,
  '',
  'Run one approved file-backed task with bounded Claude/Codex quota fallback.',
  '',
  'options:',
  '  -h, --help            show this help message and exit',
  '  --workspace WORKSPACE',
  '  --handoff HANDOFF',
  '  --settings SETTINGS',
  '  --task TASK',
  '  --start {claude,codex}',
  '  --claude-cli CLAUDE_CLI',
  '  --codex-cli CODEX_CLI',
  '  --claude-mode CLAUDE_MODE',
  '                        Claude permission mode (default: acceptEdits; bypass is refused)',
  '  --codex-mode {sandbox,auto}',
  '                        Codex approval mode (default: sandbox; auto requires --approve-for-me support)',
  '  --write-dir WRITE_DIR',
  '  --timeout TIMEOUT',
  '  --quota-threshold QUOTA_THRESHOLD',
  '                        Used fraction (0-1] of any usage window at which work moves to the other provider',
  '                        (default: $' + THRESHOLD_ENV + ' or ' + DEFAULT_QUOTA_THRESHOLD + ')',
  '  --quota-grace QUOTA_GRACE',
  '                        Seconds the agent gets to finish its step after the threshold (default 900)',
  '  --usage-poll USAGE_POLL',
  '                        Seconds between usage checks during a run (default 15)',
  '  --verify-manifest VERIFY_MANIFEST',
  '                        Owner-controlled check manifest outside the workspace and every --write-dir; a review',
  '                        request then stands only after these checks pass',
  '  --verify-root VERIFY_ROOT',
  '                        Repository the checks run in and fingerprint: the workspace (default) or a --write-dir',
  '  --profile PROFILE     Agent config (JSON) that sets providers, order and permissions for both providers;',
  '                        the matching flags are then refused',
  '  --order {start,headroom}',
  '                        start (default): --start first unless its usage is over the threshold;',
  '                        headroom: the provider with more weekly headroom first',
  '  --network {closed,allowed}',
  '                        Network for both providers (default: closed). --codex-network is an alias',
  '  --run-id RUN_ID       Name of this run\'s folder in .agent-runs (8-64 letters, digits, - or _), so a caller',
  '                        knows where events.jsonl will be; the folder must not exist yet',
  '  --init',
  '  --doctor',
  '  --dry-run',
  '  --check-evidence      Check that the newest evidence for --task still matches the workspace',
].join('\n');

type ValueField = 'workspace' | 'handoff' | 'settings' | 'task' | 'start' | 'claudeCli' | 'codexCli' | 'claudeMode' | 'codexMode' |
  'writeDir' | 'timeout' | 'quotaThreshold' | 'quotaGrace' | 'usagePoll' | 'verifyManifest' | 'verifyRoot' | 'network' |
  'profile' | 'order' | 'runId';
const VALUES: Record<string, ValueField> = {
  '--workspace': 'workspace', '--handoff': 'handoff', '--settings': 'settings', '--task': 'task', '--start': 'start',
  '--claude-cli': 'claudeCli', '--codex-cli': 'codexCli', '--claude-mode': 'claudeMode', '--codex-mode': 'codexMode', '--write-dir': 'writeDir',
  '--timeout': 'timeout', '--quota-threshold': 'quotaThreshold', '--quota-grace': 'quotaGrace',
  '--usage-poll': 'usagePoll', '--verify-manifest': 'verifyManifest', '--verify-root': 'verifyRoot',
  '--codex-network': 'network', '--network': 'network', '--profile': 'profile', '--order': 'order',
  '--run-id': 'runId',
};
const MODES: Record<string, 'init' | 'doctor' | 'dryRun' | 'checkEvidence'> = {
  '--init': 'init', '--doctor': 'doctor', '--dry-run': 'dryRun', '--check-evidence': 'checkEvidence',
};
// Python float() syntax: decimals, exponents, inf and nan.
const FLOAT = /^\s*[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)\s*$/i;

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

/** Usage errors exit with 2, like argparse. */
class UsageError extends Error {}

function float(value: string, problem: string): number {
  if (!FLOAT.test(value)) throw new UsageError(problem);
  const text = value.trim().toLowerCase();
  if (text.endsWith('nan')) return Number.NaN;
  return text.includes('inf') ? (text.startsWith('-') ? -Infinity : Infinity) : Number(text);
}

const invalid = (flag: string, value: string) => 'argument ' + flag + ": invalid float value: '" + value + "'";

/** Parsed arguments, or null when help was requested. Throws UsageError for anything argparse would refuse. */
export function parse(argv: string[]): RunArgs | null {
  const args: RunArgs = {
    workspace: process.cwd(), handoff: 'docs/HANDOFF.md', settings: 'docs/agent-runner.local.json', task: null,
    start: 'claude', claudeCli: null, codexCli: null, claudeMode: null, codexMode: null, writeDir: [], timeout: 3600,
    quotaThreshold: DEFAULT_QUOTA_THRESHOLD, quotaGrace: DEFAULT_QUOTA_GRACE, usagePoll: USAGE_POLL_SECONDS,
    verifyManifest: null, verifyRoot: null, network: 'closed', profile: null, order: 'start', runId: null, given: [], init: false,
    doctor: false, dryRun: false, checkEvidence: false,
  };
  let mode: string | null = null;
  let threshold: string | null = null;
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index]!;
    if (item === '-h' || item === '--help') return null;
    const equals = item.startsWith('--') ? item.indexOf('=') : -1;
    const flag = equals > 0 ? item.slice(0, equals) : item;
    if (flag in MODES) {
      if (equals > 0) throw new UsageError('argument ' + flag + ': ignored explicit argument');
      if (mode !== null && mode !== flag) throw new UsageError('argument ' + flag + ': not allowed with argument ' + mode);
      mode = flag;
      args[MODES[flag]!] = true;
      continue;
    }
    const field = VALUES[flag];
    if (field === undefined) throw new UsageError('unrecognized arguments: ' + item);
    if (!args.given.includes(flag)) args.given.push(flag);
    let value: string;
    if (equals > 0) {
      value = item.slice(equals + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith('-') && !FLOAT.test(next))) {
        throw new UsageError('argument ' + flag + ': expected one argument');
      }
      value = next;
      index++;
    }
    switch (field) {
      case 'writeDir':
        args.writeDir.push(value);
        break;
      case 'start':
        if (value !== 'claude' && value !== 'codex') {
          throw new UsageError("argument --start: invalid choice: '" + value + "' (choose from 'claude', 'codex')");
        }
        args.start = value;
        break;
      case 'quotaThreshold':
        threshold = value;
        break;
      case 'network':
        if (value !== 'closed' && value !== 'allowed') {
          throw new UsageError('argument ' + flag + ": invalid choice: '" + value + "' (choose from 'closed', 'allowed')");
        }
        args.network = value;
        break;
      case 'runId':
        if (!RUN_ID.test(value)) throw new UsageError('argument --run-id: use 8-64 letters, digits, - or _');
        args.runId = value;
        break;
      case 'order':
        if (value !== 'start' && value !== 'headroom') {
          throw new UsageError("argument --order: invalid choice: '" + value + "' (choose from 'start', 'headroom')");
        }
        args.order = value;
        break;
      case 'timeout':
      case 'quotaGrace':
      case 'usagePoll':
        args[field] = float(value, invalid(flag, value));
        break;
      default:
        args[field] = value;
    }
  }
  if (!(args.timeout > 0)) throw new UsageError('--timeout must be positive');
  args.quotaThreshold = threshold !== null
    ? float(threshold, invalid('--quota-threshold', threshold))
    : float(process.env[THRESHOLD_ENV] || String(DEFAULT_QUOTA_THRESHOLD), THRESHOLD_ENV + ' must be a number');
  if (!(args.quotaThreshold > 0 && args.quotaThreshold <= 1)) {
    throw new UsageError('quota threshold must be greater than 0 and at most 1');
  }
  if (args.quotaGrace < 0 || !(args.usagePoll > 0)) {
    throw new UsageError('--quota-grace must be non-negative and --usage-poll positive');
  }
  return args;
}

/** Report errors as messages; programming errors keep their stack. Ctrl-C stops the run with 130. */
export async function main(argv: string[]): Promise<number> {
  let args: RunArgs | null;
  try {
    args = parse(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(USAGE + '\nrun-task: error: ' + error.message);
    return 2;
  }
  if (args === null) {
    console.log(HELP);
    return 0;
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  try {
    return await run(args, controller.signal);
  } catch (error) {
    if (error instanceof InterruptedError) {
      console.error(error.message);
      return 130;
    }
    const bug = error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError;
    console.error(bug ? (error as Error).stack : error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    process.off('SIGINT', interrupt);
  }
}
