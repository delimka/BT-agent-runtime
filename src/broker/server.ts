// The broker's MCP methods and tools: closed argument schemas, policy re-check, replay ledger, serialised calls,
// one log record per call. Docs: docs/plans/mcp-capability-broker.md, section 3.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from '../common/digest.ts';
import { isRecord, now } from '../common/files.ts';
import { untrustedRoots } from '../verification/gate.ts';
import { runTrustedChecks } from './checks.ts';
import { commitTaskBranch, MAX_MESSAGE, MAX_PATHS } from './commit.ts';
import { addDependency } from './dependency.ts';
import { type Context, quote, Refusal } from './git.ts';
import { MAX_PATH_LENGTH } from './paths.ts';
import { loadPolicy, PolicyError, type ToolName } from './policy.ts';
import { INVALID_PARAMS, METHOD_NOT_FOUND, type Request, RpcError } from './protocol.ts';

export const SERVER_NAME = 'agent-handoff-broker';
export const SERVER_VERSION = '1.0.0';
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const OUTPUT_LIMIT = 8 * 1024;
export const LOG_FILE = 'calls.jsonl';
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

interface FieldRule {
  type: 'string' | 'boolean' | 'array';
  required?: boolean;
}

const REQUEST_ID_SCHEMA = { type: 'string', pattern: REQUEST_ID.source,
  description: 'Optional idempotency key: repeating it with the same arguments returns the first result.' };

const TOOLS: Record<ToolName, { description: string; inputSchema: object; fields: Record<string, FieldRule> }> = {
  commit_task_branch: {
    description: 'Commit the listed files on the current task branch. Runs Git hooks; never pushes, amends or ' +
      'skips hooks. Returns the commit id.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['paths', 'message'],
      properties: {
        paths: { type: 'array', minItems: 1, maxItems: MAX_PATHS,
          items: { type: 'string', minLength: 1, maxLength: MAX_PATH_LENGTH },
          description: 'Repository-relative file paths with forward slashes (deletions allowed).' },
        message: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE, description: 'Commit message; first line at most 100 characters.' },
        request_id: REQUEST_ID_SCHEMA,
      },
    },
    fields: { paths: { type: 'array', required: true }, message: { type: 'string', required: true }, request_id: { type: 'string' } },
  },
  add_dependency: {
    description: 'Add one npm package at an exact version from the policy registry with the project package manager. ' +
      'Install scripts never run, so packages that need build scripts are out of scope. Does not commit. Returns the ' +
      'package.json and lockfile diffs against the working tree before the call.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['name', 'exact_version'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 214, description: 'npm package name, e.g. zod or @scope/name.' },
        exact_version: { type: 'string', minLength: 5, maxLength: 256, description: 'Full version such as 1.2.3; no ranges or tags.' },
        dev: { type: 'boolean', description: 'Add to devDependencies.' },
        request_id: REQUEST_ID_SCHEMA,
      },
    },
    fields: { name: { type: 'string', required: true }, exact_version: { type: 'string', required: true },
      dev: { type: 'boolean' }, request_id: { type: 'string' } },
  },
  run_trusted_checks: {
    description: "Run the owner's verification checks once and return outcomes. Advisory: the runner runs its " +
      'own checks after the session when review is requested.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { request_id: REQUEST_ID_SCHEMA } },
    fields: { request_id: { type: 'string' } },
  },
};

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
}

/** Check arguments against the tool's closed schema before any side effect. */
export function validateArguments(tool: ToolName, value: unknown): Record<string, unknown> {
  const args = value === undefined ? {} : value;
  if (!isRecord(args)) throw new Refusal('INVALID_ARGUMENTS', 'Arguments must be an object.');
  const fields = TOOLS[tool].fields;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(fields, key)) throw new Refusal('INVALID_ARGUMENTS', 'Unknown argument ' + quote(key) + '.');
  }
  for (const [key, rule] of Object.entries(fields)) {
    const item = Object.hasOwn(args, key) ? args[key] : undefined;
    if (item === undefined) {
      if (rule.required) throw new Refusal('INVALID_ARGUMENTS', 'Missing argument ' + quote(key) + '.');
      continue;
    }
    const ok = rule.type === 'array' ? Array.isArray(item) && item.every((entry) => typeof entry === 'string')
      : typeof item === rule.type;
    if (!ok) throw new Refusal('INVALID_ARGUMENTS', 'Argument ' + quote(key) + ' must be ' +
      (rule.type === 'array' ? 'a list of strings' : 'a ' + rule.type) + '.');
  }
  if (args['request_id'] !== undefined && !REQUEST_ID.test(args['request_id'] as string)) {
    throw new Refusal('INVALID_ARGUMENTS', 'request_id must match ' + REQUEST_ID.source + '.');
  }
  return args;
}

