// Classify a provider's terminal events without treating transcript text as quota.
// Docs: references/runner.md.

import { readFileSync } from 'node:fs';
import { isRecord } from '../common/files.ts';

const CLAUDE_QUOTA_ERRORS = new Set(['rate_limit']);
const CODEX_QUOTA_CODE = /usage_limit_(?:reached|exceeded)$/;
// Subscription quota phrasing, matched only against a terminal provider error, never transcripts.
// Generic "rate limit exceeded" is transient or third-party (for example, GitHub API).
const APOSTROPHE = "(?:'|\u2019)?";
const QUOTA_TEXT = new RegExp(
  '\\byou' + APOSTROPHE + "ve hit your (?:[\\w-]+ ){0,3}limit" +
  '|\\byou' + APOSTROPHE + 've reached your (?:[\\w-]+ ){0,2}usage limit' +
  '|\\b(?:5-hour|five-hour|session|daily|weekly|monthly|opus|sonnet|haiku|fable|usage)(?: [\\w-]+)? limit ' +
  '(?:reached|exceeded|hit)\\b' +
  '|\\byou' + APOSTROPHE + "re out of (?:extra )?usage\\b" +
  '|\\b(?:org|organization|workspace) is out of (?:usage|credits)\\b', 'i');
const NOT_QUOTA_TEXT = /not your usage limit/i;

export type Outcome = 'success' | 'quota' | 'failed';

/** Python truthiness: empty strings, arrays and objects, 0, null and false are false. */
function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value));

export function quotaText(value: unknown): boolean {
  const message = text(value);
  return QUOTA_TEXT.test(message) && !NOT_QUOTA_TEXT.test(message);
}

function lines(path: string): string[] {
  return readFileSync(path, 'utf8').split(/\r\n|\r|\n/);
}

export function terminalOutcome(stdout: string, stderr: string, returncode: number): Outcome {
  let quota = false;
  let successful = false;
  let failed = returncode !== 0;
  let structured = false;
  let claudeQuota = false;
  for (const line of lines(stdout)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    const kind = event['type'];
    if (kind === 'assistant') {
      // Claude marks a failed API request with a structured error; a later normal turn clears it.
      claudeQuota = CLAUDE_QUOTA_ERRORS.has(event['error'] as string) &&
        !NOT_QUOTA_TEXT.test(JSON.stringify('message' in event ? event['message'] : '') ?? '');
      if (claudeQuota) {
        structured = true;
        [quota, successful, failed] = [true, false, true];
      } else {
        quota = false;
      }
    } else if (kind === 'result') {
      structured = true;
      successful = !truthy(event['is_error'] ?? false) && event['subtype'] === 'success';
      failed = !successful;
      const detail = truthy(event['result']) ? text(event['result']) : truthy(event['errors']) ? text(event['errors']) : '';
      quota = failed && !NOT_QUOTA_TEXT.test(detail) && (claudeQuota || quotaText(detail));
    } else if (kind === 'turn.completed') {
      structured = true;
      [successful, failed, quota] = [true, false, false];
    } else if (kind === 'turn.failed' || kind === 'error') {
      structured = true;
      let error = 'error' in event ? event['error'] : event;
      if (!isRecord(error)) error = { message: String(error) };
      const record = error as Record<string, unknown>;
      const code = truthy(record['code']) ? String(record['code']) : '';
      quota = CODEX_QUOTA_CODE.test(code) || quotaText(record['message'] ?? '');
      [successful, failed] = [false, true];
    }
  }
  if (successful && returncode === 0) return 'success';
  if (returncode !== 0 && !structured) {
    // Without structured events, only the provider's final error line counts, not retry logs.
    const remaining = lines(stderr).map((line) => line.trim()).filter(Boolean);
    quota = remaining.length > 0 && quotaText(remaining.at(-1));
  }
  return quota && failed ? 'quota' : 'failed';
}