/** Shrink the longest string fields until the JSON fits the model's output cap. */
export function capOutput(value: Record<string, unknown>, limit = OUTPUT_LIMIT): string {
  let text = JSON.stringify(value);
  if (Buffer.byteLength(text) <= limit) return text;
  const copy: Record<string, unknown> = { ...value, truncated: true };
  const strings = Object.keys(copy).filter((key) => typeof copy[key] === 'string')
    .sort((a, b) => (copy[b] as string).length - (copy[a] as string).length);
  for (const key of strings) {
    const over = Buffer.byteLength(JSON.stringify(copy)) - limit;
    if (over <= 0) break;
    const current = copy[key] as string;
    copy[key] = current.slice(0, Math.max(0, current.length - over - 64)) + '\n[truncated; full text in the broker log]';
  }
  text = JSON.stringify(copy);
  if (Buffer.byteLength(text) <= limit) return text;
  return JSON.stringify({ truncated: true, note: 'Result too large; the full result is in the broker log.',
    full_result: value['full_result'] ?? null });
}

/** Summary of the arguments for the log: paths and names in full, the message only as hash and length. */
function logArguments(args: unknown): unknown {
  if (!isRecord(args)) return args === undefined ? null : typeof args;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'message' && typeof value === 'string') {
      result['message_sha256'] = createHash('sha256').update(value).digest('hex');
      result['message_length'] = value.length;
    } else {
      result[key] = typeof value === 'string' && value.length > 4096 ? value.slice(0, 4096) + '...' : value;
    }
  }
  return result;
}

export class Broker {
  readonly context: Context;
  private readonly ledger = new Map<string, { digest: string; result: ToolResult }>();
  private queue: Promise<unknown> = Promise.resolve();
  private calls = 0;
  private readonly checksRoot: string;

  constructor(context: Context, checksRoot: string) {
    this.context = context;
    this.checksRoot = checksRoot;
    mkdirSync(context.logDir, { recursive: true });
  }

  private enabled(): ToolName[] {
    return (Object.keys(TOOLS) as ToolName[]).filter((name) => this.context.policy.tools[name] !== undefined);
  }

  log(record: Record<string, unknown>): void {
    appendFileSync(join(this.context.logDir, LOG_FILE), JSON.stringify({ time: now(), ...record }) + '\n');
  }

  /** JSON-RPC entry point for every request and notification. */
  async handle(request: Request): Promise<unknown> {
    switch (request.method) {
      case 'initialize': {
        const params = isRecord(request.params) ? request.params : {};
        const asked = params['protocolVersion'];
        const version = typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
        return { protocolVersion: version, capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: this.enabled().map((name) => ({ name, description: TOOLS[name].description,
          inputSchema: TOOLS[name].inputSchema })) };
      case 'tools/call': {
        // One call at a time, so two mutations never interleave.
        const run = this.queue.then(() => this.call(request.params));
        this.queue = run.catch(() => {});
        return run;
      }
      default:
        if (request.method.startsWith('notifications/')) return null;
        throw new RpcError(METHOD_NOT_FOUND, 'Method not found: ' + request.method);
    }
  }

  private async call(params: unknown): Promise<ToolResult> {
    let callId = String(++this.calls).padStart(4, '0');
    // A later broker in the same log directory continues the numbering instead of reusing a call directory.
    while (existsSync(join(this.context.logDir, callId))) callId = String(++this.calls).padStart(4, '0');
    const started = performance.now();
    const name = isRecord(params) ? params['name'] : undefined;
    const rawArgs = isRecord(params) ? params['arguments'] : undefined;
    const record: Record<string, unknown> = { call_id: callId, tool: typeof name === 'string' ? name : null,
      arguments: logArguments(rawArgs), policy_digest: this.context.policy.digest };
    const finish = (outcome: string, extra: Record<string, unknown> = {}) => {
      this.log({ ...record, outcome, duration_seconds: Math.round(performance.now() - started) / 1000, ...extra });
    };
    if (!isRecord(params) || typeof name !== 'string') {
      finish('INVALID_PARAMS');
      throw new RpcError(INVALID_PARAMS, 'tools/call needs a tool name.');
    }
    if (!this.enabled().includes(name as ToolName)) {
      finish('UNKNOWN_TOOL');
      throw new RpcError(INVALID_PARAMS, 'Unknown tool: ' + name);
    }
    const tool = name as ToolName;
    const callDir = join(this.context.logDir, callId);
    let args: Record<string, unknown>;
    let digest = '';
    try {
      args = validateArguments(tool, rawArgs);
      const requestId = args['request_id'] as string | undefined;
      record['request_id'] = requestId ?? null;
      if (requestId !== undefined) {
        const { request_id: _ignored, ...rest } = args;
        digest = createHash('sha256').update(canonical({ tool, rest })).digest('hex');
        const previous = this.ledger.get(requestId);
        if (previous) {
          if (previous.digest !== digest) {
            throw new Refusal('REQUEST_ID_REUSED', 'request_id ' + quote(requestId) + ' was used with other arguments.');
          }
          finish('REPLAYED');
          return previous.result;
        }
      }
      this.checkPolicy();
      mkdirSync(callDir, { recursive: true });
      const result = await this.dispatch(tool, args, callDir);
      writeFileSync(join(callDir, 'result.json'), JSON.stringify(result, null, 2));
      const output = { content: [{ type: 'text' as const, text: capOutput({ ...result, full_result: 'broker log ' + callId + '/result.json' }) }],
        isError: false };
      if (requestId !== undefined) this.ledger.set(requestId, { digest, result: output });
      finish('OK', { result: tool === 'commit_task_branch' ? result : undefined });
      return output;
    } catch (error) {
      if (!(error instanceof Refusal)) {
        finish('INTERNAL_ERROR', { error: (error as Error).name });
        return { content: [{ type: 'text', text: JSON.stringify({ refused: true, code: 'INTERNAL_ERROR',
          reason: 'The broker failed unexpectedly; see its log.' }) }], isError: true };
      }
      const body = { refused: true, code: error.code, reason: error.message, ...error.details };
      finish(error.code, { reason: error.message, exit_code: error.details['exit_code'] });
      // Refusals are not stored: they made no change, so a corrected retry may reuse the id.
      return { content: [{ type: 'text' as const, text: capOutput(body) }], isError: true };
    }
  }

  /** The policy file must still hold the bytes the runner pinned. */
  private checkPolicy(): void {
    try {
      const current = loadPolicy(this.context.policy.path, untrustedRoots(this.context.workspace, this.context.writeDirs));
      if (current.digest === this.context.policy.digest) return;
    } catch (error) {
      if (!(error instanceof PolicyError)) throw error;
    }
    throw new Refusal('POLICY_CHANGED', 'The broker policy changed or became unreadable since the run started.');
  }

  private async dispatch(tool: ToolName, args: Record<string, unknown>, callDir: string): Promise<Record<string, unknown>> {
    const policy = this.context.policy.tools;
    switch (tool) {
      case 'commit_task_branch':
        return commitTaskBranch(this.context, { paths: args['paths'] as string[], message: args['message'] as string },
          callDir, policy.commit_task_branch!.timeoutSeconds);
      case 'add_dependency':
        return addDependency(this.context, policy.add_dependency!, { name: args['name'] as string,
          exact_version: args['exact_version'] as string, dev: args['dev'] as boolean | undefined }, callDir);
      case 'run_trusted_checks':
        return runTrustedChecks(this.context, policy.run_trusted_checks!.timeoutSeconds, callDir, this.checksRoot);
    }
  }
}
